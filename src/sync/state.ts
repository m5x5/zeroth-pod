// Sync state kept as files: `<dir>/state.json` and the last synced version of each RDF document
// under `<dir>/base/<md5 of path>.nq`.

import { readText, writeText, type FileStore } from '../storage/types.ts';
import type { SyncState, SyncStateStore } from './engine.ts';
import { md5 } from './md5.ts';

export class FileSyncStateStore implements SyncStateStore {
  readonly store: FileStore;
  readonly dir: string[];
  constructor(store: FileStore, dir: string[]) {
    this.store = store;
    this.dir = dir;
  }

  async load(): Promise<SyncState | undefined> {
    const text = await readText(this.store, this.dir, 'state.json');
    return text ? (JSON.parse(text) as SyncState) : undefined;
  }
  async save(state: SyncState) {
    await writeText(this.store, this.dir, 'state.json', JSON.stringify(state, null, 1) + '\n');
  }
  async loadBase(path: string) {
    return readText(this.store, [...this.dir, 'base'], md5(path) + '.nq');
  }
  async saveBase(path: string, nquads: string) {
    await writeText(this.store, [...this.dir, 'base'], md5(path) + '.nq', nquads);
  }
  async removeBase(path: string) {
    await this.store.remove([...this.dir, 'base'], md5(path) + '.nq');
  }
  /** Forget everything (the next sync treats both sides as new). */
  async reset() {
    const parent = this.dir.slice(0, -1);
    await this.store.remove(parent, this.dir[this.dir.length - 1]);
  }
}

export class MemorySyncStateStore implements SyncStateStore {
  state?: SyncState;
  bases = new Map<string, string>();
  async load() {
    return this.state && structuredClone(this.state);
  }
  async save(state: SyncState) {
    this.state = structuredClone(state);
  }
  async loadBase(path: string) {
    return this.bases.get(path);
  }
  async saveBase(path: string, nquads: string) {
    this.bases.set(path, nquads);
  }
  async removeBase(path: string) {
    this.bases.delete(path);
  }
}
