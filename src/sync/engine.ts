// Two-way sync of a folder between two pods (either may be the zeroth pod).
//
// Per resource, the sync state remembers the ETag each side had after the last sync:
// - changed on one side only → copied to the other (RDF rebased into the other pod's IRIs);
// - changed on both → RDF documents are merged with Solid CRDT operations (see merge.ts), other
//   files keep the newer version and save the older one as a "conflict" copy next to it;
// - deleted on one side and unchanged on the other → deleted there too; deleted on one side but
//   changed on the other → kept (restored), unless `deleteConflicts` is 'delete';
// - new on one side → created on the other; new on both → merged as above.
// A new ETag alone is no change: servers may give the same content a new one, for example after a
// restart. So the content is compared with the last synced version before anything is concluded.
// Every write is conditional (If-Match / If-None-Match), and a lost race re-runs that resource.

import type { Quad } from 'n3';
import { canonicalNQuads, sha256, toNQuads } from '../canonical.ts';
import { ACCEPT, PARALLEL, crawl, isEmptyFolder, pool, type Fetch } from '../crawl.ts';
import { baseType, pathFor } from '../layout.ts';
import { canParse, parse, rebaseQuads, serialize } from '../rdf.ts';
import { crdtQuads, makeOperation, readCrdt, type Operation } from './crdt.ts';
import { ownIdentity, withoutIdentity } from './identity.ts';
import { mergeDocument } from './merge.ts';

export interface Endpoint {
  fetch: Fetch;
  /** Folder URL, ending in `/`. */
  root: string;
  label?: string;
}

export interface SideState {
  etag?: string;
}

export interface EntryState {
  kind: 'container' | 'rdf' | 'file';
  a: SideState;
  b: SideState;
  hash?: string;
  syncedAt: string;
}

export interface SyncState {
  version: 1;
  a: string;
  b: string;
  lastSync?: string;
  entries: Record<string, EntryState>;
}

export interface SyncStateStore {
  load(): Promise<SyncState | undefined>;
  save(state: SyncState): Promise<void>;
  loadBase(path: string): Promise<string | undefined>;
  saveBase(path: string, nquads: string): Promise<void>;
  removeBase(path: string): Promise<void>;
}

export type SyncAction =
  | 'unchanged'
  | 'copied-a-to-b'
  | 'copied-b-to-a'
  | 'merged'
  | 'identical'
  | 'conflict-copy'
  | 'deleted-on-a'
  | 'deleted-on-b'
  | 'restored'
  | 'created-container'
  | 'failed';

export interface SyncItem {
  path: string;
  action: SyncAction;
  detail?: string;
}

export interface SyncReport {
  items: SyncItem[];
  changed: number;
  failed: number;
  ms: number;
}

export interface SyncOptions {
  a: Endpoint;
  b: Endpoint;
  state: SyncStateStore;
  /** Also sync ACL documents (default false: access rules usually differ between pods). */
  acls?: boolean;
  deleteConflicts?: 'keep' | 'delete';
  exclude?: (path: string) => boolean;
  signal?: AbortSignal;
  now?: () => Date;
  onProgress?: (e: { done: number; total: number; path: string; action?: SyncAction }) => void;
}

interface Listed {
  url: string;
  container: boolean;
  etag?: string;
  lastModified?: string;
  contentType?: string;
}

const withSlash = (u: string) => (u.endsWith('/') ? u : u + '/');
const depth = (p: string) => p.split('/').filter(Boolean).length;

