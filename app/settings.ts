// What the app remembers between visits: where the pod lives (OPFS or a folder handle, kept in
// IndexedDB because handles can't go into localStorage), the sync pairs and the last pod used.

import type { SyncPair } from '../src/sync/runner.ts';

const DB = 'zeroth-pod';
const STORE = 'handles';

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function idb<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const request = run(d.transaction(STORE, mode).objectStore(STORE));
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error);
  });
}

export const savedFolder = () => idb<FileSystemDirectoryHandle | undefined>('readonly', (s) => s.get('folder'));
export const saveFolder = (handle: FileSystemDirectoryHandle | undefined) =>
  idb('readwrite', (s) => (handle ? s.put(handle, 'folder') : s.delete('folder')));

export type StorageKind = 'opfs' | 'folder';

export interface Settings {
  storage: StorageKind;
  pairs: SyncPair[];
  lastPod?: string;
  lastIssuer?: string;
}

const KEY = 'zeroth-pod:settings';

export function loadSettings(): Settings {
  try {
    return { storage: 'opfs', pairs: [], ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    return { storage: 'opfs', pairs: [] };
  }
}

export function saveSettings(settings: Settings) {
  localStorage.setItem(KEY, JSON.stringify(settings));
}
