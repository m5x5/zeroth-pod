import { describe, expect, it } from 'vitest';
import { canonicalNQuads } from '../src/canonical.ts';
import { crawl, type Fetch } from '../src/crawl.ts';
import { pathFor } from '../src/layout.ts';
import { ZerothPod } from '../src/pod/pod.ts';
import { parse, rebaseQuads } from '../src/rdf.ts';
import { CRDT_NS, readCrdt } from '../src/sync/crdt.ts';
import { rehash, syncFolders, type SyncOptions } from '../src/sync/engine.ts';
import { MemorySyncStateStore } from '../src/sync/state.ts';
import { MemoryFileStore } from '../src/storage/memory.ts';
import { turtle, wasm } from './helpers.ts';

const A_POD = 'https://zeroth.pod/me/';
const B_POD = 'https://bob.example/bob/';
const A = A_POD + 'shared/';
const B = B_POD + 'mirror/';
const text = (body: string, type = 'text/plain') => ({ method: 'PUT', headers: { 'content-type': type }, body });

async function pods() {
  const a = await ZerothPod.open({ wasm: await wasm(), store: new MemoryFileStore(), baseUrl: A_POD });
  const b = await ZerothPod.open({ wasm: await wasm(), store: new MemoryFileStore(), baseUrl: B_POD, ownerWebId: B_POD + 'profile/card#me' });
  const state = new MemorySyncStateStore();
  const run = (extra: Partial<SyncOptions> = {}) =>
    syncFolders({ a: { fetch: extra.a?.fetch ?? a.fetch, root: A }, b: { fetch: extra.b?.fetch ?? b.fetch, root: B }, state, ...extra, ...(extra.a ? { a: { fetch: extra.a.fetch, root: A } } : {}), ...(extra.b ? { b: { fetch: extra.b.fetch, root: B } } : {}) });
  return { a, b, state, run };
}

/** Every path below a folder with its canonical content (RDF rebased into one frame) or text. */
async function snapshot(fetch: Fetch, root: string, frame: string) {
  const out: Record<string, string> = {};
  for await (const item of crawl(root, { fetch, acls: false })) {
    const path = pathFor(root, item.url)!;
    if (path === '') continue;
    if (item.container) {
      out[path] = 'container';
      continue;
    }
    const r = await fetch(item.url, { headers: { accept: 'text/turtle;q=1, */*;q=0.5' } });
    const type = r.headers.get('content-type') ?? '';
    const body = await r.text();
    if (type.includes('turtle')) {
      const quads = rebaseQuads(parse(body, item.url), [[root, frame]]);
      out[path] = await canonicalNQuads(await rehash(quads, frame + path));
    } else out[path] = body;
  }
  return out;
}

async function expectConverged(a: Fetch, b: Fetch) {
  const [sa, sb] = await Promise.all([snapshot(a, A, A), snapshot(b, B, A)]);
  expect(sb).toEqual(sa);
  return sa;
}

