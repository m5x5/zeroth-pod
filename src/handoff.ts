// Dragging to and from Pod Archive, the desktop app. The dragged data is an ordinary URL. Because the
// archive cannot read a pod that lives in this browser, the page announces the drag ("offer") and
// uploads the files itself once the archive says that this URL was dropped on it.

import { sha256 } from './canonical.ts';
import { baseType, hasDotSegments, pathFor } from './layout.ts';
import { ACCEPT, PARALLEL, crawl, linkTarget, pool, type CrawledResource, type Fetch } from './crawl.ts';
import { migrate, type MigrationReport } from './migrate.ts';

export const ARCHIVE = 'http://127.0.0.1:47800';

export type HandoffStatus = { state: 'sending'; done: number; total: number } | { state: 'sent'; documents: number } | { state: 'failed'; error: string };

/**
 * Checks that the program on the port is Pod Archive. Both share a key in a file, which a page must
 * never see, so a desktop app answers these two calls from its native side. The proof is
 * HMAC-SHA256(key, fields joined with "\n"); test vectors: test/fixtures/pod-archive-proof.json.
 * Without a prover, any program on the port can pose as the archive: ask the person first.
 */
export interface Prover {
  /** 32 random bytes in lowercase hex, to be used once. */
  nonce(): Promise<string>;
  prove(fields: string[], proof: string): Promise<boolean>;
}

const PROTOCOL = 'pod-archive/1';
const portOf = (archive: string) => new URL(archive).port;

async function proven(prover: Prover, fields: string[], proof: unknown): Promise<boolean> {
  if (typeof proof !== 'string' || fields.some((f) => /[\r\n]/.test(f))) return false;
  return prover.prove(fields, proof);
}

export interface OfferOptions {
  archive?: string;
  prover?: Prover;
  /** Asked after the archive took the drop and before any file is sent. */
  approve?: () => Promise<boolean>;
  /** How long to wait for the drop after the drag has ended, in ms. */
  patience?: number;
  /** Stops waiting, or stops the upload and discards what was sent. */
  signal?: AbortSignal;
  onStatus?: (status: HandoffStatus) => void;
}

/**
 * Call in `dragstart`, after setting the URL on the event. Resolves when the upload is done, or
 * quietly when the archive is not running, the URL was dropped somewhere else, or `ended` rejects.
 */
