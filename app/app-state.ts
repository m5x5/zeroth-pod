// Starts the pod and wires the parts that outlive a single view: storage, sync, login.

import { useLayoutEffect, useState } from 'preact/hooks';
import { ZerothPodClient, installFetchShim } from '../src/pod/client.ts';
import type { StorageChoice } from '../src/pod/protocol.ts';
import { NO_STORAGE, ensurePermission, opfsStore } from '../src/storage/handle.ts';
import { MemoryFileStore } from '../src/storage/memory.ts';
import type { FileStore } from '../src/storage/types.ts';
import { SyncRunner, type PairStatus, type SyncPair } from '../src/sync/runner.ts';
import { FileSyncStateStore } from '../src/sync/state.ts';
import { restoreSession, session } from './auth.ts';
import { loadSettings, saveFolder, saveSettings, savedFolder, type Settings } from './settings.ts';

export type Phase =
  | { name: 'starting'; text: string }
  | { name: 'reconnect'; folder: FileSystemDirectoryHandle }
  | { name: 'failed'; error: string; temporary?: boolean }
  | { name: 'ready' };

type Listener = () => void;

class AppState {
  phase: Phase = { name: 'starting', text: 'Opening your pod' };
  pod!: ZerothPodClient;
  runner!: SyncRunner;
  settings: Settings = loadSettings();
  pairStatus: Record<string, PairStatus> = {};
  loggedInAs: string | undefined;
  /** Bumped whenever something in the pod changed, so lists reload. */
  revision = 0;
  private listeners = new Set<Listener>();
  private uninstall?: () => void;

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  notify() {
    for (const l of this.listeners) l();
  }
  update(change: Partial<Settings>) {
    this.settings = { ...this.settings, ...change };
    saveSettings(this.settings);
    this.notify();
  }

  async start() {
    try {
      if (this.settings.storage === 'folder') {
        const folder = await savedFolder();
        if (folder) {
          if (!(await ensurePermission(folder, false))) {
            this.phase = { name: 'reconnect', folder };
            this.notify();
            return;
          }
          await this.open({ kind: 'folder', handle: folder });
          return;
        }
      }
      await this.open({ kind: 'opfs' });
    } catch (error) {
      this.fail(error);
    }
  }

  fail(error: unknown) {
    this.phase = { name: 'failed', error: (error as Error).message, temporary: (error as Error).message === NO_STORAGE };
    this.notify();
  }

  async open(storage: StorageChoice) {
    this.phase = { name: 'starting', text: 'Opening your pod' };
    this.notify();
    this.runner?.stop();
    this.uninstall?.();
    await this.pod?.close();
    this.pod = new ZerothPodClient();
    this.pod.onProgress((p) => {
      if (this.phase.name === 'starting' && p.total) {
        this.phase = { name: 'starting', text: `Reading files, ${p.done} of ${p.total}` };
        this.notify();
      }
    });
    await this.pod.open({ storage, baseUrl: `${location.origin}/pod/` });
    this.uninstall = installFetchShim(this.pod);
    if (storage.kind === 'folder') await saveFolder(storage.handle);
    if (storage.kind !== 'memory') this.update({ storage: storage.kind });

    // Sync state describes one particular copy of the pod, so it is kept per pod id.
    const stateRoot = await sideStore('zeroth-sync');
    this.runner = new SyncRunner({
      localFetch: this.pod.fetch,
      remoteFetch: () => (session.info.isLoggedIn ? (session.fetch as typeof fetch) : undefined),
      stateFor: (pair) => new FileSyncStateStore(stateRoot, [this.pod.config.id, pair.id]),
      onStatus: (id, status) => {
        this.pairStatus = { ...this.pairStatus, [id]: status };
        this.notify();
      },
    });
    this.runner.set(this.settings.pairs);
    this.pod.onChange((change) => {
      this.revision++;
      this.runner.localChanged(this.pod.baseUrl + change.path);
      this.notify();
    });
    this.phase = { name: 'ready' };
    this.notify();
    void this.connect();
  }

  /** Pick up a login redirect or an earlier session, then sync the configured folders. */
  async connect() {
    const info = await restoreSession();
    this.loggedInAs = info?.isLoggedIn ? info.webId : undefined;
    this.notify();
    if (!this.loggedInAs) return;
    for (const pair of this.settings.pairs) if (pair.enabled) void this.runner.sync(pair.id);
  }

  setPairs(pairs: SyncPair[]) {
    this.update({ pairs });
    this.runner.set(pairs);
  }
}

const temporary = new Map<string, FileStore>();
/** Storage for the app's own records (sync state, move journals); in memory in a private window. */
export async function sideStore(name: string): Promise<FileStore> {
  try {
    return await opfsStore(name);
  } catch {
    if (!temporary.has(name)) temporary.set(name, new MemoryFileStore());
    return temporary.get(name)!;
  }
}

export const app = new AppState();

export function useApp(): AppState {
  const [, tick] = useState(0);
  useLayoutEffect(() => {
    const update = () => tick((n) => n + 1);
    const unsubscribe = app.subscribe(update);
    update(); // the state may have changed between the first render and this subscription
    return unsubscribe;
  }, []);
  return app;
}
