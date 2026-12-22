import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { droppedShare, offer, receive, type HandoffStatus, type Prover } from '../src/handoff.ts';
import { openPod, turtle } from './helpers.ts';

// A stand-in for Pod Archive that follows the loopback API in its DESIGN.md.
let server: Server, archive: string, state: string, received: Map<string, { body: string; headers: Record<string, unknown> }>, calls: string[], share: Record<string, [string, string]>;

const vectors = JSON.parse(readFileSync(new URL('./fixtures/pod-archive-proof.json', import.meta.url), 'utf8'));
const mac = (key: string, fields: string[]) => createHmac('sha256', Buffer.from(key, 'hex')).update(fields.join('\n')).digest('hex');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
let serverKey: string, claimKey: string | undefined, listing: string;
const prover: Prover = { nonce: async () => randomBytes(32).toString('hex'), prove: async (fields, proof) => mac(vectors.key, fields) === proof };

beforeEach(async () => {
  serverKey = vectors.key;
  claimKey = undefined;
  listing = '';
  state = 'waiting';
  received = new Map();
  calls = [];
  share = {};
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    const path = req.url!;
    calls.push(`${req.method} ${path}`);
    const send = (status: number, text = '', headers = {}) => res.writeHead(status, headers).end(req.method === 'HEAD' ? '' : text);
    const [plain, query] = path.split('?nonce=');
    const port = String((server.address() as { port: number }).port);
    if (path === '/hello') return send(200, JSON.stringify({ proof: mac(serverKey, ['pod-archive/1', 'hello', port, JSON.parse(body).nonce]) }));
    if (plain === '/offer/t' && query) return send(200, JSON.stringify({ state, proof: mac(claimKey ?? serverKey, ['pod-archive/1', 'offer', port, 't', state, A + 'n/', query]) }));
    if (plain === '/manifest/s' && !listing) return send(500, '{"error":"damaged","paths":["a%20b.txt"]}');
    if (plain === '/manifest/s') return send(200, listing, { 'x-archive-proof': mac(serverKey, ['pod-archive/1', 'out', port, 's', sha(listing), query]) });
    if (path === '/offer') return send(201, '{"token":"t"}');
    if (path === '/offer/t') return send(200, JSON.stringify({ state }));
    if (path === '/in/t/finish') return send(JSON.parse(body).documents === received.size ? 200 : 409, '{}');
    if (path === '/in/t/abort') return send(200);
    if (path.startsWith('/in/t/')) return received.set(path.slice(6), { body, headers: req.headers }), send(201);
    const hit = share[path];
    return hit ? send(200, hit[1], { 'content-type': hit[0], etag: '"x"', 'x-archive-name': 'my%20notes' }) : send(404);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  archive = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(() => new Promise((r) => server.close(r)));

const A = 'https://a.example/me/';
async function filled() {
  const pod = await openPod(undefined, A);
  await pod.fetch(A + 'n/a.ttl', turtle('<#a> <http://ex/p> "1" .'));
  await pod.fetch(A + 'n/deep/b.txt', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'b' });
  await pod.fetch(A + 'n/a.ttl.acl', turtle(`@prefix acl: <http://www.w3.org/ns/auth/acl#>. <#o> a acl:Authorization; acl:agent <${pod.config.ownerWebId}>; acl:accessTo <a.ttl>; acl:mode acl:Read, acl:Write, acl:Control .`));
  return pod;
}

it('uploads a folder with its access rules after the drop was accepted', async () => {
  const pod = await filled();
  const statuses: HandoffStatus[] = [];
  setTimeout(() => (state = 'accepted'), 300);
  await offer(A + 'n/', 'n', pod.fetch, Promise.resolve(), { archive, onStatus: (s) => statuses.push(s) });
  expect([...received.keys()].sort()).toEqual(['a.ttl', 'a.ttl.acl', 'deep/b.txt']);
  expect(received.get('a.ttl')!.headers['x-source-etag']).toBe((await pod.fetch(A + 'n/a.ttl')).headers.get('etag'));
  expect(received.get('a.ttl.acl')!.headers['x-acl']).toBe('1');
  expect(statuses.at(-1)).toEqual({ state: 'sent', documents: 3 });
});

it('sends nothing when the URL was dropped elsewhere or the archive is not running', async () => {
  const pod = await filled();
  await offer(A + 'n/', 'n', pod.fetch, Promise.resolve(), { archive, patience: 300 });
  expect(received.size).toBe(0);
  await offer(A + 'n/', 'n', pod.fetch, Promise.resolve(), { archive: 'http://127.0.0.1:1' });
});

it('aborts instead of leaving an incomplete archive', async () => {
  const pod = await filled();
  state = 'accepted';
  const statuses: HandoffStatus[] = [];
  const broken: typeof pod.fetch = async (i, n) => (new Request(i as RequestInfo, n).url.endsWith('deep/') ? new Response('', { status: 503 }) : pod.fetch(i, n));
  await offer(A + 'n/', 'n', broken, Promise.resolve(), { archive, onStatus: (s) => statuses.push(s) });
  expect(statuses.at(-1)?.state).toBe('failed');
  expect(calls).toContain('POST /in/t/abort');
  expect(calls).not.toContain('POST /in/t/finish');
});

it('brings back a whole item and a single document', async () => {
  const pod = await filled();
  const root = `${archive}/out/s/`;
  share['/out/s/'] = ['text/turtle', `<${root}> <http://www.w3.org/ns/ldp#contains> <${root}one.ttl>, <${root}two.txt> .`];
  share['/out/s/one.ttl'] = ['text/turtle', `<${root}one.ttl#x> <http://ex/see> <${root}two.txt> .`];
  share['/out/s/two.txt'] = ['text/plain', 'two'];
  const all = await receive(root, A, pod.fetch);
  expect(all).toMatchObject({ copied: 2, failed: 0, verified: 2 });
  expect(await (await pod.fetch(A + 'my%20notes/one.ttl')).text()).toContain('my%20notes/two.txt');
  const one = await receive(root + 'two.txt', A + 'n/', pod.fetch);
  expect(one).toMatchObject({ copied: 1, failed: 0 });
  expect(await (await pod.fetch(A + 'n/two.txt')).text()).toBe('two');
  expect((await pod.fetch(A + 'n/one.ttl')).status).toBe(404);
});

it('sends the access rules of a single document too', async () => {
  const pod = await filled();
  state = 'accepted';
  await offer(A + 'n/a.ttl', 'a', pod.fetch, Promise.resolve(), { archive });
  expect([...received.keys()].sort()).toEqual(['', '.acl']);
  expect(received.get('.acl')!.headers['x-acl']).toBe('1');
});

it('stops when the drag fails early or the caller cancels', async () => {
  const pod = await filled();
  state = 'accepted';
  await offer(A + 'n/', 'n', pod.fetch, Promise.reject(new Error('no drag')), { archive });
  expect(received.size).toBe(0);
  const stop = new AbortController();
  const statuses: HandoffStatus[] = [];
  await offer(A + 'n/', 'n', pod.fetch, Promise.resolve(), { archive, signal: stop.signal, onStatus: (s) => { statuses.push(s); stop.abort(); } });
  expect(statuses.at(-1)?.state).toBe('failed');
  expect(calls).toContain('POST /in/t/abort');
  expect(calls).not.toContain('POST /in/t/finish');
  await expect(receive(`${archive}/out/s/`, A, pod.fetch, { signal: stop.signal })).rejects.toThrow();
});

it('takes only real share addresses from a drop', () => {
  const drop = (text: string) => droppedShare({ getData: (t: string) => (t === 'text/uri-list' ? text : '') } as DataTransfer, archive);
  expect(drop(`# comment\r\n${archive}/out/s/`)).toBe(`${archive}/out/s/`);
  expect(drop(`${archive}/out/../offer`)).toBeUndefined();
  expect(drop('https://a.example/out/s/')).toBeUndefined();
});

describe('proof of identity', () => {
  it('matches the shared test vectors', () => {
    for (const { name, fields, proof } of vectors.valid) expect(mac(vectors.key, fields), name).toBe(proof);
    expect(sha(vectors.manifest.body)).toBe(vectors.manifest.sha256);
  });

  it('tells a stranger on the port nothing, not even the address', async () => {
    const pod = await filled();
    serverKey = 'ff'.repeat(32);
    state = 'accepted';
    await offer(A + 'n/', 'n', pod.fetch, Promise.resolve(), { archive, prover });
    expect(calls).toEqual(['POST /hello']);
  });

  it('sends files only when the drop itself is proven', async () => {
    const pod = await filled();
    state = 'accepted';
    claimKey = 'ff'.repeat(32);
    await offer(A + 'n/', 'n', pod.fetch, Promise.resolve(), { archive, prover });
    expect(received.size).toBe(0);
    claimKey = undefined;
    await offer(A + 'n/', 'n', pod.fetch, Promise.resolve(), { archive, prover });
    expect(received.size).toBe(3);
  });

  it('sends nothing when the person says no', async () => {
    const pod = await filled();
    state = 'accepted';
    await offer(A + 'n/', 'n', pod.fetch, Promise.resolve(), { archive, approve: async () => false });
    expect(received.size).toBe(0);
    expect(calls).toContain('POST /in/t/abort');
  });

  it('takes from a share only what the proven list names', async () => {
    const pod = await filled();
    const root = `${archive}/out/s/`;
    const files: Record<string, string> = { 'one.txt': 'one', 'two.txt': 'two' };
    share['/out/s/'] = ['text/turtle', `<${root}> <http://www.w3.org/ns/ldp#contains> <${root}one.txt>, <${root}two.txt> .`];
    for (const [name, body] of Object.entries(files)) share['/out/s/' + name] = ['text/plain', body];
    listing = JSON.stringify({ documents: Object.entries(files).map(([path, body]) => ({ path, size: body.length, sha256: sha(body) })) });
    expect(await receive(root, A + 'good/', pod.fetch, { prover })).toMatchObject({ copied: 2, failed: 0, rules: 'unknown' });

    share['/out/s/two.txt'] = ['text/plain', 'bad'];
    const changed = await receive(root, A + 'changed/', pod.fetch, { prover });
    expect(changed.copied).toBe(1);
    expect(changed.failed).toBeGreaterThan(0);

    share['/out/s/'] = ['text/turtle', `<${root}> <http://www.w3.org/ns/ldp#contains> <${root}one.txt> .`];
    const hidden = await receive(root, A + 'hidden/', pod.fetch, { prover });
    expect(hidden.items.filter((i) => i.status === 'failed').map((i) => i.path)).toEqual(['two.txt']);

    serverKey = 'ff'.repeat(32);
    await expect(receive(root, A + 'false/', pod.fetch, { prover })).rejects.toThrow('does not come from');
    expect((await pod.fetch(A + 'false/')).status).toBe(404);
  });

  it('names damaged files, and reports what a share leaves out', async () => {
    const pod = await filled();
    const root = `${archive}/out/s/`;
    await expect(receive(root, A + 'd/', pod.fetch, { prover })).rejects.toMatchObject({ paths: ['a%20b.txt'] });
    share['/out/s/'] = ['text/turtle', `<${root}> <http://www.w3.org/ns/ldp#contains> <${root}one.txt> .`];
    share['/out/s/one.txt'] = ['text/plain', 'one'];
    listing = JSON.stringify({ documents: [{ path: 'one.txt', size: 3, sha256: sha('one') }], missing: ['a%20b.txt'], rules: 'inherited', rulesUnknown: ['one.txt'] });
    const report = await receive(root, A + 'd/', pod.fetch, { prover });
    expect(report).toMatchObject({ copied: 1, failed: 1, rules: 'inherited', rulesUnknown: ['one.txt'] });
    expect(report.items.find((i) => i.status === 'failed')).toMatchObject({ path: 'a%20b.txt', error: 'it is damaged in the archive' });
  });
});
