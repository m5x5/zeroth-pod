import { useEffect, useRef, useState } from 'preact/hooks';
import { migrate, type MigrationEvent, type MigrationReport } from '../src/migrate.ts';
import { readText, writeText } from '../src/storage/types.ts';
import { md5 } from '../src/sync/md5.ts';
import { app, sideStore, useApp } from './app-state.ts';
import { session } from './auth.ts';
import { Login, ownStorage } from './login.tsx';
import { Button, Check, Field, Notice, Progress, plural } from './ui.tsx';

type Direction = 'out' | 'in';

export function Move() {
  const { pod, loggedInAs, settings } = useApp();
  const [direction, setDirection] = useState<Direction>('out');
  const [address, setAddress] = useState(settings.lastPod ?? '');
  const [overwrite, setOverwrite] = useState(false);
  const [remove, setRemove] = useState(false);
  const [plan, setPlan] = useState<number>();
  const [event, setEvent] = useState<MigrationEvent>();
  const [report, setReport] = useState<MigrationReport>();
  const [error, setError] = useState<string>();
  const abort = useRef<AbortController>(undefined);
  const busy = !!event;

  useEffect(() => {
    if (loggedInAs && !address) void ownStorage(loggedInAs).then((s) => s && setAddress(s)).catch(() => {});
  }, [loggedInAs]);
  // A plan is only valid for the settings it was made with.
  useEffect(() => setPlan(undefined), [address, direction]);
  useEffect(() => () => abort.current?.abort(), []);

  const run = async (dryRun: boolean) => {
    setError(undefined);
    setReport(undefined);
    abort.current = new AbortController();
    setEvent({ phase: 'plan', done: 0, total: 0 });
    try {
      const other = new URL(address).href.replace(/\/?$/, '/');
      app.update({ lastPod: other });
      const remote = { fetch: session.fetch as typeof fetch, root: other };
      const local = { fetch: pod.fetch, root: pod.baseUrl };
      const [from, to] = direction === 'out' ? [local, remote] : [remote, local];
      const [oldId, newId] = direction === 'out' ? [pod.config.ownerWebId, loggedInAs!] : [loggedInAs!, pod.config.ownerWebId];
      const journals = await sideStore('zeroth-moves');
      const file = md5(`${from.root} ${to.root}`) + '.json';
      const result = await migrate({
        from,
        to,
        webIds: { [oldId]: newId },
        targetOwner: newId,
        conflicts: overwrite ? 'overwrite' : 'skip',
        deleteSource: direction === 'out' && remove,
        dryRun,
        signal: abort.current.signal,
        onProgress: setEvent,
        journal: {
          load: async () => JSON.parse((await readText(journals, [], file)) ?? '{}'),
          save: (done) => writeText(journals, [], file, JSON.stringify(done)),
        },
      });
      if (dryRun && !result.failed) setPlan(result.items.filter((i) => !i.path.endsWith('/') && i.path !== '' && !i.path.endsWith('.acl')).length);
      else setReport(result);
    } catch (e) {
      setError((e as Error).name === 'AbortError' ? 'Stopped. Start again to continue where it left off.' : (e as Error).message);
    } finally {
      setEvent(undefined);
    }
  };

  const failed = report?.items.filter((i) => i.status === 'failed') ?? [];
  const skipped = report?.items.filter((i) => i.status === 'skipped-exists' && i.path !== '.acl') ?? [];
  return (
    <div class="page">
      <h1>Move your data</h1>
      <p class="lead">Copy everything to a pod you have elsewhere, or bring data from there into this one. Links between your files keep working.</p>
      <Login />
      {loggedInAs && (
        <form onSubmit={(e) => { e.preventDefault(); void run(plan === undefined); }}>
          <fieldset disabled={busy}>
            <div class="segmented" role="radiogroup" aria-label="Direction">
              {([['out', 'To the other pod'], ['in', 'Into this pod']] as const).map(([value, label]) => (
                <label key={value}><input type="radio" name="direction" checked={direction === value} onChange={() => setDirection(value)} /><span>{label}</span></label>
              ))}
            </div>
            <Field label={direction === 'out' ? 'Copy to' : 'Copy from'} hint="A pod or a folder in it.">
              <input type="url" required value={address} placeholder="https://you.solidcommunity.net/" onInput={(e) => setAddress(e.currentTarget.value)} />
            </Field>
            <Check label="Replace files that already exist there" hint="Otherwise existing files are kept and listed at the end." checked={overwrite} onChange={(e) => setOverwrite(e.currentTarget.checked)} />
            {direction === 'out' && <Check label="Delete the originals afterwards" hint="Only files whose copy was read back and matched." checked={remove} onChange={(e) => setRemove(e.currentTarget.checked)} />}
          </fieldset>
          {plan !== undefined && !busy && <Notice>{plural(plan, 'file')} will be copied to {direction === 'out' ? address : 'this pod'}.</Notice>}
          <div class="actions">
            {!busy && <Button type="submit" variant="primary">{plan === undefined ? 'Check what will be copied' : `Copy ${plural(plan, 'file')}`}</Button>}
            {busy && <Button onClick={() => abort.current?.abort()}>Stop</Button>}
          </div>
          {event && <Progress done={event.done} total={event.total} text={event.phase === 'plan' ? `Looking through the pod, ${plural(event.done, 'item')}` : `${event.done} of ${event.total}  ${event.path ?? ''}`} />}
        </form>
      )}
      {error && <Notice kind="error">{error}</Notice>}
      {report && (
        <section class="report" aria-label="Result">
          <Notice kind={failed.length ? 'error' : 'success'}>
            {failed.length ? `${plural(failed.length, 'file')} could not be copied. ` : ''}
            {plural(report.copied, 'file')} copied and {report.verified} checked{report.deletedFromSource ? `, ${report.deletedFromSource} deleted here` : ''}.
          </Notice>
          {failed.length > 0 && <ItemList title="Not copied" items={failed.map((i) => [i.path, i.error])} />}
          {direction === 'out' && report.keptInSource.length > 0 && <ItemList title="Not deleted here, because they changed or their copy is not certain" items={report.keptInSource.map((path) => [path])} />}
          {skipped.length > 0 && <ItemList title="Kept the version already there" items={skipped.map((i) => [i.path])} />}
        </section>
      )}
    </div>
  );
}

export function ItemList({ title, items }: { title: string; items: [string, string?][] }) {
  return (
    <>
      <h2>{title}</h2>
      <ul class="items">
        {items.map(([path, detail]) => <li key={path}><span>{path || '/'}</span>{detail && <span class="hint">{detail}</span>}</li>)}
      </ul>
    </>
  );
}
