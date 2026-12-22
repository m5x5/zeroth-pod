// Page side of the zeroth pod: starts the worker, offers `fetch`, and can install a global fetch
// shim so any Solid app on the page (SolidOS/mashlib, rdflib, Inrupt's client) reads and writes the
// pod by URL as if it were on the network.

import type { LoadProgress, LoadReport, PodChange, PodConfig } from './pod.ts';
import type { ImportSource, OpenRequest, WorkerApi, WorkerMessage } from './protocol.ts';

type Progress = LoadProgress | { phase: string; done: number; total: number; path?: string };

export class ZerothPodClient {
  config!: PodConfig;
  load!: LoadReport;
  storage!: string;
  private worker: Worker;
  private next = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private changeListeners = new Set<(c: PodChange) => void>();
  private progressListeners = new Set<(p: Progress) => void>();

  constructor(worker?: Worker) {
    this.worker = worker ?? new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'zeroth-pod' });
    this.worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const m = event.data;
      if ('event' in m) {
        if (m.event === 'change') for (const l of this.changeListeners) l(m.change);
        else for (const l of this.progressListeners) l(m.progress);
        return;
      }
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.value);
      else p.reject(new Error(m.error));
    };
    this.worker.onerror = (event) => {
      const error = new Error(event.message || 'the pod worker failed');
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
    };
  }

  private call<K extends keyof WorkerApi>(call: K, ...args: Parameters<WorkerApi[K]>): Promise<ReturnType<WorkerApi[K]>> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      const transfer = call === 'request' ? [(args[0] as { body: ArrayBuffer }).body] : [];
      this.worker.postMessage({ id, call, args }, transfer);
    });
  }

  static async start(request: OpenRequest, onProgress?: (p: Progress) => void): Promise<ZerothPodClient> {
    const client = new ZerothPodClient();
    if (onProgress) client.onProgress(onProgress);
    await client.open(request);
    return client;
  }

  async open(request: OpenRequest) {
    const result = await this.call('open', request);
    this.config = result.config;
    this.load = result.load;
    this.storage = result.storage;
    return result;
  }

  get baseUrl() {
    return this.config.baseUrl;
  }

  owns(url: string) {
    return !!this.config && (url.startsWith(this.config.baseUrl) || url + '/' === this.config.baseUrl);
  }

  onChange(listener: (c: PodChange) => void) {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onProgress(listener: (p: Progress) => void) {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  /** A fetch for the pod. Acts as the owner, or as `as` (`null` = anonymous). */
  fetch = async (input: RequestInfo | URL, init?: RequestInit & { as?: string | null }): Promise<Response> => {
    const request = new Request(input as RequestInfo, init);
    const headers: string[] = [];
    request.headers.forEach((value, name) => headers.push(name, value));
    const body = request.method === 'GET' || request.method === 'HEAD' ? new ArrayBuffer(0) : await request.arrayBuffer();
    const result = await this.call('request', { method: request.method, url: request.url, headers, body, as: init && 'as' in init ? init.as : undefined });
    const nullBody = result.status === 204 || result.status === 304 || request.method === 'HEAD' || result.status < 200;
    const pairs: [string, string][] = [];
    for (let i = 0; i < result.headers.length; i += 2) pairs.push([result.headers[i], result.headers[i + 1]]);
    const response = new Response(nullBody ? null : result.body, { status: result.status, headers: pairs });
    Object.defineProperty(response, 'url', { value: request.url });
    return response;
  };

  exportTo(target: FileSystemDirectoryHandle, options?: { prune?: boolean }) {
    return this.call('exportTo', target, options);
  }

  importFrom(source: ImportSource, options?: { conflicts?: 'skip' | 'overwrite'; into?: string }) {
    return this.call('importFrom', source, options);
  }

  exportZip() {
    return this.call('exportZip');
  }

  paths() {
    return this.call('paths');
  }

  memory() {
    return this.call('memory');
  }

  async close() {
    await this.call('close').catch(() => {});
    this.worker.terminate();
  }
}

let original: typeof fetch | undefined;
const routes: ZerothPodClient[] = [];

/**
 * Route `globalThis.fetch` calls for URLs inside the pod to the pod; everything else goes to the
 * network unchanged. Returns a function that removes the route.
 */
export function installFetchShim(pod: ZerothPodClient): () => void {
  if (!original) {
    original = globalThis.fetch.bind(globalThis);
    const shim = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? new URL(input, location.href).href : input instanceof URL ? input.href : input.url;
      const route = routes.find((r) => r.owns(url));
      return route ? route.fetch(input, init) : original!(input, init);
    };
    globalThis.fetch = shim as typeof fetch;
  }
  routes.push(pod);
  return () => {
    const i = routes.indexOf(pod);
    if (i >= 0) routes.splice(i, 1);
  };
}

/** The network fetch, bypassing the shim. */
export function networkFetch(): typeof fetch {
  return original ?? globalThis.fetch.bind(globalThis);
}