export async function offer(url: string, title: string, fetchPod: Fetch, ended: Promise<unknown>, options: OfferOptions = {}): Promise<void> {
  const archive = options.archive ?? ARCHIVE;
  const { signal } = options;
  // Handled from the start: the drag may be over before the archive has answered.
  const dropped = ended.then(() => true, () => false);
  let token: string;
  try {
    if (options.prover && !(await isArchive(archive, options.prover, signal))) return;
    const response = await fetch(`${archive}/offer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, title }), signal });
    if (!response.ok) return;
    token = (await response.json()).token;
  } catch {
    return; // not running
  }
  if (!(await dropped) || signal?.aborted) return;
  if (!(await accepted(archive, token, url, options))) return;
  const into = `${archive}/in/${token}`;
  if (options.approve && !(await options.approve().catch(() => false))) {
    await fetch(`${into}/abort`, { method: 'POST' }).catch(() => {});
    return;
  }
  try {
    const documents = await upload(url, fetchPod, into, options.onStatus, signal);
    options.onStatus?.({ state: 'sent', documents });
  } catch (error) {
    await fetch(`${into}/abort`, { method: 'POST' }).catch(() => {});
    options.onStatus?.({ state: 'failed', error: (error as Error).message });
  }
}

async function isArchive(archive: string, prover: Prover, signal?: AbortSignal): Promise<boolean> {
  const nonce = await prover.nonce();
  const response = await fetch(`${archive}/hello`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce }), signal });
  return response.ok && proven(prover, [PROTOCOL, 'hello', portOf(archive), nonce], (await response.json()).proof);
}

async function accepted(archive: string, token: string, url: string, { patience = 5000, prover, signal }: OfferOptions): Promise<boolean> {
  const until = Date.now() + patience;
  const ask = async (query = '') => {
    const response = await fetch(`${archive}/offer/${token}${query}`, { signal });
    return (response.ok ? await response.json() : { state: 'gone' }) as { state: string; proof?: string };
  };
  try {
    for (;;) {
      const { state } = await ask();
      if (state === 'accepted') {
        if (!prover) return true;
        const nonce = await prover.nonce();
        const answer = await ask(`?nonce=${nonce}`);
        return answer.state === 'accepted' && (await proven(prover, [PROTOCOL, 'offer', portOf(archive), token, answer.state, url, nonce], answer.proof));
      }
      if (state === 'gone' || Date.now() > until) return false;
      await new Promise((r) => setTimeout(r, 200));
    }
  } catch {
    return false;
  }
}

async function upload(root: string, fetchPod: Fetch, into: string, onStatus?: OfferOptions['onStatus'], signal?: AbortSignal): Promise<number> {
  const files = new Map<string, { url: string; acl: boolean }>();
  const add = (item: CrawledResource) => {
    if (!item.container) files.set(item.url, { url: item.url, acl: item.url.endsWith('.acl') });
    if (item.acl && item.acl.startsWith(root)) files.set(item.acl, { url: item.acl, acl: true });
  };
  if (root.endsWith('/')) {
    // An archive with gaps must not look complete, so one unreadable file stops the upload.
    for await (const item of crawl(root, { fetch: fetchPod, signal, onError: (url, error) => { throw new Error(`Cannot read ${url}: ${error.message}`); } })) add(item);
  } else {
    const head = await fetchPod(root, { method: 'HEAD', headers: { accept: ACCEPT }, signal });
    if (!head.ok) throw new Error(`Cannot read ${root}: ${head.status}`);
    add({ url: root, container: false, acl: linkTarget(head, 'acl') });
  }
  let done = 0, sent = 0;
  await pool(files.values(), PARALLEL, async ({ url, acl }) => {
    signal?.throwIfAborted();
    const response = await fetchPod(url, { headers: { accept: ACCEPT }, signal });
    if (!(acl && response.status === 404)) {
      if (!response.ok) throw new Error(`Cannot read ${url}: ${response.status}`);
      const headers: Record<string, string> = { 'content-type': baseType(response.headers.get('content-type')) };
      const etag = response.headers.get('etag'), modified = response.headers.get('last-modified');
      if (etag) headers['x-source-etag'] = etag;
      if (modified) headers['x-source-last-modified'] = modified;
      if (acl) headers['x-acl'] = '1';
      const put = await fetch(`${into}/${pathFor(root, url) ?? ''}`, { method: 'PUT', headers, body: await response.blob(), signal });
      if (!put.ok) throw new Error(`The archive refused ${url}: ${put.status} ${await put.text()}`);
      sent++;
    }
    onStatus?.({ state: 'sending', done: ++done, total: files.size });
  });
  const finish = await fetch(`${into}/finish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ documents: sent }), signal });
  if (!finish.ok) throw new Error(`The archive could not finish: ${finish.status} ${await finish.text()}`);
  return sent;
}

/** The archive share in a drop, if there is one. */
export function droppedShare(data: DataTransfer, archive = ARCHIVE): string | undefined {
  const text = data.getData('text/uri-list') || data.getData('text/plain');
  for (const line of text.split(/\r?\n/)) {
    // Parsed first, so that `/out/../` is not taken for a share.
    const url = URL.canParse(line.trim()) ? new URL(line.trim()).href : '';
    if (url.startsWith(`${archive}/out/`)) return url;
  }
  return undefined;
}

/** The archive cannot read some files of the share, so it gave nothing. `paths` is what it says, unproven. */
export class DamagedShare extends Error {
  readonly paths: string[];
  constructor(paths: string[]) {
    super(`Damaged in the archive: ${paths.join(', ')}. In Pod Archive you can share the rest without them.`);
    this.paths = paths;
  }
}

export interface ReceiveReport extends MigrationReport {
  /**
   * Where the access rules of the share come from. `unknown`: they came from outside the archived
   * folder, so the copy takes on those of the target; warn when others can read that. Undefined without a prover.
   */
  rules?: 'own' | 'inherited' | 'unknown';
  /** Paths in the share whose own access rules could not be read when they were archived. Warn as for `unknown`. */
  rulesUnknown?: string[];
}

