// FileStore over a FileSystemDirectoryHandle: the Origin Private File System
// (`navigator.storage.getDirectory()`) or a folder picked with `showDirectoryPicker()`.

import type { DirEntry, FileStore } from './types.ts';

type DirHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterable<[string, FileSystemHandle]>;
};

export class HandleStore implements FileStore {
  readonly root: FileSystemDirectoryHandle;
  readonly label: string;
  constructor(root: FileSystemDirectoryHandle, label: string = root.name || 'folder') {
    this.root = root;
    this.label = label;
  }

  private async dir(dirs: string[], create: boolean): Promise<DirHandle | undefined> {
    let handle = this.root as DirHandle;
    for (const name of dirs) {
      try {
        handle = (await handle.getDirectoryHandle(name, { create })) as DirHandle;
      } catch (error) {
        if (!create && isNotFound(error)) return undefined;
        throw error;
      }
    }
    return handle;
  }

  async list(dirs: string[]): Promise<DirEntry[]> {
    const handle = await this.dir(dirs, false);
    if (!handle) return [];
    const out: DirEntry[] = [];
    for await (const [name, entry] of handle.entries()) {
      out.push({ name, kind: entry.kind === 'directory' ? 'directory' : 'file' });
    }
    return out;
  }

  async read(dirs: string[], name: string): Promise<Uint8Array | undefined> {
    const handle = await this.dir(dirs, false);
    if (!handle) return undefined;
    try {
      const file = await (await handle.getFileHandle(name)).getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  async write(dirs: string[], name: string, bytes: Uint8Array): Promise<void> {
    const handle = (await this.dir(dirs, true))!;
    const file = await handle.getFileHandle(name, { create: true });
    if (!('createWritable' in file)) {
      // Safari before 26 only writes through access handles, which exist in workers.
      const access = await (file as unknown as { createSyncAccessHandle(): Promise<{ truncate(n: number): void; write(b: Uint8Array): number; flush(): void; close(): void }> }).createSyncAccessHandle();
      try {
        access.truncate(0);
        access.write(bytes);
        access.flush();
      } finally {
        access.close();
      }
      return;
    }
    const writable = await (file as FileSystemFileHandle & {
      createWritable(): Promise<FileSystemWritableFileStream>;
    }).createWritable();
    try {
      await writable.write(bytes as unknown as BufferSource);
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => {});
      throw error;
    }
  }

  async mkdir(dirs: string[]): Promise<void> {
    await this.dir(dirs, true);
  }

  async remove(dirs: string[], name: string): Promise<void> {
    const handle = await this.dir(dirs, false);
    if (!handle) return;
    try {
      await handle.removeEntry(name, { recursive: true });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
}

function isNotFound(error: unknown): boolean {
  const name = (error as { name?: string })?.name;
  return name === 'NotFoundError' || name === 'TypeMismatchError';
}

/** Private windows and some embedded browsers have no persistent storage. */
export const NO_STORAGE = 'This browser window cannot store files, for example because it is private.';

/** The origin-private file system, in a subfolder per pod. */
export async function opfsStore(folder = 'zeroth-pod'): Promise<HandleStore> {
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch {
    throw new Error(NO_STORAGE);
  }
  const dir = await root.getDirectoryHandle(folder, { create: true });
  // Ask the browser not to evict this origin's storage under pressure; best effort.
  await navigator.storage.persist?.().catch(() => false);
  return new HandleStore(dir, 'Browser storage (OPFS)');
}

export function supportsOpfs(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory;
}

export function supportsFolderPicker(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

/** Ask for read-write access to a handle (kept in IndexedDB across visits). */
export async function ensurePermission(handle: FileSystemDirectoryHandle, request = true) {
  const h = handle as FileSystemDirectoryHandle & {
    queryPermission?(d: { mode: string }): Promise<PermissionState>;
    requestPermission?(d: { mode: string }): Promise<PermissionState>;
  };
  if (!h.queryPermission) return true;
  if ((await h.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
  if (!request || !h.requestPermission) return false;
  return (await h.requestPermission({ mode: 'readwrite' })) === 'granted';
}
