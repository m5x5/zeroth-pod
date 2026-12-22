import { ChevronRight, File, FilePlus, Folder, FolderPlus, Trash2, Upload } from 'lucide-preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { baseType, encodeSegment, impliedType, DEFAULT_TYPE } from '../src/layout.ts';
import { containedResources } from '../src/rdf.ts';
import { droppedShare, offer, receive, type HandoffStatus } from '../src/handoff.ts';
import { useApp } from './app-state.ts';
import { Button, Field, Notice } from './ui.tsx';

const isText = (type: string) => /^text\/|json|xml|turtle|n-triples|n-quads|trig|javascript/.test(type);
const nameOf = (url: string) => decodeURIComponent(url.replace(/\/$/, '').split('/').pop()!);

interface Open {
  url: string;
  type: string;
  etag: string | null;
  text?: string;
  blobUrl?: string;
}

export function Files() {
  const { pod, revision } = useApp();
  const [folder, setFolder] = useState(pod.baseUrl);
  const [entries, setEntries] = useState<string[]>();
  const [open, setOpen] = useState<Open>();
  const [draft, setDraft] = useState('');
  const [creating, setCreating] = useState<'file' | 'folder'>();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();
  /** The file to open once the unsaved edit is saved or discarded. */
  const [waiting, setWaiting] = useState<string>();
  const dirty = open?.text !== undefined && draft !== open.text;
  const upload = useRef<HTMLInputElement>(null);
  const [handoff, setHandoff] = useState<string>();
  /** The folder a drag is over. */
  const [target, setTarget] = useState<string>();
  /** A drop that a program on the archive's port has taken; nothing is sent before the answer. */
  const [asking, setAsking] = useState<{ name: string; answer: (yes: boolean) => void }>();
  const dragEnded = useRef<() => void>(undefined);

  useEffect(() => {
    let current = true;
    void (async () => {
      const response = await pod.fetch(folder, { headers: { accept: 'text/turtle' } });
      if (!current) return;
      if (response.status === 404 && folder !== pod.baseUrl) return setFolder(pod.baseUrl);
      const members = containedResources(await response.text(), folder);
      if (current) setEntries(members.sort((a, b) => Number(b.endsWith('/')) - Number(a.endsWith('/')) || nameOf(a).localeCompare(nameOf(b))));
    })().catch((e) => current && setError(e.message));
    return () => void (current = false);
  }, [pod, folder, revision]);

  useEffect(() => () => void (open?.blobUrl && URL.revokeObjectURL(open.blobUrl)), [open]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [dirty]);

  const attempt = async (run: () => Promise<Response | void>) => {
    setError(undefined);
    try {
      const response = await run();
      if (response && !response.ok) throw new Error(response.status === 412 ? 'This file changed since you opened it. Reopen it to see the new version.' : `The pod answered ${response.status}: ${await response.text()}`);
      return response ?? undefined;
    } catch (e) {
      setError((e as Error).message);
      return undefined;
    }
  };

  const show = (url: string, discard = false) =>
    attempt(async () => {
      if (dirty && !discard) return setWaiting(url);
      setWaiting(undefined);
      const response = await pod.fetch(url);
      if (!response.ok) return response;
      const type = baseType(response.headers.get('content-type'));
      const etag = response.headers.get('etag');
      setConfirming(false);
      if (isText(type)) {
        const text = await response.text();
        setDraft(text);
        setOpen({ url, type, etag, text });
      } else setOpen({ url, type, etag, blobUrl: URL.createObjectURL(await response.blob()) });
    });

  const save = () =>
    attempt(async () => {
      const response = await pod.fetch(open!.url, { method: 'PUT', headers: { 'content-type': open!.type, ...(open!.etag ? { 'if-match': open!.etag } : {}) }, body: draft });
      if (response.ok) setOpen({ ...open!, text: draft, etag: response.headers.get('etag') });
      return response;
    });

  const create = (event: SubmitEvent) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget as HTMLFormElement).get('name')).trim();
    if (!name) return;
    const url = folder + encodeSegment(name) + (creating === 'folder' ? '/' : '');
    void attempt(async () => {
      const response = await pod.fetch(url, {
        method: 'PUT',
        headers: {
          'content-type': creating === 'folder' ? 'text/turtle' : impliedType(name) ?? 'text/turtle',
          'if-none-match': '*',
          ...(creating === 'folder' ? { link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' } : {}),
        },
        body: '',
      });
      if (response.status === 412) throw new Error(`“${name}” already exists here.`);
      if (response.ok) {
        setCreating(undefined);
        if (creating === 'file') await show(url);
      }
      return response;
    });
  };

  const add = (files: FileList, into = folder) =>
    attempt(async () => {
      for (const file of files) {
        const response = await pod.fetch(into + encodeSegment(file.name), {
          method: 'PUT',
          headers: { 'content-type': impliedType(file.name) ?? (file.type || DEFAULT_TYPE), 'if-none-match': '*' },
          body: file,
        });
        if (response.status === 412) throw new Error(`“${file.name}” already exists here.`);
        if (!response.ok) return response;
      }
    });

  const remove = (url: string) =>
    attempt(async () => {
      const response = await pod.fetch(url, { method: 'DELETE' });
      if (response.status === 409) throw new Error('This folder is not empty.');
      if (response.ok && url === open?.url) setOpen(undefined);
      return response;
    });

  const report = (name: string) => (s: HandoffStatus) => {
    if (s.state === 'sending') setHandoff(`Copying ${name} to Pod Archive, ${s.done} of ${s.total}`);
    else if (s.state === 'sent') setHandoff(`${name} is in Pod Archive (${s.documents} ${s.documents === 1 ? 'file' : 'files'}).`);
    else {
      setHandoff(undefined);
      setError(`${name} was not archived. ${s.error}`);
    }
  };

  const drag = (url: string) => ({
    draggable: true,
    onDragStart: (e: DragEvent) => {
      e.dataTransfer!.setData('text/uri-list', url);
      e.dataTransfer!.setData('text/plain', url);
      e.dataTransfer!.effectAllowed = 'copy';
      const ended = new Promise<void>((resolve) => (dragEnded.current = resolve));
      void offer(url, nameOf(url), pod.fetch, ended, {
        onStatus: report(nameOf(url)),
        approve: () => new Promise((resolve) => setAsking({ name: nameOf(url), answer: (yes) => (setAsking(undefined), resolve(yes)) })),
      });
    },
    onDragEnd: () => dragEnded.current?.(),
  });

  const drop = (into: string) => ({
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setTarget(into);
    },
    onDragLeave: () => setTarget(undefined),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setTarget(undefined);
      const share = droppedShare(e.dataTransfer!);
      if (share) {
        void attempt(async () => {
          const result = await receive(share, into, pod.fetch, { owner: pod.config.ownerWebId, onProgress: (done, total) => setHandoff(`Bringing back ${done} of ${total}`) });
          setHandoff(`${result.copied} ${result.copied === 1 ? 'file' : 'files'} brought back${result.skipped ? `, ${result.skipped} already here` : ''}.`);
          if (result.failed) throw new Error(`${result.failed} files could not be brought back. ${result.items.find((i) => i.status === 'failed')?.error ?? ''}`);
        }).catch(() => setHandoff(undefined));
      } else if (e.dataTransfer!.files.length) void add(e.dataTransfer!.files, into);
    },
  });

  const crumbs = folder.slice(pod.baseUrl.length).split('/').filter(Boolean);
  return (
    <div class="files">
      <section class={`browser ${target === folder ? 'drop' : ''}`} aria-label="Folder" {...drop(folder)}>
        <nav class="crumbs" aria-label="Path">
          <button onClick={() => setFolder(pod.baseUrl)}>Pod</button>
          {crumbs.map((c, i) => (
            <>
              <ChevronRight size={14} aria-hidden />
              <button onClick={() => setFolder(pod.baseUrl + crumbs.slice(0, i + 1).join('/') + '/')}>{decodeURIComponent(c)}</button>
            </>
          ))}
        </nav>
        <div class="toolbar">
          <Button variant="ghost" onClick={() => setCreating('file')}><FilePlus size={16} /> New file</Button>
          <Button variant="ghost" onClick={() => setCreating('folder')}><FolderPlus size={16} /> New folder</Button>
          <Button variant="ghost" onClick={() => upload.current!.click()}><Upload size={16} /> Upload</Button>
          <input ref={upload} type="file" multiple hidden onChange={(e) => { const t = e.currentTarget; void add(t.files!).then(() => (t.value = '')); }} />
        </div>
        {creating && (
          <form class="inline-form" onSubmit={create}>
            <Field label={creating === 'file' ? 'File name' : 'Folder name'}>
              <input name="name" autofocus placeholder={creating === 'file' ? 'notes.ttl' : 'notes'} onKeyDown={(e) => e.key === 'Escape' && setCreating(undefined)} />
            </Field>
            <Button type="submit" variant="primary">Create</Button>
            <Button variant="ghost" onClick={() => setCreating(undefined)}>Cancel</Button>
          </form>
        )}
        {error && <Notice kind="error">{error}</Notice>}
        {asking && (
          <div role="group" aria-label="Pod Archive">
            <p>Send {asking.name} to Pod Archive? Only agree if you just dropped it there.</p>
            <Button onClick={() => asking.answer(true)}>Send</Button> <Button variant="ghost" onClick={() => asking.answer(false)}>Cancel</Button>
          </div>
        )}
        {handoff && <p class="meta" role="status">{handoff}</p>}
        <ul class="entries">
          {entries?.map((url) => (
            <li key={url} class={open?.url === url ? 'selected' : target === url ? 'drop' : ''} {...drag(url)} {...(url.endsWith('/') ? drop(url) : {})}>
              <button class="entry" title={nameOf(url)} onClick={() => (url.endsWith('/') ? setFolder(url) : void show(url))}>
                {url.endsWith('/') ? <Folder size={16} aria-hidden /> : <File size={16} aria-hidden />}
                <span>{nameOf(url)}</span>
              </button>
            </li>
          ))}
        </ul>
        {entries?.length === 0 && (
          <p class="empty">
            This folder is empty.{' '}
            {folder !== pod.baseUrl && <button class="link" onClick={() => void remove(folder).then((r) => r && setFolder(new URL('..', folder).href))}>Delete folder</button>}
          </p>
        )}
      </section>
      <section class="viewer" aria-label="File">
        {!open && <p class="empty">Select a file to read or edit it.</p>}
        {open && (
          <>
            <header>
              <div>
                <h2>{nameOf(open.url)}</h2>
                <p class="meta">{open.type}</p>
              </div>
              <div class="actions">
                {confirming ? (
                  <>
                    <Button variant="danger" onClick={() => void remove(open.url)}>Delete file</Button>
                    <Button variant="ghost" onClick={() => setConfirming(false)}>Keep</Button>
                  </>
                ) : (
                  <Button variant="ghost" aria-label="Delete" title="Delete" onClick={() => setConfirming(true)}><Trash2 size={16} /></Button>
                )}
                {open.text !== undefined && <Button variant="primary" disabled={draft === open.text} onClick={() => void save()}>Save</Button>}
              </div>
            </header>
            {waiting && dirty && (
              <div class="unsaved" role="alert">
                <span>{nameOf(open.url)} has unsaved changes.</span>
                <Button onClick={() => void save().then((r) => r && show(waiting, true))}>Save and open {nameOf(waiting)}</Button>
                <Button variant="ghost" onClick={() => void show(waiting, true)}>Discard changes</Button>
              </div>
            )}
            {open.text !== undefined ? (
              <textarea aria-label="Content" spellcheck={false} value={draft} onInput={(e) => setDraft(e.currentTarget.value)} />
            ) : open.type.startsWith('image/') ? (
              <img src={open.blobUrl} alt={nameOf(open.url)} />
            ) : (
              <p class="empty"><a href={open.blobUrl} download={nameOf(open.url)}>Download this file</a></p>
            )}
          </>
        )}
      </section>
    </div>
  );
}