describe('syncFolders', () => {
  it('copies a new folder both ways and then has nothing to do', async () => {
    const { a, b, run } = await pods();
    await a.fetch(A + 'notes/one.ttl', turtle(`<#n> <https://schema.org/text> "one"; <https://schema.org/isPartOf> <${A}notes/>.`));
    await a.fetch(A + 'pics/p.png', text('\u0001\u0002', 'image/png'));
    await b.fetch(B + 'from-b.txt', text('hello from b'));
    const first = await run();
    expect(first.failed, JSON.stringify(first.items)).toBe(0);
    const snap = await expectConverged(a.fetch, b.fetch);
    expect(Object.keys(snap).sort()).toEqual(['from-b.txt', 'notes/', 'notes/one.ttl', 'pics/', 'pics/p.png']);
    // IRIs were rebased into Bob's pod.
    expect(await (await b.fetch(B + 'notes/one.ttl')).text()).toContain(`<${B}notes/>`);
    const second = await run();
    expect(second.changed).toBe(0);
    expect(second.items.every((i) => i.action === 'unchanged')).toBe(true);
  });

  it('propagates one-sided edits without adding CRDT history', async () => {
    const { a, b, run } = await pods();
    await a.fetch(A + 'doc.ttl', turtle('<#x> <http://ex/p> "1".'));
    await run();
    await b.fetch(B + 'doc.ttl', turtle('<#x> <http://ex/p> "2".'));
    const r = await run();
    expect(r.items.find((i) => i.path === 'doc.ttl')!.action).toBe('copied-b-to-a');
    const doc = await (await a.fetch(A + 'doc.ttl')).text();
    expect(doc).toContain('"2"');
    expect(doc).not.toContain('crdt');
    await expectConverged(a.fetch, b.fetch);
  });

  it('merges concurrent edits of different properties with Solid CRDT operations', async () => {
    const { a, b, run } = await pods();
    await a.fetch(A + 'recipe.ttl', turtle('@prefix s: <https://schema.org/>. <#it> a s:Recipe; s:name "Ramen"; s:recipeIngredient "Noodles"; s:cookTime "PT10M".'));
    await run();
    await a.fetch(A + 'recipe.ttl', turtle('@prefix s: <https://schema.org/>. <#it> a s:Recipe; s:name "Tonkotsu Ramen"; s:recipeIngredient "Noodles"; s:cookTime "PT10M".'));
    await b.fetch(B + 'recipe.ttl', turtle('@prefix s: <https://schema.org/>. <#it> a s:Recipe, s:CreativeWork; s:name "Ramen"; s:recipeIngredient "Noodles", "Tare"; s:cookTime "PT10M".'));
    const r = await run();
    const item = r.items.find((i) => i.path === 'recipe.ttl')!;
    expect(item.action).toBe('merged');
    const merged = await (await a.fetch(A + 'recipe.ttl')).text();
    expect(merged).toContain('Tonkotsu Ramen');
    expect(merged).toContain('Tare');
    expect(merged).toContain('CreativeWork');
    const values = readCrdt(parse(merged, A + 'recipe.ttl')).data.map((q) => q.object.value);
    expect(values).not.toContain('Ramen'); // only in the operation history
    const crdt = readCrdt(parse(merged, A + 'recipe.ttl'));
    expect(crdt.ns).toBe(CRDT_NS.soukai);
    expect(crdt.metadata.get(A + 'recipe.ttl#it')).toBeDefined();
    expect([...crdt.ops.values()].some((o) => o.kind === 'Set' && o.values.some((v) => v.value === 'Tonkotsu Ramen'))).toBe(true);
    await expectConverged(a.fetch, b.fetch);
    expect((await run()).changed).toBe(0);
  });

  it('resolves the same property by the newer edit (Last-Modified)', async () => {
    const { a, b, run } = await pods();
    await a.fetch(A + 'title.ttl', turtle('<#t> <http://purl.org/dc/terms/title> "old".'));
    await run();
    await a.fetch(A + 'title.ttl', turtle('<#t> <http://purl.org/dc/terms/title> "from a".'));
    await b.fetch(B + 'title.ttl', turtle('<#t> <http://purl.org/dc/terms/title> "from b".'));
    // Bob's server clock says his edit happened an hour later.
    const later: Fetch = async (input, init) => {
      const response = await b.fetch(input, init);
      const lm = response.headers.get('last-modified');
      if (!lm) return response;
      const headers = new Headers(response.headers);
      headers.set('last-modified', new Date(Date.parse(lm) + 3600_000).toUTCString());
      return new Response(response.body, { status: response.status, headers });
    };
    const r = await run({ b: { fetch: later, root: B } });
    expect(r.items.find((i) => i.path === 'title.ttl')!.action).toBe('merged');
    const data = readCrdt(parse(await (await a.fetch(A + 'title.ttl')).text(), A + 'title.ttl')).data.map((q) => q.object.value);
    expect(data).toEqual(['from b']);
    await expectConverged(a.fetch, b.fetch);
  });

  it('propagates deletions, but keeps a file that was changed on the other side', async () => {
    const { a, b, run } = await pods();
    await a.fetch(A + 'gone.txt', text('bye'));
    await a.fetch(A + 'kept.txt', text('v1'));
    await a.fetch(A + 'dir/inner.txt', text('in'));
    await run();
    await a.fetch(A + 'gone.txt', { method: 'DELETE' });
    await b.fetch(B + 'kept.txt', text('v2 edited on b'));
    await a.fetch(A + 'kept.txt', { method: 'DELETE' });
    await b.fetch(B + 'dir/inner.txt', { method: 'DELETE' });
    await b.fetch(B + 'dir/', { method: 'DELETE' });
    const r = await run();
    const action = (p: string) => r.items.find((i) => i.path === p)?.action;
    expect(action('gone.txt')).toBe('deleted-on-b');
    expect(action('kept.txt')).toBe('restored');
    expect(action('dir/inner.txt')).toBe('deleted-on-a');
    expect(action('dir/')).toBe('deleted-on-a');
    expect(await (await a.fetch(A + 'kept.txt')).text()).toBe('v2 edited on b');
    expect((await a.fetch(A + 'dir/')).status).toBe(404);
    await expectConverged(a.fetch, b.fetch);
  });

  it('keeps both versions of a binary file changed on both sides', async () => {
    const { a, b, run } = await pods();
    await a.fetch(A + 'photo.jpg', text('original', 'image/jpeg'));
    await run();
    await a.fetch(A + 'photo.jpg', text('edited on a', 'image/jpeg'));
    await b.fetch(B + 'photo.jpg', text('edited on b', 'image/jpeg'));
    const r = await run();
    const item = r.items.find((i) => i.path === 'photo.jpg')!;
    expect(item.action).toBe('conflict-copy');
    const snap = await expectConverged(a.fetch, b.fetch);
    const versions = Object.entries(snap).filter(([p]) => p.startsWith('photo')).map(([, v]) => v).sort();
    expect(versions).toEqual(['edited on a', 'edited on b']);
    expect((await run()).changed).toBe(0);
  });

  it('retries a document that changes while it is being synced', async () => {
    const { a, b, run } = await pods();
    await a.fetch(A + 'race.txt', text('1'));
    await run();
    await a.fetch(A + 'race.txt', text('2'));
    let sneaked = false;
    const racing: Fetch = async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      if (req.method === 'PUT' && req.url.endsWith('race.txt') && !sneaked) {
        sneaked = true;
        await b.fetch(B + 'race.txt', text('sneaky b edit'));
      }
      return b.fetch(req);
    };
    const r = await run({ b: { fetch: racing, root: B } });
    expect(sneaked).toBe(true);
    expect(r.failed).toBe(0);
    await expectConverged(a.fetch, b.fetch);
  });

  it('keeps operations written by other CRDT clients (w3c namespace) and their namespace', async () => {
    const { a, b, run } = await pods();
    const doc = `@prefix crdt: <${CRDT_NS.w3c}>. @prefix xsd: <http://www.w3.org/2001/XMLSchema#>. @prefix s: <https://schema.org/>.
<#it> s:name "Ramen".
<#it-metadata> a crdt:Metadata; crdt:resource <#it>; crdt:createdAt "2026-11-27T10:00:00.000Z"^^xsd:dateTime; crdt:updatedAt "2026-11-27T10:00:00.000Z"^^xsd:dateTime.`;
    await a.fetch(A + 'r.ttl', turtle(doc));
    await run();
    await a.fetch(A + 'r.ttl', turtle(doc.replace('"Ramen"', '"Ramen A"')));
    await b.fetch(B + 'r.ttl', turtle(doc.replace('"Ramen".', '"Ramen"; s:recipeYield "2".')));
    await run();
    const merged = await (await a.fetch(A + 'r.ttl')).text();
    expect(merged).toContain('Ramen A');
    expect(merged).toContain('recipeYield');
    expect(merged).toContain(CRDT_NS.w3c);
    expect(merged).not.toContain(CRDT_NS.soukai);
    await expectConverged(a.fetch, b.fetch);
  });

  it('never treats an unreadable resource or folder as deleted', async () => {
    const { a, b, run } = await pods();
    await a.fetch(A + 'x.txt', text('x'));
    await a.fetch(A + 'dir/y.txt', text('y'));
    await run();
    const flaky: Fetch = async (input, init) => {
      const url = new Request(input as RequestInfo, init).url;
      if (url === B + 'x.txt') return new Response('', { status: 503 });
      if (url === B + 'dir/') return new Response('', { status: 403 });
      return b.fetch(input, init);
    };
    const r = await run({ b: { fetch: flaky, root: B } });
    expect(r.items.filter((i) => i.action === 'failed').map((i) => i.path).sort()).toEqual(['dir/', 'x.txt']);
    expect((await a.fetch(A + 'x.txt')).status).toBe(200);
    expect((await a.fetch(A + 'dir/y.txt')).status).toBe(200);
    expect((await run()).changed).toBe(0);
  });

  it('refuses to sync when a previously synced folder vanished', async () => {
    const { a, b, run } = await pods();
    await a.fetch(A + 'x.txt', text('x'));
    await run();
    await b.fetch(B + 'x.txt', { method: 'DELETE' });
    await b.fetch(B, { method: 'DELETE' });
    await expect(run()).rejects.toThrow(/no longer exists/);
    expect((await a.fetch(A + 'x.txt')).status).toBe(200);
  });

  describe('profile cards', () => {
    const S = '@prefix solid: <http://www.w3.org/ns/solid/terms#>. @prefix pim: <http://www.w3.org/ns/pim/space#>. @prefix foaf: <http://xmlns.com/foaf/0.1/>. ';
    const card = (root: string, issuer: string, extra = '') => turtle(`${S}<#me> solid:oidcIssuer <${issuer}>; pim:storage <${root}>; foaf:nick "n"${extra}.`);
    const statements = async (fetch: Fetch, url: string) => {
      const text = await (await fetch(url, { headers: { accept: 'text/turtle' } })).text();
      return parse(text, url).filter((q) => /oidcIssuer|space#storage/.test(q.predicate.value + q.object.value)).map((q) => `${q.predicate.value.split(/[#/]/).pop()} ${q.object.value}`).sort();
    };

    it.each([['first', 0], ['last', 1]])('keeps each pod\'s own login and storage when the starter card is written %s', async (_, order) => {
      const { a, b, run } = await pods();
      const writes = [() => a.fetch(A + 'card.ttl', card(A, A)), () => b.fetch(B + 'card.ttl', card(B, 'https://login.example/', '; foaf:name "Real"'))];
      if (order) writes.reverse();
      for (const w of writes) await w();
      const check = async () => {
        expect(await statements(a.fetch, A + 'card.ttl')).toEqual([`oidcIssuer ${A}`, `storage ${A}`]);
        expect(await statements(b.fetch, B + 'card.ttl')).toEqual(['oidcIssuer https://login.example/', `storage ${B}`]);
      };
      await run();
      await check();
      expect(await (await a.fetch(A + 'card.ttl')).text()).toContain('Real');
      // One-sided edits, both ways, then both at once.
      await a.fetch(A + 'card.ttl', card(A, A, '; foaf:name "Real"; foaf:age 1'));
      await run();
      await check();
      expect(await (await b.fetch(B + 'card.ttl')).text()).toContain('age');
      await b.fetch(B + 'card.ttl', card(B, 'https://login.example/', '; foaf:name "Newer"'));
      await run();
      await check();
      expect(await (await a.fetch(A + 'card.ttl')).text()).toContain('Newer');
      const quiet = await run();
      expect(quiet.changed).toBe(0);
    });

    it('does not send a login to a pod that has no card yet', async () => {
      const { a, b, run } = await pods();
      await a.fetch(A + 'card.ttl', card(A, A));
      await run();
      expect(await statements(b.fetch, B + 'card.ttl')).toEqual([]);
      expect(await (await b.fetch(B + 'card.ttl')).text()).toContain('nick');
    });
  });

  it('notices a write that slips in right after its own, when PUT returns no ETag', async () => {
    const { a, b, run } = await pods();
    let slipped = false;
    const likeCss: Fetch = async (input, init) => {
      const request = new Request(input as RequestInfo, init);
      const response = await b.fetch(request);
      if (request.method !== 'PUT') return response;
      if (request.url === B + 'x.txt' && !slipped) {
        slipped = true;
        await b.fetch(B + 'x.txt', text('someone else'));
      }
      const headers = new Headers(response.headers);
      headers.delete('etag');
      return new Response(null, { status: response.status, headers });
    };
    await a.fetch(A + 'x.txt', text('mine'));
    await run({ b: { fetch: likeCss, root: B } });
    await run({ b: { fetch: likeCss, root: B } });
    const snap = await expectConverged(a.fetch, b.fetch);
    expect(Object.values(snap)).toContain('someone else');
  });

  it('works with a server that sends no ETags', async () => {
    const { a, b, run } = await pods();
    // Last-Modified has one-second resolution, so give each version its own second.
    let tick = 0;
    const seen = new Map<string, [string, string]>();
    const noEtag: Fetch = async (input, init) => {
      const response = await b.fetch(input, init);
      const headers = new Headers(response.headers);
      const etag = headers.get('etag');
      headers.delete('etag');
      const url = new Request(input as RequestInfo, init).url;
      if (etag) {
        if (seen.get(url)?.[0] !== etag) seen.set(url, [etag, new Date(Date.UTC(2027, 0, 1, 0, 0, tick++)).toUTCString()]);
        headers.set('last-modified', seen.get(url)![1]);
      }
      return new Response(response.status === 204 ? null : response.body, { status: response.status, headers });
    };
    const side = { b: { fetch: noEtag, root: B } };
    await a.fetch(A + 'x.txt', text('1'));
    await run(side);
    expect((await run(side)).changed).toBe(0);
    await a.fetch(A + 'x.txt', text('2'));
    expect((await run(side)).failed).toBe(0);
    expect(await (await b.fetch(B + 'x.txt')).text()).toBe('2');
    await b.fetch(B + 'x.txt', text('3'));
    expect((await run(side)).failed).toBe(0);
    expect(await (await a.fetch(A + 'x.txt')).text()).toBe('3');
  });

  it.each([42, 7, 1234, 99, 2026, 31337])('converges under random concurrent edits (seed %i)', async (initial) => {
    const { a, b, run } = await pods();
    let seed = initial;
    // Bob's server clock runs ahead or behind by a random offset each round.
    let skew = 0;
    const skewed: Fetch = async (input, init) => {
      const response = await b.fetch(input, init);
      const lm = response.headers.get('last-modified');
      if (!lm || !skew) return response;
      const headers = new Headers(response.headers);
      headers.set('last-modified', new Date(Date.parse(lm) + skew).toUTCString());
      return new Response(response.status === 204 || response.status === 304 ? null : response.body, { status: response.status, headers });
    };
    // mulberry32
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * n) | 0;
    };
    const docs = ['d1.ttl', 'd2.ttl', 'sub/d3.ttl', 'f.txt'];
    const props = ['http://ex/a', 'http://ex/b', 'http://ex/c'];
    const edit = async (pod: ZerothPod, root: string, tag: string) => {
      const doc = docs[rand(docs.length)];
      if (doc.endsWith('.txt')) {
        if (rand(4) === 0) await pod.fetch(root + doc, { method: 'DELETE' });
        else await pod.fetch(root + doc, text(`${tag}-${rand(1000)}`));
        return;
      }
      const current = await pod.fetch(root + doc);
      const quads = current.ok ? readCrdt(parse(await current.text(), root + doc)).data : [];
      const subjects = ['#s1', '#s2'];
      const lines = quads
        .filter((q) => q.subject.termType === 'NamedNode' && !(q.predicate.value === props[rand(3)] && rand(2) === 0))
        .map((q) => `<${q.subject.value}> <${q.predicate.value}> ${q.object.termType === 'Literal' ? JSON.stringify(q.object.value) : `<${q.object.value}>`} .`);
      lines.push(`<${subjects[rand(2)]}> <${props[rand(3)]}> "${tag}-${rand(1000)}" .`);
      if (current.ok && rand(6) === 0) {
        await pod.fetch(root + doc, { method: 'DELETE' });
        return;
      }
      await pod.fetch(root + doc, turtle(lines.join('\n')));
    };
    const seen: Record<string, number> = {};
    for (let round = 0; round < 15; round++) {
      skew = (rand(3) - 1) * 3600_000;
      for (let i = 0; i < 1 + rand(4); i++) await edit(a, A, `a${round}`);
      for (let i = 0; i < 1 + rand(4); i++) await edit(b, B, `b${round}`);
      const r = await run({ b: { fetch: skewed, root: B } });
      for (const item of r.items) seen[item.action] = (seen[item.action] ?? 0) + 1;
      expect(r.failed, JSON.stringify(r.items.filter((x) => x.action === 'failed'))).toBe(0);
      await expectConverged(a.fetch, b.fetch);
      const quiet = await run({ b: { fetch: skewed, root: B } });
      expect(quiet.changed, JSON.stringify(quiet.items.filter((x) => x.action !== 'unchanged'))).toBe(0);
    }
    if (process.env.FUZZ_STATS) console.log(initial, JSON.stringify(seen));
    // The run must exercise the interesting paths, not only one-sided copies.
    expect(seen.merged ?? 0).toBeGreaterThan(0);
    expect((seen['copied-a-to-b'] ?? 0) + (seen['copied-b-to-a'] ?? 0)).toBeGreaterThan(0);
  }, 60_000);
});
