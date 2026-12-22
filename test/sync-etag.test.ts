// A server may give the same content a new ETag, for example at a restart. That is not an edit.

import { describe, expect, it } from 'vitest';
import type { Fetch } from '../src/crawl.ts';
import { syncFolders } from '../src/sync/engine.ts';
import { MemorySyncStateStore } from '../src/sync/state.ts';
import { MemoryFileStore } from '../src/storage/memory.ts';
import { openPod, turtle } from './helpers.ts';

const A = 'https://a.example/me/', B = 'https://b.example/me/';
const text = (body: string, type = 'text/plain') => ({ method: 'PUT', headers: { 'content-type': type }, body });
const CRDTABLE = (name: string, more = '') => turtle(`<#it> <https://schema.org/name> "${name}" ${more} .`);

/** `fetch` whose ETags get a new ending with every restart; content and dates stay the same. */
function restarting(fetch: Fetch) {
  let n = 0;
  const wrapped: Fetch = async (i, init) => {
    const headers = new Headers(init?.headers);
    const match = headers.get('if-match');
    if (match) headers.set('if-match', match.endsWith(`~${n}"`) ? match.replace(`~${n}"`, '"') : '"outdated"');
    const r = await fetch(i, { ...init, headers });
    const out = new Headers(r.headers);
    if (out.has('etag')) out.set('etag', out.get('etag')!.replace(/"$/, `~${n}"`));
    return new Response(r.body, { status: r.status, headers: out });
  };
  return { fetch: wrapped, restart: () => void n++ };
}

async function setup() {
  const podA = await openPod(undefined, A), podB = await openPod(undefined, B);
  const a = restarting(podA.fetch), b = restarting(podB.fetch);
  const state = new MemorySyncStateStore();
  const run = async () => {
    const r = await syncFolders({ a: { fetch: a.fetch, root: A + 'n/' }, b: { fetch: b.fetch, root: B + 'n/' }, state });
    return r.items.filter((i) => !['unchanged', 'identical', 'created-container'].includes(i.action)).map((i) => `${i.path} ${i.action}`).sort();
  };
  await podA.fetch(A + 'n/x.txt', text('x'));
  await podA.fetch(A + 'n/d.ttl', CRDTABLE('d', `; <https://schema.org/isPartOf> <${A}n/>; <https://schema.org/author> [ <https://schema.org/name> "Ann" ]`));
  await run();
  const restart = () => (a.restart(), b.restart());
  const read = async (pod: typeof podA, url: string) => (await pod.fetch(url)).text();
  return { podA, podB, run, restart, read };
}

describe('the same content under a new ETag', () => {
  it('is no change, after any number of restarts of both sides', async () => {
    const { run, restart } = await setup();
    for (let i = 0; i < 3; i++) {
      restart();
      expect(await run()).toEqual([]);
    }
  });

  it('is no conflict with an edit on the other side, in both directions', async () => {
    const { podA, podB, run, restart, read } = await setup();
    restart();
    await podB.fetch(B + 'n/x.txt', text('edited on b'));
    await podB.fetch(B + 'n/d.ttl', CRDTABLE('edited on b'));
    expect(await run()).toEqual(['d.ttl copied-b-to-a', 'x.txt copied-b-to-a']);
    restart();
    await podA.fetch(A + 'n/x.txt', text('edited on a'));
    await podA.fetch(A + 'n/d.ttl', CRDTABLE('edited on a'));
    expect(await run()).toEqual(['d.ttl copied-a-to-b', 'x.txt copied-a-to-b']);
    expect(await read(podB, B + 'n/x.txt')).toBe('edited on a');
    expect(await read(podB, B + 'n/')).not.toContain('conflict');
  });

  it('does not undo a deletion on the other side', async () => {
    const { podA, podB, run, restart } = await setup();
    restart();
    for (const f of ['x.txt', 'd.ttl']) await podB.fetch(B + 'n/' + f, { method: 'DELETE' });
    expect(await run()).toEqual(['d.ttl deleted-on-a', 'x.txt deleted-on-a']);
    expect((await podA.fetch(A + 'n/x.txt')).status).toBe(404);
  });

  it('still finds real edits: conflicts, merges, and an edit against a deletion', async () => {
    const { podA, podB, run, restart, read } = await setup();
    await podA.fetch(A + 'n/k.txt', text('k'));
    await podA.fetch(A + 'n/k.ttl', CRDTABLE('k'));
    await run();
    restart();
    await podA.fetch(A + 'n/x.txt', text('one'));
    await podB.fetch(B + 'n/x.txt', text('two'));
    await podA.fetch(A + 'n/d.ttl', CRDTABLE('d', '; <https://schema.org/text> "from a"'));
    await podB.fetch(B + 'n/d.ttl', CRDTABLE('d', '; <https://schema.org/url> "from b"'));
    await podA.fetch(A + 'n/k.txt', text('k edited'));
    await podB.fetch(B + 'n/k.txt', { method: 'DELETE' });
    await podA.fetch(A + 'n/k.ttl', CRDTABLE('k edited'));
    await podB.fetch(B + 'n/k.ttl', { method: 'DELETE' });
    expect(await run()).toEqual(['d.ttl merged', 'k.ttl restored', 'k.txt restored', 'x.txt conflict-copy']);
    const merged = await read(podB, B + 'n/d.ttl');
    expect(merged).toContain('from a');
    expect(merged).toContain('from b');
    // Neither the merged document nor the conflict copy is new again after a restart.
    restart();
    expect(await run()).toEqual([]);
  });

  it('keeps a deleted profile card that still says who the owner is', async () => {
    const { podA, podB, run, restart } = await setup();
    await podA.fetch(A + 'n/card', turtle('<#me> <http://xmlns.com/foaf/0.1/name> "Ann" .'));
    await run();
    await podA.fetch(A + 'n/card', turtle('<#me> <http://xmlns.com/foaf/0.1/name> "Ann"; <http://www.w3.org/ns/solid/terms#oidcIssuer> <https://login.example/> .'));
    restart();
    await podB.fetch(B + 'n/card', { method: 'DELETE' });
    expect(await run()).toEqual(['card restored']);
    expect(await (await podA.fetch(A + 'n/card')).text()).toContain('login.example');
  });
});

it('syncing with a pod that was closed and opened again finds only real changes', async () => {
  const store = new MemoryFileStore();
  let podA = await openPod(store, A);
  const podB = await openPod(undefined, B);
  const state = new MemorySyncStateStore();
  const run = async () => (await syncFolders({ a: { fetch: podA.fetch, root: A + 'n/' }, b: { fetch: podB.fetch, root: B + 'n/' }, state })).items.filter((i) => !['unchanged', 'identical', 'created-container'].includes(i.action)).map((i) => `${i.path} ${i.action}`).sort();
  for (const f of ['x.txt', 'y.txt', 'z.txt']) await podA.fetch(A + 'n/' + f, text(f));
  await podA.fetch(A + 'n/d.ttl', CRDTABLE('d'));
  await run();
  podA.close();
  podA = await openPod(store, A);
  await podB.fetch(B + 'n/x.txt', text('edited'));
  await podB.fetch(B + 'n/y.txt', { method: 'DELETE' });
  expect(await run()).toEqual(['x.txt copied-b-to-a', 'y.txt deleted-on-a']);
  expect(await run()).toEqual([]);
});

describe('deleted folders', () => {
  async function setup() {
    const podA = await openPod(undefined, A), podB = await openPod(undefined, B);
    const state = new MemorySyncStateStore();
    const run = (b: Fetch = podB.fetch, extra = {}) => syncFolders({ a: { fetch: podA.fetch, root: A + 'n/' }, b: { fetch: b, root: B + 'n/' }, state, ...extra });
    for (const f of ['sub/1.txt', 'sub/2.txt', 'x.txt']) await podA.fetch(A + 'n/' + f, text(f));
    await run();
    return { podA, podB, run, state };
  }
  /** A server that deletes a folder with everything in it. */
  const careless = (pod: Awaited<ReturnType<typeof openPod>>, before: () => Promise<unknown>): Fetch => async (i, n) => {
    if (n?.method === 'DELETE' && String(i).endsWith('/')) {
      for (const [, file] of (await (await pod.fetch(String(i))).text()).matchAll(/<([^<>]+\.txt)>/g)) await pod.fetch(new URL(file, String(i)).href, { method: 'DELETE' });
    }
    if (n?.method === 'DELETE' && String(i).endsWith('2.txt')) await before();
    return pod.fetch(i, n);
  };

  it('are kept when somebody added a file, also on a server that would delete it', async () => {
    const { podA, podB, run } = await setup();
    for (const f of ['1.txt', '2.txt', '']) await podA.fetch(A + 'n/sub/' + f, { method: 'DELETE' });
    const r = await run(careless(podB, () => podB.fetch(B + 'n/sub/new.txt', text('new'))));
    expect(r.items.find((i) => i.path === 'sub/')).toMatchObject({ action: 'failed', detail: expect.stringContaining('not empty') });
    expect(await (await podB.fetch(B + 'n/sub/new.txt')).text()).toBe('new');
    expect((await run()).failed).toBe(0);
    expect(await (await podA.fetch(A + 'n/sub/new.txt')).text()).toBe('new');
  });

  it('a sync that was stopped halfway continues without conflicts', async () => {
    const { podA, podB, run } = await setup();
    const names = Array.from({ length: 20 }, (_, n) => `f${n}.txt`);
    for (const f of names) await podA.fetch(A + 'n/' + f, text(f));
    await run();
    for (const f of names) await podA.fetch(A + 'n/' + f, text('first'));
    const controller = new AbortController();
    let puts = 0;
    const stopping: Fetch = async (i, n) => {
      const r = await podB.fetch(i, n);
      if (n?.method === 'PUT' && ++puts === 3) controller.abort();
      return r;
    };
    await expect(run(stopping, { signal: controller.signal, onProgress: () => {} })).rejects.toThrow();
    for (const f of names) await podA.fetch(A + 'n/' + f, text('second'));
    const r = await run();
    expect(r.items.filter((i) => i.action === 'conflict-copy')).toEqual([]);
    expect(await (await podB.fetch(B + 'n/f0.txt')).text()).toBe('second');
  });
});
