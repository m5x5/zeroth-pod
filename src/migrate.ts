// Move data from one pod to another: the zeroth pod to a "real" pod, or any pod to any pod.
//
// - Every resource below `source` is copied to the same relative path below `target`.
// - IRIs that point into the source folder are rewritten to point into the target folder, and
//   WebIDs can be mapped (the zeroth pod's local owner becomes the target pod's owner), so links
//   and ACLs keep working after the move.
// - Access rules (ACLs) are written before what they protect, so nothing is readable by others in
//   between or after an interruption. A file whose rules cannot be written is not copied.
// - Rules may name people and groups in other files of the source. If such a file is not copied, its
//   original address stays. If the target already has another file in its place, the rules are not
//   written, because that file's people would get in.
// - Files and folders that were already in the target keep their own access rules, unless the
//   caller asked to overwrite. The target pod's root ACL is never replaced, and every copied ACL
//   still grants Control to the target owner.
// - Each copy is verified by reading it back: RDF by canonical form (RDFC-1.0), other files by
//   SHA-256. A journal makes an interrupted move resumable.
// - Replacing sends the version that was looked at, so a file that somebody edits in between is kept.
//   Only servers without strong ETags leave a short gap there.
// - Deleting the source happens only after every resource was copied and verified. What changed since,
//   and folders that got new files, stay with their access rules and are listed in `keptInSource`.

import { canonicalNQuads, sha256 } from './canonical.ts';
import { ACCEPT, PARALLEL, crawl, isEmptyFolder, pool, type Fetch } from './crawl.ts';
import { baseType, isRdfType, pathFor } from './layout.ts';
import { NS, canParse, containedResources, controllers, mentionsAny, parse, rebaseQuads, serialize } from './rdf.ts';

export type ConflictPolicy = 'skip' | 'overwrite' | 'fail';

export interface MigrationJournal {
  load(): Promise<Record<string, string> | undefined>;
  save(done: Record<string, string>): Promise<void>;
}

export interface MigrateOptions {
  from: { fetch: Fetch; root: string };
  to: { fetch: Fetch; root: string };
  /** WebIDs to replace, e.g. `{ 'https://zeroth.pod/profile/card#me': 'https://alice.pod/profile/card#me' }`. */
  webIds?: Record<string, string>;
  /** The WebID that must keep acl:Control over everything copied (usually the logged-in user). */
  targetOwner?: string;
  /** What to do when a target resource already exists (default `skip`). */
  conflicts?: ConflictPolicy;
  /** Copy ACL documents (default true). */
  acls?: boolean;
  /** Read every copy back and compare (default true). */
  verify?: boolean;
  /** After a run without failures, delete the source resources whose copy was verified (default false). */
  deleteSource?: boolean;
  /** Only plan; write nothing. */
  dryRun?: boolean;
  exclude?: (url: string) => boolean;
  journal?: MigrationJournal;
  signal?: AbortSignal;
  onProgress?: (e: MigrationEvent) => void;
}

export type ItemStatus = 'copied' | 'rewritten' | 'skipped-exists' | 'unchanged' | 'resumed' | 'planned' | 'failed' | 'container';

export interface MigrationEvent {
  phase: 'plan' | 'copy' | 'acl' | 'verify' | 'delete' | 'done';
  done: number;
  total: number;
  path?: string;
  status?: ItemStatus;
}

export interface MigrationItem {
  path: string;
  status: ItemStatus;
  contentType?: string;
  bytes?: number;
  verified?: boolean;
  error?: string;
}

export interface MigrationReport {
  items: MigrationItem[];
  copied: number;
  rewritten: number;
  skipped: number;
  failed: number;
  verified: number;
  deletedFromSource: number;
  /** With `deleteSource`: paths that were not deleted, because their copy is not certain or they changed. */
  keptInSource: string[];
  ms: number;
}

/** Predicates that say who gets access: the last one is in group files. */
const PEOPLE = new Set([NS.acl + 'agent', NS.acl + 'agentGroup', 'http://www.w3.org/2006/vcard/ns#hasMember']);

const isAclUrl = (url: string) => url.endsWith('.acl');

