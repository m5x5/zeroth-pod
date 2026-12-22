// Web Worker entry: hosts one ZerothPod and answers calls from ZerothPodClient.

import { exportPod } from '../export.ts';
import { migrate } from '../migrate.ts';
import { HandleStore, opfsStore } from '../storage/handle.ts';
import { MemoryFileStore } from '../storage/memory.ts';
import type { DirEntry, FileStore } from '../storage/types.ts';
import { zipStore } from '../zip.ts';
import { ZerothPod } from './pod.ts';
import type { OpenRequest, WireRequest, WorkerApi, WorkerCall, WorkerMessage } from './protocol.ts';
import { loadWasm } from './wasm.ts';

let pod: ZerothPod | undefined;
const post = (message: WorkerMessage, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(message, transfer);
const progress = (p: { phase: string; done: number; total: number; path?: string }) => post({ event: 'progress', progress: p });

function need(): ZerothPod {
  if (!pod) throw new Error('the pod is not open');
  return pod;
}

/** Reads from a folder, never writes to it (used to import without touching the source). */
class ReadOnly implements FileStore {
  readonly inner: FileStore;
  readonly label: string;
  constructor(inner: FileStore) {
    this.inner = inner;
    this.label = inner.label;
  }
  list(dirs: string[]): Promise<DirEntry[]> {
    return this.inner.list(dirs);
  }
  read(dirs: string[], name: string) {
    return this.inner.read(dirs, name);
  }
  async write() {}
  async mkdir() {}
  async remove() {}
}

let release: (() => void) | undefined;

/**
 * One worker per storage: two in-memory copies over the same files would overwrite each other.
 * Resolves once the lock is held; rejects when another tab has it.
 */
async function lock(name: string) {
  release?.();
  release = undefined;
  if (!navigator.locks) return;
  await new Promise<void>((resolve, reject) => {
    void navigator.locks.request(`zeroth-pod:${name}`, { ifAvailable: true }, (held) => {
      if (!held) {
        reject(new Error('This pod is already open in another tab.'));
        return;
      }
      resolve();
      return new Promise<void>((done) => (release = done));
    });
  });
}

const api: { [K in keyof WorkerApi]: (...args: Parameters<WorkerApi[K]>) => Promise<ReturnType<WorkerApi[K]>> } = {
  async open(request: OpenRequest) {
    pod?.close();
    pod = undefined;
    if (request.storage.kind === 'opfs') await lock(`opfs/${request.storage.folder ?? ''}`);
    else if (request.storage.kind === 'folder') await lock(`folder/${request.storage.handle.name}`);
    const wasm = await loadWasm();
    let store: FileStore;
    if (request.storage.kind === 'opfs') store = await opfsStore(request.storage.folder);
    else if (request.storage.kind === 'folder') store = new HandleStore(request.storage.handle);
    else store = new MemoryFileStore();
    pod = await ZerothPod.open({ wasm, store, baseUrl: request.baseUrl, ownerWebId: request.ownerWebId, onProgress: progress });
    pod.onChange((change) => post({ event: 'change', change }));
    return { config: pod.config, load: pod.lastLoad!, storage: store.label };
  },

  async request(r: WireRequest) {
    const result = await need().handle(r.method, r.url, r.headers, new Uint8Array(r.body), r.as === undefined ? need().config.ownerWebId : r.as);
    const body = result.body.buffer.slice(result.body.byteOffset, result.body.byteOffset + result.body.byteLength) as ArrayBuffer;
    return { status: result.status, headers: result.headers, body };
  },

  async exportTo(target, options) {
    const current = need();
    return exportPod({ fetch: current.fetch, source: current.baseUrl, target: new HandleStore(target), prune: options?.prune, onProgress: (e) => progress({ phase: 'export', done: e.done, total: 0, path: e.url }) });
  },

  async importFrom(source, options) {
    const current = need();
    const wasm = await loadWasm();
    // Load the folder into a throwaway pod (rebasing its IRIs), then copy into this pod.
    let folder: FileStore;
    if ('files' in source) {
      folder = new MemoryFileStore('import');
      for (const { path, file } of source.files) {
        const dirs = path.split('/').filter(Boolean);
        await folder.write(dirs.slice(0, -1), dirs[dirs.length - 1], new Uint8Array(await file.arrayBuffer()));
      }
    } else folder = new HandleStore(source);
    const temp = await ZerothPod.open({ wasm, store: new ReadOnly(folder), baseUrl: 'https://import.zeroth/src/', seedProfile: false });
    try {
      const into = current.baseUrl + (options?.into ?? '');
      return await migrate({
        from: { fetch: temp.fetch, root: temp.baseUrl },
        to: { fetch: current.fetch, root: into },
        webIds: { [temp.config.ownerWebId]: current.config.ownerWebId },
        targetOwner: current.config.ownerWebId,
        conflicts: options?.conflicts ?? 'skip',
        onProgress: (e) => progress({ phase: 'import', done: e.done, total: e.total, path: e.path }),
      });
    } finally {
      temp.close();
    }
  },

  async exportZip() {
    const target = new MemoryFileStore();
    const report = await exportPod({ fetch: need().fetch, source: need().baseUrl, target });
    if (report.failed.length) throw new Error(`could not read ${report.failed.map((f) => f.url).join(', ')}`);
    return zipStore(target);
  },

  async paths() {
    return need().paths();
  },

  async memory() {
    const wasm = await loadWasm();
    return { live: wasm.lwsMemoryLiveBytes?.(), ceiling: wasm.lwsMemoryCeilingBytes?.() };
  },

  async close() {
    pod?.close();
    pod = undefined;
    release?.();
    release = undefined;
  },
};

self.onmessage = async (event: MessageEvent<WorkerCall>) => {
  const { id, call, args } = event.data;
  try {
    const value = await (api[call] as (...a: unknown[]) => Promise<unknown>)(...args);
    const transfer = call === 'request' ? [(value as { body: ArrayBuffer }).body] : [];
    post({ id, ok: true, value }, transfer);
  } catch (error) {
    post({ id, ok: false, error: (error as Error)?.message ?? String(error) });
  }
};
