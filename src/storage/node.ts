// FileStore over a folder on disk, for Node (the CLI and tests).

import { mkdir, readdir, readFile, rm, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { DirEntry, FileStore } from './types.ts';

export class NodeFileStore implements FileStore {
  readonly root: string;
  readonly label: string;
  constructor(root: string, label = root) {
    this.root = root;
    this.label = label;
  }

  private p(dirs: string[], name?: string) {
    for (const part of name === undefined ? dirs : [...dirs, name]) {
      if (part === '' || part === '.' || part === '..' || part.includes('/')) {
        throw new Error(`unsafe path segment: ${JSON.stringify(part)}`);
      }
    }
    return join(this.root, ...dirs, ...(name === undefined ? [] : [name]));
  }

  async list(dirs: string[]): Promise<DirEntry[]> {
    try {
      const entries = await readdir(this.p(dirs), { withFileTypes: true });
      return entries
        .filter((e) => e.isFile() || e.isDirectory())
        .map((e) => ({ name: e.name, kind: e.isDirectory() ? 'directory' : 'file' }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  async read(dirs: string[], name: string) {
    try {
      return new Uint8Array(await readFile(this.p(dirs, name)));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR') return undefined;
      throw error;
    }
  }

  async write(dirs: string[], name: string, bytes: Uint8Array) {
    await mkdir(this.p(dirs), { recursive: true });
    // Write to a temporary sibling and rename, so a crash never leaves a half-written file.
    const target = this.p(dirs, name);
    const tmp = `${target}.zeroth-tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    await writeFile(tmp, bytes);
    await rename(tmp, target);
  }

  async mkdir(dirs: string[]) {
    await mkdir(this.p(dirs), { recursive: true });
  }

  async remove(dirs: string[], name: string) {
    await rm(this.p(dirs, name), { recursive: true, force: true });
  }
}
