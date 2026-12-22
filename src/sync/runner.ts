// Keeps configured folder pairs in sync: on demand, on an interval and after local changes.
// Solid notifications are not used: subscribing to a folder reports added and removed files only,
// not edits to them, so polling would be needed anyway.

import type { Fetch } from '../crawl.ts';
import { syncFolders, type SyncReport, type SyncStateStore } from './engine.ts';

export interface SyncPair {
  id: string;
  /** Folder in the local (zeroth) pod, ending in `/`. */
  local: string;
  /** Folder in another pod, ending in `/`. */
  remote: string;
  /** Minutes between automatic syncs; 0 = only on demand and after local changes. */
  intervalMinutes: number;
  acls?: boolean;
  deleteConflicts?: 'keep' | 'delete';
  enabled: boolean;
}

export type PairStatus =
  | { state: 'idle'; last?: SyncReport; lastAt?: string }
  | { state: 'syncing'; done: number; total: number }
  | { state: 'error'; error: string; lastAt: string };

export interface RunnerOptions {
  localFetch: Fetch;
  /** Fetch for the other pod (authenticated); `undefined` while logged out. */
  remoteFetch: () => Fetch | undefined;
  stateFor: (pair: SyncPair) => SyncStateStore;
  onStatus?: (id: string, status: PairStatus) => void;
}

export class SyncRunner {
  private pairs = new Map<string, SyncPair>();
  private timers = new Map<string, ReturnType<typeof setInterval>>();
  private running = new Map<string, Promise<SyncReport | undefined>>();
  private again = new Set<string>();
  private debounce = new Map<string, ReturnType<typeof setTimeout>>();
  readonly status = new Map<string, PairStatus>();
  private options: RunnerOptions;

  constructor(options: RunnerOptions) {
    this.options = options;
  }

  set(pairs: SyncPair[]) {
    for (const id of [...this.pairs.keys()]) if (!pairs.some((p) => p.id === id)) this.remove(id);
    for (const pair of pairs) {
      this.pairs.set(pair.id, pair);
      this.schedule(pair);
    }
  }

  remove(id: string) {
    this.pairs.delete(id);
    clearInterval(this.timers.get(id));
    this.timers.delete(id);
    clearTimeout(this.debounce.get(id));
    this.debounce.delete(id);
  }

  private schedule(pair: SyncPair) {
    clearInterval(this.timers.get(pair.id));
    this.timers.delete(pair.id);
    if (pair.enabled && pair.intervalMinutes > 0) {
      this.timers.set(pair.id, setInterval(() => void this.sync(pair.id), pair.intervalMinutes * 60_000));
    }
  }

  /** A local resource changed: sync the pairs that contain it, debounced. */
  localChanged(url: string) {
    for (const pair of this.pairs.values()) {
      if (!pair.enabled || !url.startsWith(pair.local)) continue;
      clearTimeout(this.debounce.get(pair.id));
      this.debounce.set(pair.id, setTimeout(() => void this.sync(pair.id), 1500));
    }
  }

  /** Run one sync now (or once more after the running one). */
  async sync(id: string): Promise<SyncReport | undefined> {
    const running = this.running.get(id);
    if (running) {
      this.again.add(id);
      return running;
    }
    const pair = this.pairs.get(id);
    if (!pair) return undefined;
    const remoteFetch = this.options.remoteFetch();
    if (!remoteFetch) {
      this.update(id, { state: 'error', error: 'Log in to the other pod to sync.', lastAt: new Date().toISOString() });
      return undefined;
    }
    const job = (async () => {
      this.update(id, { state: 'syncing', done: 0, total: 0 });
      try {
        const report = await syncFolders({
          a: { fetch: this.options.localFetch, root: pair.local },
          b: { fetch: remoteFetch, root: pair.remote },
          state: this.options.stateFor(pair),
          acls: pair.acls,
          deleteConflicts: pair.deleteConflicts,
          onProgress: (e) => this.update(id, { state: 'syncing', done: e.done, total: e.total }),
        });
        this.update(id, { state: 'idle', last: report, lastAt: new Date().toISOString() });
        return report;
      } catch (error) {
        this.update(id, { state: 'error', error: (error as Error).message, lastAt: new Date().toISOString() });
        return undefined;
      }
    })();
    this.running.set(id, job);
    try {
      return await job;
    } finally {
      this.running.delete(id);
      if (this.again.delete(id)) void this.sync(id);
    }
  }

  private update(id: string, status: PairStatus) {
    this.status.set(id, status);
    this.options.onStatus?.(id, status);
  }

  stop() {
    for (const id of [...this.pairs.keys()]) this.remove(id);
  }
}