export async function migrate(options: MigrateOptions): Promise<MigrationReport> {
  const started = Date.now();
  const src = withSlash(options.from.root);
  const dst = withSlash(options.to.root);
  // The same address twice is fine when it is served by two places, like an archive and the pod.
  if (src === dst && options.from.fetch === options.to.fetch) throw new Error('source and target are the same folder');
  const fromFetch = options.from.fetch;
  const toFetch = options.to.fetch;
  const conflicts = options.conflicts ?? 'skip';
  const verify = options.verify !== false;
  const signal = options.signal;
  const map: [string, string][] = [[src, dst], ...Object.entries(options.webIds ?? {})];
  const mapPrefixes = map.map(([from]) => from);
  const report: MigrationReport = { items: [], copied: 0, rewritten: 0, skipped: 0, failed: 0, verified: 0, deletedFromSource: 0, keptInSource: [], ms: 0 };
  const journal = (await options.journal?.load()) ?? {};

  // 1. Plan.
  const containers: string[] = [];
  const resources: string[] = [];
  const acls = new Set<string>();
  const versions = new Map<string, string>();
  for await (const item of crawl(src, {
    fetch: fromFetch,
    acls: options.acls !== false,
    exclude: options.exclude,
    signal,
    onError: (url, error) => {
      report.failed++;
      report.items.push({ path: pathFor(src, url) ?? url, status: 'failed', error: error.message });
    },
  })) {
    versions.set(item.url, item.etag ?? item.lastModified ?? '');
    if (item.container) containers.push(item.url);
    else if (isAclUrl(item.url)) acls.add(item.url);
    else resources.push(item.url);
    if (item.acl && pathFor(src, item.acl) !== undefined) acls.add(item.acl);
    options.onProgress?.({ phase: 'plan', done: containers.length + resources.length, total: 0 });
  }
  const total = containers.length + resources.length + acls.size;
  let done = 0;
  const step = (phase: MigrationEvent['phase'], path: string, status: ItemStatus) => {
    done++;
    options.onProgress?.({ phase, done, total, path, status });
  };

  if (options.dryRun) {
    for (const url of [...containers, ...resources, ...acls]) {
      report.items.push({ path: pathFor(src, url)!, status: 'planned' });
    }
    report.ms = Date.now() - started;
    return report;
  }

  // Source version of everything known to be safely in the target; only these may be deleted.
  const safe = new Map<string, string>();
  const isOwnerCard = (targetUrl: string) => targetUrl === options.targetOwner?.split('#')[0];
  const record = (item: MigrationItem, phase: 'copy' | 'acl') => {
    report.items.push(item);
    step(phase, item.path, item.status);
  };

  const copied = new Set(resources);
  /** The source files that `quads` name as people or groups, except WebIDs that are mapped anyway. */
  const people = (quads: ReturnType<typeof parse>) =>
    new Set(
      quads
        .filter((q) => PEOPLE.has(q.predicate.value) && q.object.termType === 'NamedNode' && q.object.value.startsWith(src) && !options.webIds?.[q.object.value])
        .map((q) => q.object.value.split('#')[0]),
    );

  /** Read a source document as it should be in the target; undefined when an ACL does not exist. */
  const load = async (url: string, acl: boolean) => {
    const response = await fromFetch(url, { headers: { accept: ACCEPT }, signal });
    if (acl && response.status === 404) return undefined;
    if (!response.ok) throw new Error(`read ${response.status}`);
    const version = versionOf(response);
    let contentType = baseType(response.headers.get('content-type'));
    let body: Uint8Array = new Uint8Array(await response.arrayBuffer());
    let rewritten = false;
    const expected: { rdf?: string; hash?: string } = {};
    let named = new Set<string>();
    if (canParse(contentType)) {
      let quads = parse(new TextDecoder().decode(body), url, contentType);
      named = people(quads);
      if (mentionsAny(quads, mapPrefixes)) {
        // A person or group in a file that is not copied stays the one it was.
        quads = rebaseQuads(quads, [...map, ...[...named].map((doc): [string, string] => [doc, copied.has(doc) ? dst + pathFor(src, doc)! : doc])]);
        rewritten = true;
      }
      if (acl && options.targetOwner) quads = keepOwnerControl(quads, dst + pathFor(src, url)!, options.targetOwner);
      if (rewritten || acl) {
        body = new TextEncoder().encode(serialize(quads, {}, undefined));
        contentType = 'text/turtle';
      }
      expected.rdf = await canonicalNQuads(quads);
    } else expected.hash = await sha256(body);
    return { version, contentType, body, rewritten, expected, named };
  };
  type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

  const write = async (item: MigrationItem, targetUrl: string, { body, contentType, rewritten, expected }: Loaded, found: Found | undefined) => {
    // Servers may ignore If-None-Match, so callers have looked first; it still guards the moment in between.
    const headers: Record<string, string> = { 'content-type': contentType };
    if (!found) headers['if-none-match'] = '*';
    else if (isStrong(found.version)) headers['if-match'] = found.version;
    const put = await toFetch(targetUrl, { method: 'PUT', headers, body: body as BodyInit, signal });
    if (put.status === 412) throw new Error(`it was ${found ? 'changed' : 'created'} in the target in the meantime`);
    if (!put.ok) throw new Error(`write ${put.status} ${await put.text().catch(() => '')}`.trim());
    item.contentType = contentType;
    item.bytes = body.length;
    item.status = rewritten ? 'rewritten' : 'copied';
    if (rewritten) report.rewritten++;
    report.copied++;
    if (verify) {
      item.verified = await sameContent(toFetch, targetUrl, expected);
      if (!item.verified) throw new Error('the copy differs from the original');
      report.verified++;
    }
  };

  /** Refuse rules whose people or groups are in a file that the target has with other content. */
  const examined = new Map<string, Promise<void>>();
  const checkPeople = async (named: Set<string>): Promise<void> => {
    for (const doc of named) {
      if (!copied.has(doc)) continue;
      if (!examined.has(doc)) {
        examined.set(
          doc,
          (async () => {
            const targetUrl = dst + pathFor(src, doc)!;
            const loaded = (await load(doc, false))!;
            if ((await presence(toFetch, targetUrl, signal)) && !(await sameContent(toFetch, targetUrl, loaded.expected)))
              throw new Error(`they name people or groups in ${pathFor(src, doc)}, and the target already has another file there`);
            // The files that a group names its members in, but each file only once.
            await checkPeople(new Set([...loaded.named].filter((d) => !examined.has(d))));
          })(),
        );
      }
      await examined.get(doc);
    }
  };

  /**
   * Copy the access rules of `subject`, a source URL. `apply` says whether they may be written;
   * otherwise they are only compared. False when the target keeps other rules.
   */
  const copyRules = async (subject: string, apply: boolean, replace: boolean): Promise<boolean> => {
    const url = subject + '.acl';
    if (!acls.has(url)) return true;
    const path = pathFor(src, url)!;
    const targetUrl = dst + path;
    const item: MigrationItem = { path, status: 'copied' };
    try {
      const loaded = await load(url, true);
      if (!loaded) {
        step('acl', path, 'skipped-exists');
        return true;
      }
      const found = await presence(toFetch, targetUrl, signal);
      if (found && (await sameContent(toFetch, targetUrl, loaded.expected))) {
        item.status = 'unchanged';
        item.verified = true;
        report.skipped++;
        report.verified++;
      } else if (apply && (!found || replace)) {
        await checkPeople(loaded.named);
        await write(item, targetUrl, loaded, found);
      } else if (apply) {
        throw new Error('other access rules are already there');
      } else {
        item.status = 'skipped-exists';
        item.error = 'it was already in the target, so its access rules there were kept';
        report.skipped++;
        record(item, 'acl');
        return false;
      }
    } catch (error) {
      if (isAbort(error)) throw error;
      item.status = 'failed';
      item.error = (error as Error).message;
      report.failed++;
      record(item, 'acl');
      throw new RulesFailed(item.error);
    }
    record(item, 'acl');
    return true;
  };

  // 2. Containers, parents first (the crawl is breadth-first), each with its access rules while it is empty.
  const blocked: string[] = [];
  const isBlocked = (url: string) => blocked.some((b) => url.startsWith(b));
  const copyContainer = async (url: string) => {
    signal?.throwIfAborted();
    const path = pathFor(src, url)!;
    const target = dst + path;
    if (isBlocked(url)) return step('copy', path, 'failed');
    const created = await ensureContainer(toFetch, target);
    step('copy', path, 'container');
    if (!acls.has(url + '.acl')) return;
    const root = await isPodRoot(toFetch, target);
    // An empty folder without rules of its own is what an interrupted run leaves behind.
    const apply = !root && (created || conflicts === 'overwrite' || (await isBare(toFetch, target)));
    try {
      await copyRules(url, apply, conflicts === 'overwrite');
    } catch (error) {
      if (!(error instanceof RulesFailed)) throw error;
      blocked.push(url);
    }
  };

  // 3. Resources, each after its own access rules.
  const copyOne = async (url: string) => {
    signal?.throwIfAborted();
    const path = pathFor(src, url)!;
    const targetUrl = dst + path;
    if (journal[path] && journal[path] === versions.get(url)) {
      safe.set(url, journal[path]);
      report.skipped++;
      return record({ path, status: 'resumed', verified: true }, 'copy');
    }
    const item: MigrationItem = { path, status: 'copied' };
    try {
      if (isBlocked(url)) throw new Error('not copied, because the access rules of its folder could not be written');
      const loaded = (await load(url, false))!;
      item.contentType = loaded.contentType;
      const exists = await presence(toFetch, targetUrl, signal);
      // The owner's own profile card is never replaced: it says where they log in.
      const replace = conflicts === 'overwrite' && !isOwnerCard(targetUrl);
      if (exists && !replace) {
        if (conflicts === 'fail') throw new Error('already exists in the target');
        const sameRules = await copyRules(url, false, false);
        if (verify && (await sameContent(toFetch, targetUrl, loaded.expected))) {
          item.status = 'unchanged';
          item.verified = true;
          report.verified++;
          if (sameRules) {
            journal[path] = loaded.version;
            safe.set(url, loaded.version);
          }
        } else item.status = 'skipped-exists';
        report.skipped++;
      } else {
        await copyRules(url, true, replace);
        await write(item, targetUrl, loaded, exists);
        journal[path] = loaded.version;
        if (item.verified) safe.set(url, loaded.version);
      }
    } catch (error) {
      if (isAbort(error)) throw error;
      item.status = 'failed';
      item.error = error instanceof RulesFailed ? `not copied, because its access rules could not be written: ${error.message}` : (error as Error).message;
      report.failed++;
    }
    record(item, 'copy');
    if (options.journal && done % 20 === 0) await options.journal.save(journal);
  };

  try {
    for (const url of containers) await copyContainer(url);
    await pool(resources, PARALLEL, copyOne);
    signal?.throwIfAborted();
  } finally {
    // Saved on abort and on errors too, so the next run resumes where this one stopped.
    await options.journal?.save(journal);
  }

  // 4. Delete the source: only after a clean run, only what is verifiably in the target, and only
  // if it has not changed since it was copied. The source root and its ACL stay.
  if (options.deleteSource && report.failed === 0) {
    const remove = async (url: string, headers: Record<string, string> = {}) => {
      signal?.throwIfAborted();
      const response = await fromFetch(url, { method: 'DELETE', headers, signal });
      if (response.ok) report.deletedFromSource++;
      const gone = response.ok || response.status === 404 || response.status === 410;
      step('delete', pathFor(src, url)!, gone ? 'copied' : 'failed');
      return gone;
    };
    const removeFile = async (url: string) => {
      const version = safe.get(url);
      if (!version) return false;
      if (isStrong(version)) return remove(url, { 'if-match': version });
      // Without a strong ETag the server cannot compare for us, so look again right before.
      const now = await fromFetch(url, { method: 'HEAD', headers: { accept: ACCEPT }, signal });
      return versionOf(now) === version && (await remove(url));
    };
    const kept = new Set<string>();
    for (const url of resources) {
      // An ACL goes only after what it protects.
      if (!(await removeFile(url))) kept.add(url);
      else if (acls.has(url + '.acl')) await remove(url + '.acl');
    }
    for (const url of containers.filter((c) => c !== src).sort((a, b) => depth(b) - depth(a))) {
      // The folder first: if somebody added a file, the server refuses, and its rules must still be there.
      const empty = async () => {
        try {
          return await isEmptyFolder(fromFetch, url, signal);
        } catch (error) {
          if (isAbort(error)) throw error;
          return false;
        }
      };
      if ([...kept].some((k) => k.startsWith(url)) || !(await empty()) || !(await remove(url))) kept.add(url);
      else if (acls.has(url + '.acl')) await remove(url + '.acl');
    }
    report.keptInSource = [...kept].map((url) => pathFor(src, url)!).sort();
  }

  report.ms = Date.now() - started;
  options.onProgress?.({ phase: 'done', done, total });
  return report;
}

