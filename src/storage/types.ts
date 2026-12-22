// A minimal file tree the pod persists into: OPFS, a folder the user picked, Node's fs, or memory.

export interface DirEntry {
  name: string;
  kind: 'file' | 'directory';
}

export interface FileStore {
  /** A short human label, e.g. "Browser storage (OPFS)" or a folder name. */
  readonly label: string;
  /** Entries of the directory at `dirs`; empty when it does not exist. */
  list(dirs: string[]): Promise<DirEntry[]>;
  /** File bytes, or `undefined` when the file does not exist. */
  read(dirs: string[], name: string): Promise<Uint8Array | undefined>;
  /** Create or replace a file, creating parent directories. */
  write(dirs: string[], name: string, bytes: Uint8Array): Promise<void>;
  /** Create a directory and its parents. */
  mkdir(dirs: string[]): Promise<void>;
  /** Remove a file or directory (recursively). Missing entries are ignored. */
  remove(dirs: string[], name: string): Promise<void>;
}

export interface WalkedFile {
  dirs: string[];
  name: string;
}

/** Every file below `dirs`, depth first; directories are reported through `onDir`. */
export async function* walk(
  store: FileStore,
  dirs: string[] = [],
  skip: (name: string) => boolean = () => false,
  onDir?: (dirs: string[]) => void,
): AsyncGenerator<WalkedFile> {
  onDir?.(dirs);
  const entries = await store.list(dirs);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (skip(entry.name)) continue;
    if (entry.kind === 'directory') yield* walk(store, [...dirs, entry.name], skip, onDir);
    else yield { dirs, name: entry.name };
  }
}

export async function readText(store: FileStore, dirs: string[], name: string) {
  const bytes = await store.read(dirs, name);
  return bytes && new TextDecoder().decode(bytes);
}

export async function writeText(store: FileStore, dirs: string[], name: string, text: string) {
  await store.write(dirs, name, new TextEncoder().encode(text));
}
