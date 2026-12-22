// ZerothPod: the sparq-lws-wasm Solid server, loaded from plain files and writing every change
// back to them. Runs anywhere wasm and a FileStore run: a Web Worker, a page, a Service Worker,
// Node.

import {
  INTERNAL_PREFIX,
  baseType,
  containerPath,
  fileForResource,
  isInternalName,
  parentPath,
  resourceForFile,
  type FileLocation,
} from '../layout.ts';
import { canParse, controllers, parse, rebaseQuads, serialize } from '../rdf.ts';
import { readText, walk, writeText, type FileStore } from '../storage/types.ts';
import type { LwsWasm, SolidServer } from './wasm.ts';

export interface PodConfig {
  /** Base URL of the pod root, ending in `/`. */
  baseUrl: string;
  /** The WebID the local user acts as; it holds acl:Control over the root. */
  ownerWebId: string;
  /** Identifies this copy of the files; sync state belongs to one copy. */
  id: string;
}

export interface OpenOptions {
  wasm: LwsWasm;
  store: FileStore;
  /** Defaults to the config saved in the store, then to `https://zeroth.pod/`. */
  baseUrl?: string;
  /** Defaults to the saved config, then a controller named in the root `.acl`, then `<base>profile/card#me`. */
  ownerWebId?: string;
  /** Create a profile document for a fresh pod (default true). */
  seedProfile?: boolean;
  onProgress?: (event: LoadProgress) => void;
}

export interface LoadProgress {
  phase: 'scan' | 'load' | 'done';
  done: number;
  total: number;
  path?: string;
}

export interface LoadReport {
  files: number;
  containers: number;
  skipped: { file: string; status: number; reason: string }[];
  ms: number;
}

export interface PodChange {
  kind: 'write' | 'delete';
  path: string;
}

const CONFIG_FILE = 'config.json';
export const DEFAULT_BASE = 'https://zeroth.pod/me/';
const MUTATING = new Set(['PUT', 'POST', 'PATCH', 'DELETE']);

export class ZerothPod {
  readonly config: PodConfig;
  private server: SolidServer;
  /** Where each resource path currently lives on disk. */
  private index = new Map<string, FileLocation>();
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(change: PodChange) => void>();
  lastLoad?: LoadReport;

  readonly wasm: LwsWasm;
  readonly store: FileStore;

  private constructor(wasm: LwsWasm, store: FileStore, config: PodConfig) {
    this.wasm = wasm;
    this.store = store;
    this.config = config;
    // sparq-lws-core serves pods as direct children of its origin (`https://host/alice/`), so the
    // server's base is the origin and request paths keep the pod segment.
    this.server = new wasm.SolidServer(new URL(config.baseUrl).origin, config.ownerWebId);
  }

  static async open(options: OpenOptions): Promise<ZerothPod> {
    const { store } = options;
    const saved = await readConfig(store);
    const baseUrl = normalizeBase(options.baseUrl ?? saved?.baseUrl ?? DEFAULT_BASE);
    const rootAcl = await readText(store, [], '.acl');
    // The URL the files were written for: our own config, an export's source, or, for folders
    // written for a pod at the origin root (root-relative `</…>` references, like the old Data
    // Kitchen myPod), the origin.
    const filesBase = saved?.baseUrl ?? (await exportSource(store)) ?? (rootAcl && /<\/(?!\/)/.test(rootAcl) ? new URL(baseUrl).origin + '/' : baseUrl);
    const rebase: [string, string][] = filesBase !== baseUrl ? [[filesBase, baseUrl]] : [];
    let ownerWebId = options.ownerWebId ?? (saved?.baseUrl === baseUrl ? saved?.ownerWebId : undefined);
    if (!ownerWebId && rootAcl) {
      const found = safeControllers(rootAcl, filesBase + '.acl', filesBase)[0];
      if (found) ownerWebId = rebaseIri(found, rebase);
    }
    if (!ownerWebId && saved?.ownerWebId) ownerWebId = rebaseIri(saved.ownerWebId, rebase);
    ownerWebId ??= baseUrl + 'profile/card#me';
    const pod = new ZerothPod(options.wasm, store, { baseUrl, ownerWebId, id: saved?.id ?? crypto.randomUUID() });
    const fresh = !(await store.list([])).some((e) => !isInternalName(e.name));
    pod.lastLoad = await pod.load(options.onProgress, filesBase);
    await writeText(store, [INTERNAL_PREFIX], CONFIG_FILE, JSON.stringify(pod.config, null, 2) + '\n');
    if (fresh && options.seedProfile !== false) await pod.seed();
    return pod;
  }