export async function syncFolders(options: SyncOptions): Promise<SyncReport> {
  const started = Date.now();
  const now = options.now ?? (() => new Date());
  const a: Endpoint = { ...options.a, root: withSlash(options.a.root) };
  const b: Endpoint = { ...options.b, root: withSlash(options.b.root) };
  const state: SyncState = (await options.state.load()) ?? { version: 1, a: a.root, b: b.root, entries: {} };
  if (state.a !== a.root || state.b !== b.root) {
    throw new Error(`sync state belongs to ${state.a} ⇄ ${state.b}`);
  }
  const report: SyncReport = { items: [], changed: 0, failed: 0, ms: 0 };
  const skip = (path: string) =>
    path.endsWith('.meta') || (!options.acls && (path.endsWith('.acl') || path.endsWith('/.acl'))) || !!options.exclude?.(path);

  // Paths that could not be read on some side. They are left alone on both: an unreadable resource
  // must never look like a deleted one.
  const unreadable = new Map<string, string>();
  const isUnreadable = (path: string) => [...unreadable.keys()].some((u) => path === u || (u.endsWith('/') && path.startsWith(u)));

  const list = async (side: Endpoint) => {
    const out = new Map<string, Listed>();
    for await (const item of crawl(side.root, {
      fetch: side.fetch,
      acls: !!options.acls,
      signal: options.signal,
      onError: (url, error) => {
        // A 404 means it was deleted between listing and reading; anything else is unknown.
        if (!/^(404|410)\b/.test(error.message)) unreadable.set(pathFor(side.root, url) ?? url, `${side.root}: ${error.message}`);
      },
    })) {
      const path = pathFor(side.root, item.url)!;
      if (path !== '' && !skip(path)) out.set(path, item);
      if (item.acl && options.acls) {
        const aclPath = pathFor(side.root, item.acl);
        if (aclPath !== undefined && !out.has(aclPath)) {
          const head = await side.fetch(item.acl, { method: 'HEAD', headers: { accept: ACCEPT } });
          if (!head.ok && head.status !== 404) unreadable.set(aclPath, `${side.root}: ${head.status}`);
          if (head.ok) out.set(aclPath, { url: item.acl, container: false, etag: head.headers.get('etag') ?? undefined, lastModified: head.headers.get('last-modified') ?? undefined, contentType: head.headers.get('content-type') ?? undefined });
        }
      }
    }
    return out;
  };
  // A folder that does not exist yet on one side is created (the first sync into a new folder).
  for (const side of [a, b]) {
    const head = await side.fetch(side.root, { method: 'HEAD' });
    if (head.status === 404) {
      // Recreating a folder that was synced before would read as "everything was deleted here".
      if (Object.keys(state.entries).length) {
        throw new Error(`${side.root} no longer exists. Nothing was changed; restore it, or reset this sync to start over.`);
      }
      await createContainer(side, side.root);
    }
    else if (!head.ok) throw new Error(`${side.root}: ${head.status}`);
  }
  const [listA, listB] = await Promise.all([list(a), list(b)]);
  const paths = [...new Set([...listA.keys(), ...listB.keys(), ...Object.keys(state.entries)])].filter((p) => !skip(p) && !isUnreadable(p));
  const containers = paths.filter((p) => p.endsWith('/')).sort((x, y) => depth(x) - depth(y));
  const files = paths.filter((p) => !p.endsWith('/')).sort();
  const total = paths.length + unreadable.size;
  let done = 0;
  const record = (path: string, action: SyncAction, detail?: string) => {
    report.items.push({ path, action, detail });
    if (action !== 'unchanged' && action !== 'identical') report.changed++;
    if (action === 'failed') report.failed++;
    done++;
    options.onProgress?.({ done, total, path, action });
  };

  for (const [path, error] of unreadable) record(path, 'failed', `cannot read ${error}`);

  // 1. Containers that are new on one side get created on the other.
  const removedContainers: { path: string; side: 'a' | 'b' }[] = [];
  for (const path of containers) {
    const inA = listA.has(path), inB = listB.has(path), known = state.entries[path];
    try {
      if (inA && inB) {
        state.entries[path] = { kind: 'container', a: {}, b: {}, syncedAt: now().toISOString() };
        record(path, 'unchanged');
      } else if (!inA && !inB) {
        delete state.entries[path];
        record(path, 'unchanged');
      } else if (known) {
        // Existed on both at the last sync and is gone from one side: delete it after its files.
        removedContainers.push({ path, side: inA ? 'a' : 'b' });
      } else {
        const target = inA ? b : a;
        await createContainer(target, target.root + path);
        state.entries[path] = { kind: 'container', a: {}, b: {}, syncedAt: now().toISOString() };
        record(path, 'created-container', inA ? 'on b' : 'on a');
      }
    } catch (error) {
      record(path, 'failed', (error as Error).message);
    }
  }

  try {
    // 2. Files.
    await pool(files, PARALLEL, async (path) => {
      options.signal?.throwIfAborted();
      let attempt = 0;
      for (;;) {
        try {
          const action = await syncFile(path, attempt === 0 ? listA.get(path) : await head(a, path), attempt === 0 ? listB.get(path) : await head(b, path));
          record(path, action.action, action.detail);
          break;
        } catch (error) {
          if (error instanceof Conflict412 && attempt < 3) {
            attempt++;
            continue;
          }
          record(path, 'failed', (error as Error).message);
          break;
        }
      }
      if (done % 25 === 0) await options.state.save(state);
    });

    // 3. Containers deleted on one side, deepest first, when nothing is left in them.
    for (const { path, side } of removedContainers.sort((x, y) => depth(y.path) - depth(x.path))) {
      const target = side === 'a' ? a : b;
      const stillHasFiles = files.some((f) => f.startsWith(path) && state.entries[f]);
      if (stillHasFiles) {
        // Something inside was kept (a restore); recreate the container on the other side instead.
        const other = side === 'a' ? b : a;
        try {
          await createContainer(other, other.root + path);
          record(path, 'restored');
        } catch (error) {
          record(path, 'failed', (error as Error).message);
        }
        continue;
      }
      options.signal?.throwIfAborted();
      try {
        if (!(await isEmptyFolder(target.fetch, target.root + path))) throw new Error('not deleted, because it is not empty');
        const response = await target.fetch(target.root + path, { method: 'DELETE' });
        if (!response.ok && response.status !== 404) throw new Error(`delete ${response.status}`);
        delete state.entries[path];
        record(path, side === 'a' ? 'deleted-on-a' : 'deleted-on-b');
      } catch (error) {
        record(path, 'failed', (error as Error).message);
      }
    }
    state.lastSync = now().toISOString();
  } finally {
    // Also when stopped halfway: what was done must not look like edits on both sides next time.
    await options.state.save(state);
  }
  report.ms = Date.now() - started;
  return report;

  // ---------------------------------------------------------------------------------------------

  async function syncFile(path: string, la?: Listed, lb?: Listed): Promise<{ action: SyncAction; detail?: string }> {
    const known = state.entries[path];
    if (!la && !lb) {
      if (known) {
        delete state.entries[path];
        await options.state.removeBase(path);
      }
      return { action: 'unchanged' };
    }
    if (la && lb) {
      // Equal content under another content type is a change that has to be copied.
      const sameType = baseType(la.contentType ?? null) === baseType(lb.contentType ?? null);
      const changedA = await isChanged(path, 'a', la, sameType);
      const changedB = await isChanged(path, 'b', lb, sameType);
      if (!changedA && !changedB) return { action: 'unchanged' };
      if (changedA && !changedB) return copy(path, a, b, la, lb, 'copied-a-to-b');
      if (changedB && !changedA) return copy(path, b, a, lb, la, 'copied-b-to-a');
      return reconcile(path, la, lb);
    }
    // Present on one side only.
    const [present, from, to, listed] = la ? (['a', a, b, la] as const) : (['b', b, a, lb!] as const);
    if (!known) return copy(path, from, to, listed, undefined, present === 'a' ? 'copied-a-to-b' : 'copied-b-to-a');
    if (!(await isChanged(path, present, listed, true, true)) || options.deleteConflicts === 'delete') {
      const response = await from.fetch(listed.url, { method: 'DELETE', headers: listed.etag ? { 'if-match': listed.etag } : {} });
      if (response.status === 412) throw new Conflict412();
      if (!response.ok && response.status !== 404) throw new Error(`delete ${response.status}`);
      delete state.entries[path];
      await options.state.removeBase(path);
      return { action: present === 'a' ? 'deleted-on-a' : 'deleted-on-b' };
    }
    // Deleted on one side, edited on the other: keep the edit.
    await copy(path, from, to, listed, undefined, 'restored');
    return { action: 'restored', detail: `deleted on ${present === 'a' ? 'b' : 'a'} but changed on ${present}` };
  }

  /**
   * Whether one side was edited since the last sync. When only its validator is new, the entry and
   * `listed` get the new one. `strict` also counts triples that are never synced (who the pod's owner is).
   */
  async function isChanged(path: string, name: 'a' | 'b', listed: Listed, compare: boolean, strict = false): Promise<boolean> {
    const known = state.entries[path];
    if (!known) return true;
    if (sameVersion(known[name].etag, listed)) return false;
    if (!compare) return true;
    const side = name === 'a' ? a : b;
    const current = await read(side, path);
    if (known.kind === 'file') {
      if (!known.hash || known.hash !== (await sha256(current.bytes))) return true;
    } else {
      const baseText = await options.state.loadBase(path);
      if (baseText === undefined || !current.quads || (strict && ownIdentity(current.quads).length)) return true;
      const docA = a.root + path;
      const inA = await rehash(rebaseQuads(withoutIdentity(current.quads), [[side.root, a.root]]), docA);
      const base = await rehash(withoutIdentity(parse(baseText, docA, 'application/n-quads')), docA);
      if ((await canonicalNQuads(inA)) !== (await canonicalNQuads(base))) return true;
    }
    listed.etag = current.etag;
    listed.lastModified = current.lastModified;
    known[name] = { etag: current.etag ?? current.lastModified };
    return false;
  }

  async function head(side: Endpoint, path: string): Promise<Listed | undefined> {
    const url = side.root + path;
    const response = await side.fetch(url, { method: 'HEAD', headers: { accept: ACCEPT } });
    if (response.status === 404 || response.status === 410) return undefined;
    if (!response.ok) throw new Error(`HEAD ${response.status}`);
    return { url, container: false, etag: response.headers.get('etag') ?? undefined, lastModified: response.headers.get('last-modified') ?? undefined, contentType: response.headers.get('content-type') ?? undefined };
  }

  /** Copy one side's version over the other, conditionally. */
  async function copy(path: string, from: Endpoint, to: Endpoint, lf: Listed, lt: Listed | undefined, action: SyncAction): Promise<{ action: SyncAction }> {
    const source = await read(from, path);
    const fromIsA = from === a;
    let quadsInA: Quad[] | undefined;
    let body: Uint8Array = source.bytes;
    let contentType = source.contentType;
    if (source.quads) {
      const shared = withoutIdentity(source.quads);
      const targetQuads = await rehash(rebaseQuads(shared, [[from.root, to.root]]), to.root + path);
      let own: Quad[] = [];
      if (lt) {
        const target = await read(to, path);
        own = ownIdentity(target.quads ?? []);
        // Keep what was just read and what is replaced the same version.
        lt = { ...lt, etag: target.etag ?? lt.etag, lastModified: target.lastModified ?? lt.lastModified };
        const seen = fromIsA ? state.entries[path]?.b.etag : state.entries[path]?.a.etag;
        if (seen && !sameVersion(seen, lt)) throw new Conflict412();
      }
      body = new TextEncoder().encode(serialize([...targetQuads, ...own]));
      contentType = 'text/turtle';
      quadsInA = fromIsA ? shared : rebaseQuads(shared, [[from.root, a.root]]);
    }
    const etag = await write(to, path, body, contentType, lt);
    const fromEtag = source.etag ?? lf.etag ?? source.lastModified;
    state.entries[path] = {
      kind: source.quads ? 'rdf' : 'file',
      a: { etag: fromIsA ? fromEtag : etag },
      b: { etag: fromIsA ? etag : fromEtag },
      hash: source.quads ? undefined : await sha256(source.bytes),
      syncedAt: now().toISOString(),
    };
    if (quadsInA) await options.state.saveBase(path, toNQuads(quadsInA));
    return { action };
  }

  async function reconcile(path: string, la: Listed, lb: Listed): Promise<{ action: SyncAction; detail?: string }> {
    const [ra, rb] = await Promise.all([read(a, path), read(b, path)]);
    if (ra.quads && rb.quads) {
      const docA = a.root + path;
      const sharedA = withoutIdentity(ra.quads);
      const bInA = rebaseQuads(withoutIdentity(rb.quads), [[b.root, a.root]]);
      const [ca, cb] = await Promise.all([canonicalNQuads(sharedA), canonicalNQuads(await rehash(bInA, docA))]);
      const syncedAt = now().toISOString();
      if (ca === cb) {
        state.entries[path] = { kind: 'rdf', a: { etag: ra.etag ?? la.etag }, b: { etag: rb.etag ?? lb.etag }, syncedAt };
        await options.state.saveBase(path, toNQuads(sharedA));
        return { action: 'identical' };
      }
      const baseText = await options.state.loadBase(path);
      const known = state.entries[path];
      const base = baseText && known ? { quads: withoutIdentity(parse(baseText, docA, 'application/n-quads')), syncedAt: known.syncedAt } : undefined;
      const merged = await mergeDocument({
        docUrl: docA,
        a: { quads: sharedA, modified: httpDate(ra.lastModified ?? la.lastModified, syncedAt) },
        b: { quads: await rehash(bInA, docA), modified: httpDate(rb.lastModified ?? lb.lastModified, syncedAt) },
        base,
      });
      const mergedA = await rehash(merged.quads, docA);
      const mergedB = await rehash(rebaseQuads(merged.quads, [[a.root, b.root]]), b.root + path);
      const etagA = await write(a, path, new TextEncoder().encode(serialize([...mergedA, ...ownIdentity(ra.quads)])), 'text/turtle', ra);
      const etagB = await write(b, path, new TextEncoder().encode(serialize([...mergedB, ...ownIdentity(rb.quads)])), 'text/turtle', rb);
      state.entries[path] = { kind: 'rdf', a: { etag: etagA }, b: { etag: etagB }, syncedAt };
      await options.state.saveBase(path, toNQuads(mergedA));
      return { action: 'merged', detail: `backfilled ${merged.backfilled.a}+${merged.backfilled.b} operations` };
    }
    // Files (or RDF that cannot be parsed): identical bytes, or newer wins with a conflict copy.
    const [ha, hb] = await Promise.all([sha256(ra.bytes), sha256(rb.bytes)]);
    const syncedAt = now().toISOString();
    if (ha === hb) {
      state.entries[path] = { kind: 'file', a: { etag: ra.etag ?? la.etag }, b: { etag: rb.etag ?? lb.etag }, hash: ha, syncedAt };
      return { action: 'identical' };
    }
    const aNewer = Date.parse(ra.lastModified ?? la.lastModified ?? '') >= Date.parse(rb.lastModified ?? lb.lastModified ?? '');
    const [winner, loser, loserSide] = aNewer ? [ra, rb, 'b'] : [rb, ra, 'a'];
    const conflictPath = conflictName(path, loserSide, syncedAt);
    await write(a, conflictPath, loser.bytes, loser.contentType, undefined);
    await write(b, conflictPath, loser.bytes, loser.contentType, undefined);
    const etagA = aNewer ? ra.etag ?? la.etag : await write(a, path, winner.bytes, winner.contentType, ra);
    const etagB = aNewer ? await write(b, path, winner.bytes, winner.contentType, rb) : rb.etag ?? lb.etag;
    state.entries[path] = { kind: 'file', a: { etag: etagA }, b: { etag: etagB }, hash: aNewer ? ha : hb, syncedAt };
    const conflictEntry = { kind: 'file' as const, a: { etag: (await head(a, conflictPath))?.etag }, b: { etag: (await head(b, conflictPath))?.etag }, hash: aNewer ? hb : ha, syncedAt };
    state.entries[conflictPath] = conflictEntry;
    return { action: 'conflict-copy', detail: conflictPath };
  }
}