function withSlash(url: string) {
  return url.endsWith('/') ? url : url + '/';
}

function depth(url: string) {
  return url.split('/').length;
}

const isAbort = (error: unknown) => (error as Error).name === 'AbortError';

class RulesFailed extends Error {}

interface Found {
  version: string;
}

const versionOf = (response: Response) => response.headers.get('etag') ?? response.headers.get('last-modified') ?? '';

/** Only strong ETags work with If-Match. */
const isStrong = (version: string) => version.startsWith('"');

/** What is at `url`, if anything. An unclear answer is an error, never "nothing". */
async function presence(fetch: Fetch, url: string, signal?: AbortSignal): Promise<Found | undefined> {
  const head = await fetch(url, { method: 'HEAD', headers: { accept: ACCEPT }, signal });
  if (head.ok) return { version: versionOf(head) };
  if (head.status === 404 || head.status === 410) return undefined;
  throw new Error(`cannot check the target: ${head.status}`);
}

/** True when the folder did not exist before. */
async function ensureContainer(fetch: Fetch, url: string): Promise<boolean> {
  const head = await fetch(url, { method: 'HEAD' });
  // Someone may write into a folder that they cannot read.
  if (head.ok || head.status === 401 || head.status === 403) return false;
  const put = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'text/turtle', link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"', 'if-none-match': '*' },
    body: '',
  });
  if (!put.ok && put.status !== 412 && put.status !== 409) {
    throw new Error(`cannot create container ${url}: ${put.status}`);
  }
  return put.ok;
}

