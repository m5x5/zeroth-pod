// Interop against a real Community Solid Server (7.x): export, migrate and sync with an
// authenticated client-credentials session, plus a smoke test of the CLI.
// Skipped when @solid/community-server is not installed.

import { Session } from '@inrupt/solid-client-authn-node';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalNQuads } from '../src/canonical.ts';
import { crawl, type Fetch } from '../src/crawl.ts';
import { exportPod } from '../src/export.ts';
import { pathFor } from '../src/layout.ts';
import { migrate } from '../src/migrate.ts';
import { ZerothPod } from '../src/pod/pod.ts';
import { controllers, parse, rebaseQuads } from '../src/rdf.ts';
import { readCrdt } from '../src/sync/crdt.ts';
import { rehash, syncFolders } from '../src/sync/engine.ts';
import { FileSyncStateStore } from '../src/sync/state.ts';
import { MemoryFileStore } from '../src/storage/memory.ts';
import { NodeFileStore } from '../src/storage/node.ts';
import { cssInstalled, freePort, startCss, type CssServer } from './css-server.ts';
import { openPod, turtle, wasm } from './helpers.ts';

const ZERO = 'https://zeroth.pod/me/';
const ME = ZERO + 'profile/card#me';
const CLI = fileURLToPath(new URL('../cli/zpod.ts', import.meta.url));
const text = (body: string | Uint8Array, type = 'text/plain') => ({ method: 'PUT', headers: { 'content-type': type }, body: body as BodyInit });