/** Whether a resource still has the validator recorded at the last sync (ETag, else Last-Modified). */
function sameVersion(recorded: string | undefined, listed: Listed): boolean {
  const current = listed.etag ?? listed.lastModified;
  return recorded !== undefined && recorded === current;
}

class Conflict412 extends Error {
  constructor() {
    super('changed during sync (412)');
  }
}

interface ReadResult {
  bytes: Uint8Array;
  contentType: string;
  etag?: string;
  lastModified?: string;
  quads?: Quad[];
}

async function read(side: Endpoint, path: string): Promise<ReadResult> {
  const url = side.root + path;
  const response = await side.fetch(url, { headers: { accept: ACCEPT } });
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`);
  const contentType = baseType(response.headers.get('content-type'));
  const bytes = new Uint8Array(await response.arrayBuffer());
  let quads: Quad[] | undefined;
  if (canParse(contentType)) {
    try {
      quads = parse(new TextDecoder().decode(bytes), url, contentType);
    } catch {
      quads = undefined;
    }
  }
  return { bytes, contentType, etag: response.headers.get('etag') ?? undefined, lastModified: response.headers.get('last-modified') ?? undefined, quads };
}

async function write(side: Endpoint, path: string, body: Uint8Array, contentType: string, existing: { etag?: string } | undefined): Promise<string | undefined> {
  const url = side.root + path;
  const headers: Record<string, string> = { 'content-type': contentType };
  if (existing?.etag) headers['if-match'] = existing.etag;
  else if (!existing) headers['if-none-match'] = '*';
  const response = await side.fetch(url, { method: 'PUT', headers, body: body as BodyInit });
  if (response.status === 412) throw new Conflict412();
  if (!response.ok) throw new Error(`PUT ${url}: ${response.status} ${await response.text().catch(() => '')}`.trim());
  const etag = response.headers.get('etag');
  if (etag) return etag;
  // No ETag in the answer (Community Solid Server). Read the resource back and take its validator
  // only if it still holds what was written: otherwise someone else wrote in between, and leaving
  // the validator open makes the next sync look at it again.
  const stored = await read(side, path);
  const same = stored.quads
    ? (await canonicalNQuads(stored.quads)) === (await canonicalNQuads(parse(new TextDecoder().decode(body), url, contentType)))
    : (await sha256(stored.bytes)) === (await sha256(body));
  return same ? stored.etag ?? stored.lastModified : undefined;
}

async function createContainer(side: Endpoint, url: string) {
  const response = await side.fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'text/turtle', link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"', 'if-none-match': '*' },
    body: '',
  });
  if (!response.ok && response.status !== 412 && response.status !== 409) throw new Error(`create container ${response.status}`);
}

function httpDate(value: string | undefined, fallback: string): string {
  const t = value ? Date.parse(value) : NaN;
  return new Date(Number.isNaN(t) ? fallback : t).toISOString();
}

function conflictName(path: string, side: string, when: string): string {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash + 1), name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const stamp = when.replace(/[:.]/g, '-');
  return dot > 0 ? `${dir}${name.slice(0, dot)}.conflict-${side}-${stamp}${name.slice(dot)}` : `${dir}${name}.conflict-${side}-${stamp}`;
}

/** Recompute content-addressed operation IRIs in the current frame (after rebasing). */
export async function rehash(quads: Quad[], docUrl: string): Promise<Quad[]> {
  const doc = readCrdt(quads);
  if (!doc.ops.size) return quads;
  const ops = new Map<string, Operation>();
  for (const op of doc.ops.values()) {
    const { iri: _old, ...rest } = op;
    const fresh = await makeOperation(rest, docUrl, doc.ns);
    ops.set(fresh.iri, fresh);
  }
  return [...doc.data, ...crdtQuads({ ns: doc.ns, ops, metadata: doc.metadata, tombstones: doc.tombstones })];
}
