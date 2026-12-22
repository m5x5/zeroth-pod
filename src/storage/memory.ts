import type { DirEntry, FileStore } from './types.ts';

interface Dir {
  dirs: Map<string, Dir>;
  files: Map<string, Uint8Array>;
}

const empty = (): Dir => ({ dirs: new Map(), files: new Map() });

/** A FileStore held in memory; for tests and for a pod that should not persist. */
export class MemoryFileStore implements FileStore {
  private root = empty();
  readonly label: string;
  constructor(label = 'Memory') {
    this.label = label;
  }

  private dir(dirs: string[], create: boolean): Dir | undefined {
    let dir = this.root;
    for (const name of dirs) {
      let next = dir.dirs.get(name);
      if (!next) {
        if (!create) return undefined;
        if (dir.files.has(name)) throw new Error(`${name} is a file`);
        next = empty();
        dir.dirs.set(name, next);
      }
      dir = next;
    }
    return dir;
  }

  async list(dirs: string[]): Promise<DirEntry[]> {
    const dir = this.dir(dirs, false);
    if (!dir) return [];
    return [
      ...[...dir.dirs.keys()].map((name) => ({ name, kind: 'directory' as const })),
      ...[...dir.files.keys()].map((name) => ({ name, kind: 'file' as const })),
    ];
  }

  async read(dirs: string[], name: string) {
    const bytes = this.dir(dirs, false)?.files.get(name);
    return bytes && bytes.slice();
  }

  async write(dirs: string[], name: string, bytes: Uint8Array) {
    const dir = this.dir(dirs, true)!;
    if (dir.dirs.has(name)) throw new Error(`${name} is a directory`);
    dir.files.set(name, bytes.slice());
  }

  async mkdir(dirs: string[]) {
    this.dir(dirs, true);
  }

  async remove(dirs: string[], name: string) {
    const dir = this.dir(dirs, false);
    dir?.files.delete(name);
    dir?.dirs.delete(name);
  }
}