/** An empty folder without access rules of its own. */
async function isBare(fetch: Fetch, url: string): Promise<boolean> {
  const list = await fetch(url, { headers: { accept: 'text/turtle' } });
  if (!list.ok || containedResources(await list.text(), url, baseType(list.headers.get('content-type'))).length) return false;
  return (await fetch(url + '.acl', { method: 'HEAD' })).status === 404;
}

async function isPodRoot(fetch: Fetch, url: string): Promise<boolean> {
  try {
    const head = await fetch(url, { method: 'HEAD' });
    return /<http:\/\/www\.w3\.org\/ns\/pim\/space#Storage>\s*;\s*rel="type"/.test(head.headers.get('link') ?? '');
  } catch {
    return false;
  }
}

async function sameContent(fetch: Fetch, url: string, expected: { rdf?: string; hash?: string }): Promise<boolean> {
  const response = await fetch(url, { headers: { accept: expected.rdf !== undefined ? 'text/turtle' : '*/*' } });
  if (!response.ok) return false;
  if (expected.rdf !== undefined) {
    const type = baseType(response.headers.get('content-type'));
    if (!canParse(type)) return false;
    const quads = parse(await response.text(), url, type);
    return (await canonicalNQuads(quads)) === expected.rdf;
  }
  if (expected.hash !== undefined) {
    return (await sha256(new Uint8Array(await response.arrayBuffer()))) === expected.hash;
  }
  return true;
}

/**
 * If an ACL grants acl:Control to anyone, make sure `owner` also has Read/Write/Control over
 * the ACL's resource (and, for a container ACL, its children).
 */
function keepOwnerControl(quads: ReturnType<typeof parse>, aclUrl: string, owner: string) {
  const resource = aclUrl.slice(0, -4);
  const text = serialize(quads);
  if (controllers(text, aclUrl, resource).includes(owner)) return quads;
  const extra = parse(
    `@prefix acl: <${NS.acl}> .
<${aclUrl}#zeroth-owner> a acl:Authorization ;
  acl:agent <${owner}> ;
  acl:accessTo <${resource}> ;
  ${resource.endsWith('/') ? `acl:default <${resource}> ;` : ''}
  acl:mode acl:Read, acl:Write, acl:Control .`,
    aclUrl,
  );
  return [...quads, ...extra];
}

export { isRdfType };