describe.skipIf(!cssInstalled)('interop with the Community Solid Server', () => {
  let css: CssServer;
  let session: Session;
  let authFetch: Fetch;
  let credentials: { id: string; secret: string };
  let tmp: string;

  beforeAll(async () => {
    css = await startCss();
    tmp = await mkdtemp(join(tmpdir(), 'zeroth-css-test-'));
    credentials = await css.clientCredentials();
    session = new Session();
    await session.login({ clientId: credentials.id, clientSecret: credentials.secret, oidcIssuer: css.base, tokenType: 'DPoP' });
    expect(session.info.isLoggedIn).toBe(true);
    expect(session.info.webId).toBe(css.webId);
    authFetch = (input, init) => session.fetch(input as RequestInfo, init);
  }, 120_000);

  afterAll(async () => {
    await session?.logout({ logoutType: 'app' }).catch(() => {});
    await css?.stop();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }, 30_000);

  const put = async (url: string, init: RequestInit) => {
    const r = await authFetch(url, init);
    expect(r.ok, `${init.method} ${url}: ${r.status} ${await r.clone().text()}`).toBe(true);
    return r;
  };

  it('exports a CSS pod to files that open as an equal zeroth pod', async () => {
    const pod = css.pod;
    await put(pod + 'notes/a.ttl', turtle(`@prefix s: <https://schema.org/>. <#a> a s:Note; s:text "Hallo"; s:about <${pod}notes/b.ttl#b>; s:author <${css.webId}>.`));
    await put(pod + 'notes/b.ttl', turtle('<#b> <https://schema.org/name> "B" .'));
    await put(pod + 'notes/plain', turtle('<#x> <https://schema.org/name> "no extension" .'));
    await put(pod + 'files/blob.bin', text(new Uint8Array([0, 1, 2, 253, 254, 255]), 'application/octet-stream'));
    await put(pod + 'files/hello.txt', text('hello'));

    const dir = join(tmp, 'export');
    const files = new NodeFileStore(dir);
    const report = await exportPod({ fetch: authFetch, source: pod, target: files });
    expect(report.failed).toEqual([]);
    expect(report.written).toBeGreaterThanOrEqual(8);
    const rewritten: string[] = [];
    const again = await exportPod({ fetch: authFetch, source: pod, target: files, onProgress: (e) => e.action === "written" && rewritten.push(e.url) });
    expect(again.written).toBe(0);
    expect(again.unchanged).toBe(report.written);

    const local = await ZerothPod.open({ wasm: await wasm(), store: new NodeFileStore(dir), baseUrl: ZERO });
    expect(local.lastLoad!.skipped).toEqual([]);
    // The CSS owner becomes the local owner.
    expect(local.config.ownerWebId).toBe(ME);

    let compared = 0;
    for await (const item of crawl(pod, { fetch: authFetch, acls: true })) {
      const urls = [item.url, ...(item.acl ? [item.acl] : [])];
      for (const url of urls) {
        if (url.endsWith('/')) continue;
        const path = pathFor(pod, url)!;
        const [remote, mine] = await Promise.all([authFetch(url, { headers: { accept: 'text/turtle;q=1, */*;q=0.5' } }), local.fetch(ZERO + path)]);
        if (remote.status === 404) continue;
        expect(mine.status, path).toBe(200);
        const type = remote.headers.get('content-type') ?? '';
        if (type.includes('turtle')) {
          const expected = await canonicalNQuads(rebaseQuads(parse(await remote.text(), url), [[pod, ZERO]]));
          expect(await canonicalNQuads(parse(await mine.text(), ZERO + path)), path).toBe(expected);
        } else {
          expect(new Uint8Array(await mine.arrayBuffer()), path).toEqual(new Uint8Array(await remote.arrayBuffer()));
        }
        compared++;
      }
    }
    expect(compared).toBeGreaterThanOrEqual(8);
    expect(await (await local.fetch(ZERO + 'notes/a.ttl')).text()).toContain(`<${ZERO}notes/b.ttl#b>`);
    local.close();
  });

  it('migrates a zeroth pod into a folder of the CSS pod', async () => {
    const source = await openPod(new MemoryFileStore(), ZERO);
    await source.fetch(ZERO + 'notes/today.ttl', turtle(`@prefix schema: <https://schema.org/>.
<#it> a schema:NoteDigitalDocument; schema:text "Buy milk"; schema:about <../contacts/bob#this>; schema:author <${ME}>.`));
    await source.fetch(ZERO + 'contacts/bob', turtle('<#this> <http://xmlns.com/foaf/0.1/name> "Bob" ; <http://xmlns.com/foaf/0.1/knows> [ <http://xmlns.com/foaf/0.1/name> "Carol" ] .'));
    await source.fetch(ZERO + 'photos/cat.png', text(new Uint8Array([137, 80, 78, 71, 1, 2, 3, 250]), 'image/png'));
    await source.fetch(ZERO + 'docs/readme.md', text('# Readme', 'text/markdown'));
    await source.fetch(ZERO + 'shared/.acl', turtle(`@prefix acl: <http://www.w3.org/ns/auth/acl#>. @prefix foaf: <http://xmlns.com/foaf/0.1/>.
<#owner> a acl:Authorization; acl:agent <${ME}>; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read, acl:Write, acl:Control.
<#public> a acl:Authorization; acl:agentClass foaf:Agent; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read.`));
    await source.fetch(ZERO + 'shared/hello.txt', text('hello'));

    const rootAclBefore = await (await authFetch(css.pod + '.acl')).text();
    const target = css.pod + 'imported/';
    const report = await migrate({
      from: { fetch: source.fetch, root: ZERO },
      to: { fetch: authFetch, root: target },
      webIds: { [ME]: css.webId },
      targetOwner: css.webId,
    });
    const failed = report.items.filter((i) => i.status === 'failed');
    expect(failed, JSON.stringify(failed)).toEqual([]);
    expect(report.copied).toBeGreaterThanOrEqual(9);
    expect(report.verified).toBe(report.copied);

    // Links point into the new folder, the WebID is the CSS one.
    const today = await (await authFetch(target + 'notes/today.ttl')).text();
    expect(today).toContain(`<${target}contacts/bob#this>`);
    expect(today).toContain(`<${css.webId}>`);
    expect(today).not.toContain('zeroth.pod');
    expect(new Uint8Array(await (await authFetch(target + 'photos/cat.png')).arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71, 1, 2, 3, 250]));
    expect((await authFetch(target + 'contacts/bob')).headers.get('content-type')).toContain('text/turtle');

    // The pod's root ACL is untouched; the copied ACLs give the CSS user control.
    expect(await (await authFetch(css.pod + '.acl')).text()).toBe(rootAclBefore);
    const importedAcl = await (await authFetch(target + '.acl')).text();
    expect(controllers(importedAcl, target + '.acl', target)).toContain(css.webId);
    expect(controllers(await (await authFetch(target + 'shared/.acl')).text(), target + 'shared/.acl', target + 'shared/')).toContain(css.webId);

    // The CSS user can still read and write everything that was migrated.
    expect((await authFetch(target + 'notes/today.ttl')).status).toBe(200);
    await put(target + 'notes/new.txt', text('written after the move'));
    await put(target + 'shared/new.txt', text('shared write'));
    const wac = (await authFetch(target + 'shared/hello.txt', { method: 'HEAD' })).headers.get('wac-allow') ?? '';
    expect(wac).toMatch(/user="[^"]*control/);

    // Anonymous access matches the copied ACLs.
    expect((await fetch(target + 'shared/hello.txt')).status).toBe(200);
    expect((await fetch(target + 'shared/new.txt')).status).toBe(200);
    expect((await fetch(target + 'profile/card')).status).toBe(200);
    expect((await fetch(target + 'notes/today.ttl')).status).toBe(401);
    expect((await fetch(target + 'photos/cat.png')).status).toBe(401);
    expect((await fetch(target + 'shared/hello.txt', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' })).status).toBe(401);

    // A second run finds everything in place.
    const second = await migrate({ from: { fetch: source.fetch, root: ZERO }, to: { fetch: authFetch, root: target }, webIds: { [ME]: css.webId }, targetOwner: css.webId });
    expect(second.items.filter((i) => i.status === 'failed')).toEqual([]);
    expect(second.copied).toBe(0);
    source.close();
  });

  it('replaces and deletes only what nobody changed in between', async () => {
    const source = css.pod + 'race/';
    const zero = await openPod(new MemoryFileStore(), ZERO);
    const blob = (n: number) => text(new Uint8Array([n]), 'application/octet-stream');
    const own = (folder: string) => turtle(`@prefix acl: <http://www.w3.org/ns/auth/acl#>.
<#o> a acl:Authorization; acl:agent <${css.webId}>; acl:accessTo <${folder}>; acl:default <${folder}>; acl:mode acl:Read, acl:Write, acl:Control.`);
    /** Calls `before` once, right before the first matching request. */
    const interrupt = (method: string, end: string, before: () => Promise<unknown>): Fetch => {
      let done = false;
      return async (i, n) => {
        if (!done && n?.method === method && String(i).endsWith(end)) {
          done = true;
          await before();
        }
        return authFetch(i, n);
      };
    };

    // From CSS: a public folder with private ones in it. Somebody adds a file while the originals are deleted.
    const open = own(source);
    await put(source + 'pub.txt', text('public'));
    await put(source + '.acl', { ...open, body: open.body + ` <#p> a <http://www.w3.org/ns/auth/acl#Authorization>; <http://www.w3.org/ns/auth/acl#agentClass> <http://xmlns.com/foaf/0.1/Agent>; <http://www.w3.org/ns/auth/acl#accessTo> <${source}>; <http://www.w3.org/ns/auth/acl#default> <${source}>; <http://www.w3.org/ns/auth/acl#mode> <http://www.w3.org/ns/auth/acl#Read>.` });
    for (const folder of ['private/', 'other/']) {
      await put(source + folder + 'data.bin', blob(1));
      await put(source + folder + '.acl', own(source + folder));
    }
    const moved = await migrate({
      from: { fetch: interrupt('DELETE', 'private/', () => put(source + 'private/new.txt', text('new and private'))), root: source },
      to: { fetch: zero.fetch, root: ZERO + 'race/' },
      webIds: { [css.webId]: ME },
      targetOwner: ME,
      deleteSource: true,
    });
    expect(moved.failed, JSON.stringify(moved.items)).toBe(0);
    expect(moved.keptInSource).toEqual(['private/']);
    expect((await authFetch(source + 'private/new.txt')).status).toBe(200);
    expect((await fetch(source + 'private/new.txt')).status).toBe(401);
    for (const gone of ['pub.txt', 'private/data.bin', 'other/', 'other/.acl']) expect((await authFetch(source + gone)).status, gone).toBe(404);

    // To CSS, replacing: an edit in between is kept, everything else is replaced.
    const target = css.pod + 'replaced/';
    for (const f of ['private/data.bin', 'other/data.bin']) await put(target + f, blob(2));
    const replaced = await migrate({
      from: { fetch: zero.fetch, root: ZERO + 'race/' },
      to: { fetch: interrupt('PUT', 'private/data.bin', () => put(target + 'private/data.bin', blob(3))), root: target },
      webIds: { [ME]: css.webId },
      targetOwner: css.webId,
      conflicts: 'overwrite',
    });
    expect(replaced.items.filter((i) => i.status === 'failed').map((i) => i.path)).toEqual(['private/data.bin']);
    const byte = async (f: string) => new Uint8Array(await (await authFetch(target + f)).arrayBuffer())[0];
    expect([await byte('private/data.bin'), await byte('other/data.bin')]).toEqual([3, 1]);
    zero.close();
  }, 60_000);

  it('syncs a zeroth pod folder with a CSS folder both ways', async () => {
    const A = ZERO + 'shared/';
    const B = css.pod + 'mirror/';
    const a = await openPod(new MemoryFileStore(), ZERO);
    const stateDir = join(tmp, 'sync-state');
    const state = new FileSyncStateStore(new NodeFileStore(stateDir), ['ab']);
    const run = async () => {
      const r = await syncFolders({ a: { fetch: a.fetch, root: A }, b: { fetch: authFetch, root: B }, state });
      expect(r.failed, JSON.stringify(r.items.filter((i) => i.action === 'failed'))).toBe(0);
      return r;
    };
    const action = (r: Awaited<ReturnType<typeof run>>, path: string) => r.items.find((i) => i.path === path)?.action;
    const snapshot = async (fetch: Fetch, root: string) => {
      const out: Record<string, string> = {};
      for await (const item of crawl(root, { fetch, acls: false })) {
        const path = pathFor(root, item.url)!;
        if (path === '') continue;
        if (item.container) {
          out[path] = 'container';
          continue;
        }
        const r = await fetch(item.url, { headers: { accept: 'text/turtle;q=1, */*;q=0.5' } });
        const body = await r.text();
        if ((r.headers.get('content-type') ?? '').includes('turtle')) {
          out[path] = await canonicalNQuads(await rehash(rebaseQuads(parse(body, item.url), [[root, A]]), A + path));
        } else out[path] = body;
      }
      return out;
    };
    const converged = async () => {
      const [sa, sb] = await Promise.all([snapshot(a.fetch, A), snapshot(authFetch, B)]);
      expect(sb).toEqual(sa);
      return sa;
    };

    // Initial copy both ways (B does not exist yet on CSS: it is created).
    await a.fetch(A + 'recipe.ttl', turtle(`@prefix s: <https://schema.org/>. <#it> a s:Recipe; s:name "Ramen"; s:recipeIngredient "Noodles"; s:isPartOf <${A}>.`));
    await a.fetch(A + 'sub/deep.txt', text('deep'));
    await a.fetch(A + 'gone.txt', text('to be deleted'));
    await a.fetch(A + 'bin/data.bin', text(new Uint8Array([1, 2, 3]), 'application/octet-stream'));
    const first = await run();
    expect(action(first, 'recipe.ttl')).toBe('copied-a-to-b');
    expect(action(first, 'sub/')).toBe('created-container');
    await put(B + 'from-css.txt', text('made on CSS'));
    const second = await run();
    expect(action(second, 'from-css.txt')).toBe('copied-b-to-a');
    expect(await (await a.fetch(A + 'from-css.txt')).text()).toBe('made on CSS');
    expect(await (await authFetch(B + 'recipe.ttl')).text()).toContain(`<${B}>`);
    await converged();
    expect((await run()).changed).toBe(0);

    // One-sided edits, both ways.
    await a.fetch(A + 'sub/deep.txt', text('deep, edited on a'));
    let r = await run();
    expect(action(r, 'sub/deep.txt')).toBe('copied-a-to-b');
    expect(await (await authFetch(B + 'sub/deep.txt')).text()).toBe('deep, edited on a');
    await put(B + 'from-css.txt', text('edited on CSS'));
    // CSS ETags of types with a '-' never match strictly; conditional writes must still work.
    await put(B + 'bin/data.bin', text(new Uint8Array([4, 5, 6]), 'application/octet-stream'));
    r = await run();
    expect(action(r, 'from-css.txt')).toBe('copied-b-to-a');
    expect(await (await a.fetch(A + 'from-css.txt')).text()).toBe('edited on CSS');
    expect(action(r, 'bin/data.bin')).toBe('copied-b-to-a');
    expect(new Uint8Array(await (await a.fetch(A + 'bin/data.bin')).arrayBuffer())).toEqual(new Uint8Array([4, 5, 6]));
    await a.fetch(A + 'bin/data.bin', text(new Uint8Array([7, 8]), 'application/octet-stream'));
    r = await run();
    expect(action(r, 'bin/data.bin')).toBe('copied-a-to-b');
    expect(new Uint8Array(await (await authFetch(B + 'bin/data.bin')).arrayBuffer())).toEqual(new Uint8Array([7, 8]));
    await converged();

    // A concurrent edit of different properties is merged with CRDT operations.
    await a.fetch(A + 'recipe.ttl', turtle(`@prefix s: <https://schema.org/>. <#it> a s:Recipe; s:name "Tonkotsu Ramen"; s:recipeIngredient "Noodles"; s:isPartOf <${A}>.`));
    await put(B + 'recipe.ttl', turtle(`@prefix s: <https://schema.org/>. <#it> a s:Recipe; s:name "Ramen"; s:recipeIngredient "Noodles", "Tare"; s:isPartOf <${B}>.`));
    r = await run();
    expect(action(r, 'recipe.ttl')).toBe('merged');
    for (const [fetch, url] of [[a.fetch, A + 'recipe.ttl'], [authFetch, B + 'recipe.ttl']] as const) {
      const doc = await (await fetch(url)).text();
      const data = readCrdt(parse(doc, url)).data.map((q) => q.object.value);
      expect(data).toContain('Tonkotsu Ramen');
      expect(data).toContain('Tare');
      expect(data).not.toContain('Ramen');
    }
    await converged();

    // Deletions propagate (a file deleted on CSS, a file deleted locally).
    await a.fetch(A + 'gone.txt', { method: 'DELETE' });
    await put(B + 'sub/deep.txt', { method: 'DELETE' });
    r = await run();
    expect(action(r, 'gone.txt')).toBe('deleted-on-b');
    expect(action(r, 'sub/deep.txt')).toBe('deleted-on-a');
    expect((await authFetch(B + 'gone.txt')).status).toBe(404);
    expect((await a.fetch(A + 'sub/deep.txt')).status).toBe(404);
    await converged();

    // Nothing left to do.
    const quiet = await run();
    expect(quiet.changed, JSON.stringify(quiet.items.filter((i) => i.action !== 'unchanged'))).toBe(0);
    a.close();
  }, 60_000);

  describe('CLI', () => {
    const cli = (args: string[], env: Record<string, string> = {}) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        execFile(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, timeout: 60_000 }, (error, stdout, stderr) => {
          resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
        });
      });
    const creds = () => ({ ZPOD_CLIENT_ID: credentials.id, ZPOD_CLIENT_SECRET: credentials.secret, ZPOD_OIDC_ISSUER: css.base });

    it('exports a CSS pod with client credentials', async () => {
      await put(css.pod + 'cli/note.ttl', turtle('<#n> <https://schema.org/text> "cli" .'));
      const dir = join(tmp, 'cli-export');
      const out = await cli(['export', css.pod, dir], creds());
      expect(out.code, out.stderr + out.stdout).toBe(0);
      expect(out.stdout).toMatch(/^Exported .* files written/m);
      expect(await readFile(join(dir, 'cli', 'note.ttl'), 'utf8')).toContain('"cli"');
      // Anonymous: the private folders are reported as failures, exit status 1.
      const anon = await cli(['export', css.pod, join(tmp, 'cli-anon'), '--no-acls']);
      expect(anon.code).toBe(1);
      expect(anon.stdout).toContain('401');
      const usage = await cli(['export', css.pod]);
      expect(usage.code).toBe(2);
    });

    it('plans a migration from a local folder into CSS with --dry-run', async () => {
      const dir = join(tmp, 'cli-local');
      const pod = await ZerothPod.open({ wasm: await wasm(), store: new NodeFileStore(dir), baseUrl: ZERO });
      await pod.fetch(ZERO + 'notes/x.ttl', turtle(`<#x> <https://schema.org/author> <${ME}> .`));
      await pod.fetch(ZERO, { method: 'HEAD' });
      pod.close();
      const out = await cli(['migrate', dir, css.pod + 'cli-migrated/', '--dry-run'], creds());
      expect(out.code, out.stderr + out.stdout).toBe(0);
      expect(out.stdout).toContain('would copy notes/x.ttl');
      expect(out.stdout).toMatch(/Dry run: \d+ resources would be copied/);
      expect((await authFetch(css.pod + 'cli-migrated/')).status).toBe(404);
      // And for real, with the CSS user as the owner of the copy.
      const real = await cli(['migrate', dir, css.pod + 'cli-migrated/', '--json'], creds());
      expect(real.code, real.stderr + real.stdout).toBe(0);
      expect(JSON.parse(real.stdout).failed).toBe(0);
      expect(await (await authFetch(css.pod + 'cli-migrated/notes/x.ttl')).text()).toContain(`<${css.webId}>`);
    });

    it('syncs a local folder with CSS', async () => {
      const dir = join(tmp, 'cli-sync');
      const state = join(tmp, 'cli-sync-state');
      const first = await cli(['sync', dir, css.pod + 'cli-sync/', '--state', state], creds());
      expect(first.code, first.stderr + first.stdout).toBe(0);
      const second = await cli(['sync', dir, css.pod + 'cli-sync/', '--state', state], creds());
      expect(second.code).toBe(0);
      expect(second.stdout).toContain('Synced: no changes');
      // The seeded profile of the local pod made it to CSS.
      expect((await authFetch(css.pod + 'cli-sync/profile/card')).status).toBe(200);
    });

    it('serves a folder over HTTP', async () => {
      const dir = join(tmp, 'export');
      const port = await freePort();
      const child = spawn(process.execPath, [CLI, 'serve', dir, '--port', String(port), '--quiet'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      const exited = new Promise((r) => child.once('exit', r));
      try {
        const base = `http://localhost:${port}/me/`;
        for (let i = 0; i < 100 && !stdout.includes('Serving'); i++) await new Promise((r) => setTimeout(r, 100));
        expect(stdout).toContain(`Serving ${dir} at ${base}`);
        const note = await fetch(`http://127.0.0.1:${port}/me/notes/a.ttl`, { headers: { origin: 'http://app.localhost' } });
        expect(note.status).toBe(200);
        expect(note.headers.get('access-control-allow-origin')).toBe('http://app.localhost');
        expect(note.headers.get('access-control-expose-headers')).toMatch(/Link.*ETag|ETag.*Link/);
        expect(await note.text()).toContain(`<${base}notes/b.ttl#b>`);
        const preflight = await fetch(`http://127.0.0.1:${port}/me/notes/new.txt`, {
          method: 'OPTIONS',
          headers: { origin: 'http://app.localhost', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' },
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get('access-control-allow-methods')).toContain('PUT');
        const created = await fetch(`http://127.0.0.1:${port}/me/notes/new.txt`, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'served' });
        expect(created.ok).toBe(true);
        expect(await readFile(join(dir, 'notes', 'new.txt'), 'utf8')).toBe('served');
      } finally {
        child.kill('SIGINT');
        await exited;
      }
    });
  });
});
