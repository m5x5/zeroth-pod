import { RefreshCw } from 'lucide-preact';
import { useEffect, useState } from 'preact/hooks';
import type { SyncAction } from '../src/sync/engine.ts';
import type { SyncPair } from '../src/sync/runner.ts';
import { app, useApp } from './app-state.ts';
import { Login, ownStorage } from './login.tsx';
import { ItemList } from './move.tsx';
import { Button, Field, Notice, Progress, plural } from './ui.tsx';

const ACTIONS: Partial<Record<SyncAction, string>> = {
  'copied-a-to-b': 'sent to the other pod',
  'copied-b-to-a': 'received',
  merged: 'changed in both, merged',
  'conflict-copy': 'changed in both, kept both versions',
  'deleted-on-a': 'deleted here',
  'deleted-on-b': 'deleted in the other pod',
  restored: 'deleted on one side but changed on the other, kept',
  'created-container': 'folder created',
  failed: 'failed',
};

export function Sync() {
  const { pod, loggedInAs, settings, pairStatus, revision } = useApp();
  const [folders, setFolders] = useState<string[]>([]);
  const [local, setLocal] = useState('');
  const [remote, setRemote] = useState('');
  const [storage, setStorage] = useState<string>();
  const [interval, setMinutes] = useState(5);
  const [error, setError] = useState<string>();

  useEffect(() => void pod.paths().then((p) => setFolders(p.filter((x) => x.endsWith('/')))), [pod, revision]);
  useEffect(() => {
    if (loggedInAs) void ownStorage(loggedInAs).then(setStorage).catch(() => {});
  }, [loggedInAs]);

  const add = (event: Event) => {
    event.preventDefault();
    setError(undefined);
    const localUrl = pod.baseUrl + local;
    const remoteUrl = new URL(remote || (storage ?? '') + local).href.replace(/\/?$/, '/');
    if (settings.pairs.some((p) => p.local === localUrl && p.remote === remoteUrl)) return setError('These folders are already kept in sync.');
    const pair: SyncPair = { id: crypto.randomUUID(), local: localUrl, remote: remoteUrl, intervalMinutes: interval, enabled: true };
    app.setPairs([...settings.pairs, pair]);
    setLocal('');
    setRemote('');
    void app.runner.sync(pair.id);
  };

  return (
    <div class="page">
      <h1>Sync folders</h1>
      <p class="lead">Keep a folder the same in two pods. You can edit both sides, also offline: changes to the same document are merged.</p>
      <Login />
      {settings.pairs.map((pair) => {
        const status = pairStatus[pair.id];
        const changes = status?.state === 'idle' ? status.last!.items.filter((i) => ACTIONS[i.action]) : [];
        return (
          <section class="pair" key={pair.id} aria-label={`Sync ${pair.local}`}>
            <header>
              <div>
                <h2>{decodeURIComponent(pair.local.slice(pod.baseUrl.length)) || 'Whole pod'}</h2>
                <p class="meta">{pair.remote}</p>
              </div>
              <div class="actions">
                <Button disabled={!loggedInAs || status?.state === 'syncing'} onClick={() => void app.runner.sync(pair.id)}><RefreshCw size={16} /> Sync now</Button>
                <Button variant="ghost" onClick={() => app.setPairs(settings.pairs.filter((p) => p.id !== pair.id))}>Stop syncing</Button>
              </div>
            </header>
            {status?.state === 'syncing' && <Progress done={status.done} total={status.total} text="Syncing" />}
            {status?.state === 'error' && <Notice kind="error">{status.error}</Notice>}
            {status?.state === 'idle' && (
              <p class="meta" role="status">
                {changes.length ? plural(changes.length, 'change') : 'Up to date'}, {new Date(status.lastAt!).toLocaleTimeString()}
              </p>
            )}
            {changes.length > 0 && <ItemList title="Last sync" items={changes.map((i) => [decodeURIComponent(i.path), [ACTIONS[i.action], i.action === 'failed' ? i.detail : undefined].filter(Boolean).join(': ')])} />}
          </section>
        );
      })}
      {loggedInAs && (
        <form class="new-pair" onSubmit={add}>
          <h2>Add a folder</h2>
          <Field label="Folder in this pod">
            <select required value={local} onChange={(e) => setLocal(e.currentTarget.value)}>
              <option value="" disabled>Choose a folder</option>
              {folders.filter((f) => f).map((f) => <option key={f} value={f}>{decodeURIComponent(f)}</option>)}
            </select>
          </Field>
          <Field label="Folder in the other pod" hint="Created if it does not exist.">
            <input type="url" value={remote} required={!storage} placeholder={storage ? storage + local : 'https://you.solidcommunity.net/notes/'} onInput={(e) => setRemote(e.currentTarget.value)} />
          </Field>
          <Field label="Check for changes">
            <select value={interval} onChange={(e) => setMinutes(Number(e.currentTarget.value))}>
              <option value={1}>Every minute</option>
              <option value={5}>Every 5 minutes</option>
              <option value={30}>Every 30 minutes</option>
              <option value={0}>Only when I change something here</option>
            </select>
          </Field>
          {error && <Notice kind="error">{error}</Notice>}
          <div class="actions"><Button type="submit" variant="primary">Start syncing</Button></div>
        </form>
      )}
    </div>
  );
}