  get baseUrl() {
    return this.config.baseUrl;
  }

  /** Called after every change that reached the files. */
  onChange(listener: (change: PodChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Whether `url` is served by this pod. */
  owns(url: string): boolean {
    return url.startsWith(this.baseUrl) || url + '/' === this.baseUrl;
  }

  /**
   * A `fetch` for this pod. Requests act as the owner unless `as` names another WebID (or `null`
   * for an anonymous request). Mutations are serialized and written to the files before the
   * response resolves.
   */
  fetch = async (input: RequestInfo | URL, init?: RequestInit & { as?: string | null }): Promise<Response> => {
    const request = new Request(input as RequestInfo, init);
    const as = init && 'as' in init ? init.as : this.config.ownerWebId;
    const body = request.method === 'GET' || request.method === 'HEAD' ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
    const headers: string[] = [];
    request.headers.forEach((value, name) => {
      // The pod authenticates by the host-supplied WebID; credentials meant for other servers stay out.
      if (name !== 'authorization' && name !== 'dpop' && name !== 'cookie') headers.push(name, value);
    });
    const result = await this.handle(request.method, request.url, headers, body, as);
    const status = result.status;
    const nullBody = status === 204 || status === 304 || request.method === 'HEAD' || (status >= 100 && status < 200);
    const response = new Response(nullBody ? null : (result.body as BodyInit), { status, headers: pairs(result.headers) });
    Object.defineProperty(response, 'url', { value: request.url });
    return response;
  };

  /** Low-level request entry with flat headers, used by the worker host. */
  handle(method: string, url: string, headers: string[], body: Uint8Array, as?: string | null) {
    const run = () => this.dispatch(method.toUpperCase(), url, headers, body, as);
    if (!MUTATING.has(method.toUpperCase())) return this.queue.then(run, run);
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  private async dispatch(method: string, url: string, headers: string[], body: Uint8Array, as?: string | null) {
    const target = new URL(url);
    if (!this.owns(target.href)) {
      return { status: 404, headers: ['content-type', 'text/plain'], body: new TextEncoder().encode('not in this pod') };
    }
    const response = await this.server.handleRequest(method, this.requestPath(target), headers, body, as ?? undefined);
    const result = { status: response.status, headers: [...response.headers], body: new Uint8Array(response.body) };
    response.free?.();
    if (MUTATING.has(method) && result.status >= 200 && result.status < 300) {
      await this.persistAfter(method, target.href, result.headers);
    }
    return result;
  }

  private requestPath(url: URL): string {
    return url.pathname + url.search;
  }

  private pathOf(url: string): string {
    const clean = url.split('#')[0].split('?')[0];
    return clean.startsWith(this.baseUrl) ? clean.slice(this.baseUrl.length) : '';
  }

  // ---- loading -------------------------------------------------------------------------------

  private async load(onProgress?: (e: LoadProgress) => void, filesBase = this.baseUrl): Promise<LoadReport> {
    const rebase: [string, string][] = filesBase !== this.baseUrl ? [[filesBase, this.baseUrl]] : [];
    const rebased: string[] = [];
    const started = Date.now();
    const files: { dirs: string[]; name: string }[] = [];
    const dirs: string[][] = [];
    onProgress?.({ phase: 'scan', done: 0, total: 0 });
    for await (const f of walk(this.store, [], isInternalName, (d) => dirs.push(d))) files.push(f);

    // Plain resources first, then ACLs (deepest first, the root's last) so a restrictive ACL
    // never blocks loading the files below it.
    const isAcl = (n: string) => n === '.acl' || n.endsWith('.acl');
    files.sort((a, b) => {
      const aa = isAcl(a.name), ba = isAcl(b.name);
      if (aa !== ba) return aa ? 1 : -1;
      if (aa) return b.dirs.length - a.dirs.length;
      return 0;
    });

    const report: LoadReport = { files: 0, containers: 0, skipped: [], ms: 0 };
    const rootStatus = await this.ensureContainer('');
    if (rootStatus >= 300) throw new Error(`cannot create the pod root (${rootStatus})`);
    const total = files.length + dirs.length;
    let done = 0;
    for (const d of dirs) {
      if (d.length === 0) continue;
      const path = containerPath(d);
      this.index.set(path, { dirs: d });
      const status = await this.ensureContainer(path);
      if (status >= 300) report.skipped.push({ file: d.join('/') + '/', status, reason: 'container' });
      else report.containers++;
      onProgress?.({ phase: 'load', done: ++done, total, path });
    }
    // Reading is the slow part in a browser, so a few files are read ahead.
    const ahead: Promise<Uint8Array | undefined>[] = [];
    for (const [i, f] of files.entries()) {
      for (let k = ahead.length; k < files.length && k < i + 32; k++) {
        const next = this.store.read(files[k].dirs, files[k].name);
        next.catch(() => {}); // reported when it is awaited below
        ahead.push(next);
      }
      const { path, contentType } = resourceForFile(f.dirs, f.name);
      let bytes = (await ahead[i])!;
      ahead[i] = Promise.resolve(undefined); // let the bytes go
      let putType = contentType;
      if (rebase.length && canParse(contentType)) {
        try {
          const quads = parse(new TextDecoder().decode(bytes), filesBase + path, contentType);
          bytes = new TextEncoder().encode(serialize(rebaseQuads(quads, rebase)));
          putType = 'text/turtle';
          rebased.push(path);
        } catch {
          // Not parsable: load the bytes as they are.
        }
      }
      if (path === '.meta' || path.endsWith('/.meta')) {
        // Container metadata (CSS layout): not loaded into the server, kept on disk untouched.
        onProgress?.({ phase: 'load', done: ++done, total, path });
        continue;
      }
      const response = await this.server.handleRequest(
        'PUT',
        this.requestPath(new URL(this.baseUrl + path)),
        ['content-type', putType],
        bytes,
        this.config.ownerWebId,
      );
      const status = response.status;
      const reason = status >= 300 ? new TextDecoder().decode(response.body).slice(0, 300) : '';
      response.free?.();
      if (status >= 300) report.skipped.push({ file: [...f.dirs, f.name].join('/'), status, reason });
      else {
        report.files++;
        this.index.set(path, { dirs: f.dirs, file: f.name });
      }
      onProgress?.({ phase: 'load', done: ++done, total, path });
    }
    // Files that were rebased are rewritten for the new base, so the folder stays consistent.
    for (const path of rebased) await this.mirror(path);
    report.ms = Date.now() - started;
    onProgress?.({ phase: 'done', done, total });
    return report;
  }

  private async ensureContainer(path: string): Promise<number> {
    const head = await this.server.handleRequest('HEAD', this.requestPath(new URL(this.baseUrl + path)), [], new Uint8Array(), this.config.ownerWebId);
    const exists = head.status < 300;
    head.free?.();
    if (exists) return 200;
    const put = await this.server.handleRequest(
      'PUT',
      this.requestPath(new URL(this.baseUrl + path)),
      ['content-type', 'text/turtle', 'link', '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"'],
      new Uint8Array(),
      this.config.ownerWebId,
    );
    const status = put.status;
    put.free?.();
    return status;
  }

  private async seed() {
    const webId = this.config.ownerWebId;
    const rootAcl = `@prefix acl: <http://www.w3.org/ns/auth/acl#> .
<#owner> a acl:Authorization ;
  acl:agent <${webId}> ;
  acl:accessTo <./> ;
  acl:default <./> ;
  acl:mode acl:Read, acl:Write, acl:Control .
`;
    await this.fetch(this.baseUrl + '.acl', { method: 'PUT', headers: { 'content-type': 'text/turtle' }, body: rootAcl });
    if (!webId.startsWith(this.baseUrl)) return;
    const doc = webId.split('#')[0];
    const card = `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
@prefix solid: <http://www.w3.org/ns/solid/terms#> .
@prefix pim: <http://www.w3.org/ns/pim/space#> .

<> a foaf:PersonalProfileDocument ; foaf:maker <${webId}> ; foaf:primaryTopic <${webId}> .
<${webId}> a foaf:Person ;
  pim:storage <${this.baseUrl}> ;
  solid:oidcIssuer <${this.baseUrl}> .
`;
    await this.fetch(doc, { method: 'PUT', headers: { 'content-type': 'text/turtle' }, body: card });
    // The profile must be publicly readable, like on every Solid server.
    const acl = `@prefix acl: <http://www.w3.org/ns/auth/acl#> .
@prefix foaf: <http://xmlns.com/foaf/0.1/> .
<#owner> a acl:Authorization ; acl:agent <${webId}> ; acl:accessTo <${doc}> ; acl:mode acl:Read, acl:Write, acl:Control .
<#public> a acl:Authorization ; acl:agentClass foaf:Agent ; acl:accessTo <${doc}> ; acl:mode acl:Read .
`;
    await this.fetch(doc + '.acl', { method: 'PUT', headers: { 'content-type': 'text/turtle' }, body: acl });
  }

  // ---- write-through ---------------------------------------------------------------------------

  private async persistAfter(method: string, url: string, responseHeaders: string[]) {
    const path = this.pathOf(url);
    if (method === 'DELETE') {
      await this.removeFile(path);
      if (this.index.has(path + '.acl')) await this.mirror(path + '.acl');
      this.emit({ kind: 'delete', path });
      return;
    }
    let written = path;
    if (method === 'POST') {
      const location = header(responseHeaders, 'location');
      if (!location) return;
      written = this.pathOf(new URL(location, url).href);
    }
    await this.mirror(written);
    this.emit({ kind: 'write', path: written });
  }

  /** Copy the resource at `path` from the server into the files. */
  async mirror(path: string) {
    for (let p = parentPath(path); p !== undefined && p !== ''; p = parentPath(p)) {
      if (!this.index.has(p)) {
        const loc = fileForResource(p);
        await this.store.mkdir(loc.dirs);
        this.index.set(p, loc);
      }
    }
    if (path === '' || path.endsWith('/')) {
      const loc = fileForResource(path);
      await this.store.mkdir(loc.dirs);
      this.index.set(path, loc);
      return;
    }
    const response = await this.server.handleRequest('GET', this.requestPath(new URL(this.baseUrl + path)), [], new Uint8Array(), this.config.ownerWebId);
    const status = response.status;
    const headers = [...response.headers];
    const body = new Uint8Array(response.body);
    response.free?.();
    if (status === 404 || status === 410) await this.removeFile(path);
    if (status !== 200) return;
    const contentType = baseType(header(headers, 'content-type'));
    const loc = fileForResource(path, contentType);
    const previous = this.index.get(path);
    if (previous?.file && previous.file !== loc.file) await this.store.remove(previous.dirs, previous.file);
    await this.store.write(loc.dirs, loc.file!, body);
    this.index.set(path, loc);
  }

  private async removeFile(path: string) {
    const loc = this.index.get(path) ?? fileForResource(path);
    if (path.endsWith('/')) {
      if (loc.dirs.length) await this.store.remove(loc.dirs.slice(0, -1), loc.dirs[loc.dirs.length - 1]);
      for (const key of [...this.index.keys()]) if (key.startsWith(path)) this.index.delete(key);
    } else if (loc.file) {
      await this.store.remove(loc.dirs, loc.file);
      this.index.delete(path);
    }
  }

  private emit(change: PodChange) {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch (error) {
        console.error(error);
      }
    }
  }

  /** Every resource path held in the files (containers end in `/`). */
  paths(): string[] {
    return [...this.index.keys()].sort();
  }

  close() {
    this.server.free?.();
  }
}

/** A pod root URL: `<origin>/<one segment>/`. */
export function normalizeBase(url: string): string {
  const u = new URL(url);
  u.hash = '';
  u.search = '';
  const href = u.href.endsWith('/') ? u.href : u.href + '/';
  const segments = new URL(href).pathname.split('/').filter(Boolean);
  if (segments.length !== 1) {
    throw new Error(`the pod root must be one folder below the origin, like https://zeroth.pod/me/ (got ${href})`);
  }
  return href;
}

async function readConfig(store: FileStore): Promise<Partial<PodConfig> | undefined> {
  const text = await readText(store, [INTERNAL_PREFIX], CONFIG_FILE);
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function exportSource(store: FileStore): Promise<string | undefined> {
  const text = await readText(store, [INTERNAL_PREFIX], 'export.json');
  try {
    return text ? (JSON.parse(text).source as string) : undefined;
  } catch {
    return undefined;
  }
}

function rebaseIri(iri: string, map: [string, string][]) {
  for (const [from, to] of map) if (iri.startsWith(from)) return to + iri.slice(from.length);
  return iri;
}

function safeControllers(text: string, aclUrl: string, base: string): string[] {
  try {
    return controllers(text, aclUrl, base);
  } catch {
    return [];
  }
}

export function header(flat: string[], name: string): string | undefined {
  for (let i = 0; i < flat.length; i += 2) if (flat[i].toLowerCase() === name) return flat[i + 1];
  return undefined;
}

function pairs(flat: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < flat.length; i += 2) out.push([flat[i], flat[i + 1]]);
  return out;
}
