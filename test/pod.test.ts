import { mkdtemp, readFile, readdir, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ZerothPod } from '../src/pod/pod.ts';
import { MemoryFileStore } from '../src/storage/memory.ts';
import { NodeFileStore } from '../src/storage/node.ts';
import { walk } from '../src/storage/types.ts';
import { openPod, turtle, wasm } from './helpers.ts';

const BASE = 'https://zeroth.pod/me/';
const OWNER = BASE + 'profile/card#me';

async function files(store: { list: any; read: any; write: any; mkdir: any; remove: any; label: string }) {
  const out: string[] = [];
  for await (const f of walk(store as never)) out.push([...f.dirs, f.name].join('/'));
  return out.sort();
}

describe('ZerothPod', () => {
  it('creates a fresh pod with a root ACL and a public profile', async () => {
    const store = new MemoryFileStore();
    const pod = await openPod(store);
    expect(pod.config).toEqual({ baseUrl: BASE, ownerWebId: OWNER, id: expect.any(String) });
    const root = await pod.fetch(BASE);
    expect(root.status).toBe(200);
    expect(root.headers.get('link')).toContain('http://www.w3.org/ns/pim/space#Storage');
    const card = await pod.fetch(BASE + 'profile/card', { as: null });
    expect(card.status).toBe(200);
    expect(await card.text()).toContain('Person');
    const privateRoot = await pod.fetch(BASE, { as: null });
    expect(privateRoot.status).toBe(401);
    expect(await files(store)).toEqual(['.acl', '.zeroth/config.json', 'profile/card$.ttl', 'profile/card.acl']);
  });

  it('writes every change through to the files and reloads them', async () => {
    const store = new MemoryFileStore();
    const pod = await openPod(store);
    expect((await pod.fetch(BASE + 'notes/a.ttl', turtle('<#x> <http://ex/p> "1" .'))).status).toBe(201);
    expect((await pod.fetch(BASE + 'notes/deep/b', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'plain' })).status).toBe(201);
    expect((await pod.fetch(BASE + 'bin/pic.png', { method: 'PUT', headers: { 'content-type': 'image/png' }, body: new Uint8Array([137, 80, 78, 71, 0, 255]) })).status).toBe(201);
    const patch = await pod.fetch(BASE + 'notes/a.ttl', {
      method: 'PATCH',
      headers: { 'content-type': 'text/n3' },
      body: '@prefix solid: <http://www.w3.org/ns/solid/terms#>. _:p a solid:InsertDeletePatch; solid:inserts { <#y> <http://ex/p> "2" . }.',
    });
    expect(patch.status).toBe(204);
    const post = await pod.fetch(BASE + 'notes/', { method: 'POST', headers: { 'content-type': 'text/markdown', slug: 'todo.md' }, body: '# todo' });
    expect(post.status).toBe(201);
    const created = post.headers.get('location')!;
    await pod.fetch(BASE + 'empty/', { method: 'PUT', headers: { 'content-type': 'text/turtle', link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' } });

    const list = await files(store);
    expect(list).toContain('notes/a.ttl');
    expect(list).toContain('notes/deep/b$.txt');
    expect(list).toContain('bin/pic.png');
    expect(list.some((f) => f.startsWith('notes/todo.md'))).toBe(true);
    expect(new TextDecoder().decode(await store.read(['notes'], 'a.ttl'))).toContain('"2"');
    expect([...(await store.read(['bin'], 'pic.png'))!]).toEqual([137, 80, 78, 71, 0, 255]);
    expect((await store.list(['empty'])).length).toBe(0);
    expect((await store.list([])).some((e) => e.name === 'empty' && e.kind === 'directory')).toBe(true);

    // Reload from the same files: everything is back.
    const again = await ZerothPod.open({ wasm: await wasm(), store });
    expect(again.lastLoad!.skipped).toEqual([]);
    expect(await (await again.fetch(BASE + 'notes/a.ttl')).text()).toContain('"2"');
    expect(await (await again.fetch(BASE + 'notes/deep/b')).text()).toBe('plain');
    expect((await again.fetch(BASE + 'notes/deep/b')).headers.get('content-type')).toContain('text/plain');
    expect([...new Uint8Array(await (await again.fetch(BASE + 'bin/pic.png')).arrayBuffer())]).toEqual([137, 80, 78, 71, 0, 255]);
    expect((await again.fetch(created)).status).toBe(200);
    expect((await again.fetch(BASE + 'empty/')).status).toBe(200);
    expect((await again.fetch(BASE + 'profile/card', { as: null })).status).toBe(200);
  });

  it('deletes files and folders', async () => {
    const store = new MemoryFileStore();
    const pod = await openPod(store);
    await pod.fetch(BASE + 'tmp/x.txt', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' });
    expect(await files(store)).toContain('tmp/x.txt');
    expect((await pod.fetch(BASE + 'tmp/', { method: 'DELETE' })).status).toBe(409); // not empty
    expect((await pod.fetch(BASE + 'tmp/x.txt', { method: 'DELETE' })).status).toBe(204);
    expect(await files(store)).not.toContain('tmp/x.txt');
    expect((await pod.fetch(BASE + 'tmp/', { method: 'DELETE' })).status).toBe(204);
    expect((await store.list([])).some((e) => e.name === 'tmp')).toBe(false);
  });

  it('renames the file when a resource changes content type', async () => {
    const store = new MemoryFileStore();
    const pod = await openPod(store);
    await pod.fetch(BASE + 'thing', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' });
    expect(await files(store)).toContain('thing$.txt');
    await pod.fetch(BASE + 'thing', turtle('<#a> <http://ex/b> <#c> .'));
    const list = await files(store);
    expect(list).toContain('thing$.ttl');
    expect(list).not.toContain('thing$.txt');
  });

  it('keeps percent-encoded names readable on disk', async () => {
    const store = new MemoryFileStore();
    const pod = await openPod(store);
    expect((await pod.fetch(BASE + 'my%20notes/f%C3%BCr%20dich.txt', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'ü' })).status).toBe(201);
    expect(await files(store)).toContain('my notes/für dich.txt');
    const again = await ZerothPod.open({ wasm: await wasm(), store });
    expect(await (await again.fetch(BASE + 'my%20notes/f%C3%BCr%20dich.txt')).text()).toBe('ü');
  });

  it('refuses requests outside the pod and strips foreign credentials', async () => {
    const pod = await openPod();
    expect((await pod.fetch('https://zeroth.pod/other/')).status).toBe(404);
    const r = await pod.fetch(BASE, { headers: { authorization: 'Bearer leaked' }, as: null });
    expect(r.status).toBe(401);
  });

  it('opens the old Data Kitchen myPod folder and acts as its owner', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zeroth-'));
    await cp(new URL('./fixtures/mypod', import.meta.url).pathname, dir, { recursive: true });
    const store = new NodeFileStore(dir);
    const pod = await ZerothPod.open({ wasm: await wasm(), store, baseUrl: 'https://zeroth.pod/me/' });
    expect(pod.lastLoad!.skipped).toEqual([]);
    expect(pod.config.ownerWebId).toBe('https://zeroth.pod/me/profile/card#me');
    const card = await pod.fetch(BASE + 'profile/card');
    expect(card.status).toBe(200);
    expect(await card.text()).toContain('Jane');
    expect((await pod.fetch(BASE + 'public/hello.ttl', { as: null })).status).toBe(200);
    expect((await pod.fetch(BASE + 'private/secret.ttl', { as: null })).status).toBe(401);
    // A write goes to the real folder.
    await pod.fetch(BASE + 'public/new.ttl', turtle('<#n> <http://ex/p> "new" .'));
    expect(await readFile(join(dir, 'public/new.ttl'), 'utf8')).toContain('new');
    expect(await readdir(join(dir, '.zeroth'))).toContain('config.json');
  });
});
