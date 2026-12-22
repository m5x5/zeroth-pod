import { useEffect, useRef, useState } from 'preact/hooks';
import type { MigrationReport } from '../src/migrate.ts';
import type { ImportSource } from '../src/pod/protocol.ts';
import { ensurePermission, supportsFolderPicker } from '../src/storage/handle.ts';
import { app, useApp } from './app-state.ts';
import { Button, Notice, plural } from './ui.tsx';

const pick = (id: string) =>
  (window as unknown as { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({ mode: 'readwrite', id });

export function Storage() {
  const { pod, settings } = useApp();
  const [message, setMessage] = useState<{ kind: 'success' | 'error' | 'info'; text: string }>();
  const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState<number>();
  const input = useRef<HTMLInputElement>(null);
  const picker = supportsFolderPicker();

  useEffect(() => void navigator.storage.estimate?.().then((e) => setUsage(e.usage)), []);

  const attempt = async (run: () => Promise<string | void>) => {
    setBusy(true);
    setMessage({ kind: 'info', text: 'Working' });
    try {
      const text = await run();
      setMessage(text ? { kind: 'success', text } : undefined);
    } catch (e) {
      // Closing the folder picker is not an error.
      setMessage((e as Error).name === 'AbortError' ? undefined : { kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const useFolder = () =>
    attempt(async () => {
      const handle = await pick('zeroth-home');
      if (!(await ensurePermission(handle))) throw new Error('The browser did not get access to that folder.');
      let empty = true;
      for await (const _ of (handle as unknown as { keys(): AsyncIterable<string> }).keys()) empty = false;
      // An empty folder receives the current pod; a folder with files is opened as the pod.
      if (empty) {
        const report = await pod.exportTo(handle);
        if (report.failed.length) throw new Error(`${plural(report.failed.length, 'file')} could not be written; still using the current storage.`);
      }
      await app.open({ kind: 'folder', handle });
    }).then(() => app.phase.name === 'starting' && app.fail(new Error('Could not open that folder.')));

  const save = () =>
    attempt(async () => {
      if (picker) {
        const report = await pod.exportTo(await pick('zeroth-export'));
        if (report.failed.length) throw new Error(`${plural(report.failed.length, 'file')} could not be exported.`);
        return `${plural(report.written, 'file')} written, ${report.unchanged} unchanged since the last export.`;
      }
      const url = URL.createObjectURL(new Blob([(await pod.exportZip()) as BlobPart], { type: 'application/zip' }));
      Object.assign(document.createElement('a'), { href: url, download: 'pod.zip' }).click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return 'Downloaded pod.zip.';
    });

  const importFrom = (source: ImportSource) =>
    attempt(async () => {
      const report: MigrationReport = await pod.importFrom(source);
      if (report.failed) throw new Error(`${plural(report.failed, 'file')} could not be imported: ${report.items.filter((i) => i.status === 'failed').map((i) => i.path).join(', ')}`);
      return `${plural(report.copied, 'file')} imported, ${report.skipped} already here and kept.`;
    });

  return (
    <div class="page">
      <h1>Where your pod is kept</h1>
      <p class="lead">
        {pod.storage === 'Memory'
          ? <>Only in this window. Everything is gone when you close it, so export what you want to keep.</>
          : settings.storage === 'folder'
          ? <>In the folder <strong>{pod.storage}</strong> on this computer, as plain files.</>
          : <>In this browser’s own storage{usage && usage > 1e5 ? `, using ${(usage / 1e6).toFixed(1)} MB` : ''}. Clearing the site’s data deletes it, so export it now and then.</>}
      </p>
      {pod.load.skipped.length > 0 && <Notice kind="error">{plural(pod.load.skipped.length, 'file')} could not be loaded: {pod.load.skipped.map((s) => s.file).join(', ')}</Notice>}
      {message && <Notice kind={message.kind}>{message.text}</Notice>}
      <dl class="choices">
        <div>
          <dt>Keep it in a folder</dt>
          <dd>{picker ? 'An empty folder gets a copy of this pod. A folder that already holds a pod is opened.' : 'This browser cannot write to folders. Chrome and Edge can.'}</dd>
          <Button disabled={busy || !picker} onClick={() => void useFolder()}>Choose folder</Button>
        </div>
        {settings.storage === 'folder' && (
          <div>
            <dt>Use browser storage</dt>
            <dd>Opens the pod kept in this browser. The folder stays as it is.</dd>
            <Button disabled={busy} onClick={() => void app.open({ kind: 'opfs' }).catch((e) => app.fail(e))}>Switch</Button>
          </div>
        )}
        <div>
          <dt>Export as files</dt>
          <dd>{picker ? 'Exporting to the same folder again only writes what changed.' : 'Downloads a zip with one file per document.'}</dd>
          <Button disabled={busy} onClick={() => void save()}>Export</Button>
        </div>
        <div>
          <dt>Import files</dt>
          <dd>From an export, a Community Solid Server data folder or an old Data Kitchen pod. Files already here are kept.</dd>
          <Button disabled={busy} onClick={() => (picker ? void attempt(() => pick('zeroth-import').then(async (h) => void (await importFrom(h)))) : input.current!.click())}>Import</Button>
          <input
            ref={(el) => { if (el) { el.setAttribute('webkitdirectory', ''); input.current = el; } }}
            type="file"
            multiple
            hidden
            data-testid="import-folder"
            onChange={(e) => void importFrom({ files: [...e.currentTarget.files!].map((file) => ({ file, path: file.webkitRelativePath.split('/').slice(1).join('/') })) })}
          />
        </div>
      </dl>
    </div>
  );
}