/** Copy a share into `folder`. What is already there is kept, with its access rules. */
export async function receive(share: string, folder: string, fetchPod: Fetch, options: { owner?: string; prover?: Prover; signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<ReceiveReport> {
  const checked = options.prover && (await manifest(share, options.prover, options.signal));
  const source: Fetch = checked?.fetch ?? ((i, n) => fetch(i, n));
  const finish = async (running: Promise<MigrationReport>): Promise<ReceiveReport> => {
    const report: ReceiveReport = { ...(await running), rules: checked?.rules, rulesUnknown: checked?.rulesUnknown };
    const failed = (path: string, error: string) => {
      report.failed++;
      report.items.push({ path, status: 'failed', error });
    };
    for (const path of checked?.missing ?? []) failed(path, 'it is damaged in the archive');
    for (const path of checked?.unread() ?? []) failed(path, 'the archive did not deliver it');
    return report;
  };
  const name = share.replace(/\/$/, '').split('/').pop()!;
  if (share.endsWith('/')) {
    // `<archive>/out/<share id>/` alone is a whole item; its folder name comes from the title header.
    const isRoot = /\/out\/[^/]+\/$/.test(share);
    const title = isRoot ? (await source(share, { method: 'HEAD', signal: options.signal })).headers.get('x-archive-name') : null;
    const target = title ? encodeURIComponent(decodeURIComponent(title)) : name;
    if (hasDotSegments(target)) throw new Error('The archive gave a name that cannot be used for a folder.');
    return finish(migrate({
      from: { fetch: source, root: share },
      to: { fetch: fetchPod, root: `${folder}${target}/` },
      targetOwner: options.owner,
      signal: options.signal,
      onProgress: (e) => options.onProgress?.(e.done, e.total),
    }));
  }
  const parent = share.slice(0, share.lastIndexOf('/') + 1);
  return finish(migrate({
    from: { root: parent, fetch: only(share, parent, source) },
    to: { fetch: fetchPod, root: folder },
    targetOwner: options.owner,
    signal: options.signal,
    onProgress: (e) => options.onProgress?.(e.done, e.total),
  }));
}

/**
 * The proven list of what a share holds, and a fetch that refuses everything that is not on it. The
 * proof covers the content, so it also holds when another program takes over the port meanwhile.
 */
async function manifest(share: string, prover: Prover, signal?: AbortSignal): Promise<{ fetch: Fetch; unread: () => string[]; missing: string[]; rules: ReceiveReport['rules']; rulesUnknown: string[] }> {
  const { origin, pathname } = new URL(share);
  const id = pathname.split('/')[2];
  const base = `${origin}/out/${id}/`;
  const nonce = await prover.nonce();
  const response = await fetch(`${origin}/manifest/${id}?nonce=${nonce}`, { signal });
  if (!response.ok) {
    const paths = await response.json().then((e) => (e.error === 'damaged' && Array.isArray(e.paths) ? e.paths.map(String) : []), () => []);
    throw paths.length ? new DamagedShare(paths) : new Error(`The archive did not say what it holds: ${response.status}`);
  }
  const body = new Uint8Array(await response.arrayBuffer());
  const fields = [PROTOCOL, 'out', portOf(origin), id, await sha256(body), nonce];
  if (!(await proven(prover, fields, response.headers.get('x-archive-proof')))) throw new Error('This does not come from Pod Archive.');
  const { documents, missing = [], rules = 'unknown', rulesUnknown = [] } = JSON.parse(new TextDecoder().decode(body)) as { documents: { path: string; size: number; sha256: string }[]; missing?: string[]; rules?: ReceiveReport['rules']; rulesUnknown?: string[] };
  const known = new Map(documents.map((d) => [base + d.path, d]));
  const inside = (url: string) => url === share || url === `${share}.acl` || (share.endsWith('/') && url.startsWith(share));
  const unread = new Set([...known.keys()].filter(inside));
  return {
    missing,
    rules,
    rulesUnknown,
    unread: () => [...unread].map((url) => url.slice(base.length)),
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const answer = await fetch(input, init);
      if (url.endsWith('/') || (init?.method ?? 'GET') !== 'GET') return answer;
      const expected = known.get(url);
      // Access rules that exist must not be passed off as missing.
      if (!answer.ok) return answer.status === 404 && expected ? new Response('', { status: 502 }) : answer;
      const bytes = new Uint8Array(await answer.arrayBuffer());
      if (!expected || expected.size !== bytes.length || expected.sha256 !== (await sha256(bytes))) throw new Error('it is not what the archive listed');
      unread.delete(url);
      return new Response(bytes, { status: answer.status, headers: answer.headers });
    },
  };
}

/** A folder view that lists one document only. */
function only(url: string, parent: string, source: Fetch): Fetch {
  return async (input, init) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (target !== parent) return source(input, init);
    return new Response(`<${parent}> <http://www.w3.org/ns/ldp#contains> <${url}> .`, { headers: { 'content-type': 'text/turtle' } });
  };
}
