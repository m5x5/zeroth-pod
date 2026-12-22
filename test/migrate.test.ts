import { describe, expect, it } from 'vitest';
import { exportPod } from '../src/export.ts';
import { migrate, type MigrationJournal } from '../src/migrate.ts';
import { ZerothPod } from '../src/pod/pod.ts';
import { controllers } from '../src/rdf.ts';
import { MemoryFileStore } from '../src/storage/memory.ts';
import { walk } from '../src/storage/types.ts';
import { openPod, turtle, wasm } from './helpers.ts';

const ZERO = 'https://zeroth.pod/me/';
const ME = ZERO + 'profile/card#me';
const ALICE_POD = 'https://alice.example/alice/';
const ALICE = ALICE_POD + 'profile/card#me';

async function populated() {
  const pod = await openPod(new MemoryFileStore(), ZERO);
  await pod.fetch(ZERO + 'notes/today.ttl', turtle(`@prefix schema: <https://schema.org/>.
<#it> a schema:NoteDigitalDocument; schema:text "Buy milk"; schema:about <../contacts/bob#this>; schema:author <${ME}>.`));
  await pod.fetch(ZERO + 'contacts/bob', turtle('<#this> <http://xmlns.com/foaf/0.1/name> "Bob" ; <http://xmlns.com/foaf/0.1/knows> [ <http://xmlns.com/foaf/0.1/name> "Carol" ] .'));
  await pod.fetch(ZERO + 'photos/cat.png', { method: 'PUT', headers: { 'content-type': 'image/png' }, body: new Uint8Array([1, 2, 3, 250, 251]) });
  await pod.fetch(ZERO + 'docs/readme.md', { method: 'PUT', headers: { 'content-type': 'text/markdown' }, body: '# Readme\nSee ' + ZERO + 'notes/today.ttl' });
  await pod.fetch(ZERO + 'shared/.acl', turtle(`@prefix acl: <http://www.w3.org/ns/auth/acl#>. @prefix foaf: <http://xmlns.com/foaf/0.1/>.
<#owner> a acl:Authorization; acl:agent <${ME}>; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read, acl:Write, acl:Control.
<#public> a acl:Authorization; acl:agentClass foaf:Agent; acl:accessTo <./>; acl:default <./>; acl:mode acl:Read.`));
  await pod.fetch(ZERO + 'shared/hello.txt', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'hello' });
  return pod;
}

async function alicePod() {
  return ZerothPod.open({ wasm: await wasm(), store: new MemoryFileStore(), baseUrl: ALICE_POD, ownerWebId: ALICE });
}

describe('exportPod', () => {
  it('exports a pod to files that open as an identical pod, incrementally', async () => {
    const source = await populated();
    const target = new MemoryFileStore();
    const report = await exportPod({ fetch: source.fetch, source: ZERO, target });
    expect(report.failed).toEqual([]);
    expect(report.written).toBeGreaterThanOrEqual(7);
    const names: string[] = [];
    for await (const f of walk(target)) names.push([...f.dirs, f.name].join('/'));
    expect(names).toEqual(expect.arrayContaining(['.acl', 'notes/today.ttl', 'contacts/bob$.ttl', 'photos/cat.png', 'docs/readme.md', 'shared/.acl', 'shared/hello.txt', 'profile/card$.ttl', 'profile/card.acl', '.zeroth/export.json']));

    const copy = await ZerothPod.open({ wasm: await wasm(), store: target, baseUrl: ZERO });
    expect(copy.config.ownerWebId).toBe(ME);
    expect(copy.lastLoad!.skipped).toEqual([]);
    for (const path of ['notes/today.ttl', 'contacts/bob', 'docs/readme.md', 'shared/hello.txt', 'profile/card']) {
      const [a, b] = await Promise.all([source.fetch(ZERO + path), copy.fetch(ZERO + path)]);
      expect(await b.text(), path).toBe(await a.text());
    }
    expect([...new Uint8Array(await (await copy.fetch(ZERO + 'photos/cat.png')).arrayBuffer())]).toEqual([1, 2, 3, 250, 251]);
    expect((await copy.fetch(ZERO + 'shared/hello.txt', { as: null })).status).toBe(200);

    // Second run: nothing changed, nothing downloaded.
    const again = await exportPod({ fetch: source.fetch, source: ZERO, target });
    expect(again.written).toBe(0);
    expect(again.unchanged).toBe(report.written);
    await source.fetch(ZERO + 'docs/readme.md', { method: 'PUT', headers: { 'content-type': 'text/markdown' }, body: 'changed' });
    await source.fetch(ZERO + 'docs/readme.md', { method: 'DELETE' });
    await source.fetch(ZERO + 'docs/new.md', { method: 'PUT', headers: { 'content-type': 'text/markdown' }, body: 'new' });
    const third = await exportPod({ fetch: source.fetch, source: ZERO, target, prune: true });
    expect(third.written).toBe(1);
    expect(third.pruned).toEqual(['docs/readme.md']);
  });

  it('opens an export of another pod under a different base, rebasing its IRIs', async () => {
    const alice = await alicePod();
    await alice.fetch(ALICE_POD + 'notes/a.ttl', turtle(`<#a> <http://ex/link> <${ALICE_POD}notes/b.ttl#b>; <http://ex/owner> <${ALICE}>.`));
    const files = new MemoryFileStore();
    await exportPod({ fetch: alice.fetch, source: ALICE_POD, target: files });
    const local = await ZerothPod.open({ wasm: await wasm(), store: files, baseUrl: ZERO });
    expect(local.config.ownerWebId).toBe(ME);
    const text = await (await local.fetch(ZERO + 'notes/a.ttl')).text();
    expect(text).toContain(`<${ZERO}notes/b.ttl#b>`);
    expect(text).toContain(`<${ME}>`);
    expect(text).not.toContain('alice.example');
    // The files themselves were rewritten for the new base.
    const reopened = await ZerothPod.open({ wasm: await wasm(), store: files });
    expect(await (await reopened.fetch(ZERO + 'notes/a.ttl')).text()).toContain(`<${ZERO}notes/b.ttl#b>`);
  });
});

describe('migrate', () => {
  it('moves the zeroth pod into a folder of another pod, rewriting links and keeping access', async () => {
    const zero = await populated();
    const alice = await alicePod();
    const target = ALICE_POD + 'from-zeroth/';
    const events: string[] = [];
    const report = await migrate({
      from: { fetch: zero.fetch, root: ZERO },
      to: { fetch: alice.fetch, root: target },
      webIds: { [ME]: ALICE },
      targetOwner: ALICE,
      onProgress: (e) => events.push(e.phase),
    });
    expect(report.failed, JSON.stringify(report.items.filter((i) => i.status === 'failed'))).toBe(0);
    expect(report.verified).toBe(report.copied);
    expect(events).toContain('acl');

    const note = await (await alice.fetch(target + 'notes/today.ttl')).text();
    expect(note).toContain(`<${target}contacts/bob#this>`);
    expect(note).toContain(`<${ALICE}>`);
    expect(note).not.toContain('zeroth.pod');
    // Blank nodes survive (verified by canonical comparison).
    expect(await (await alice.fetch(target + 'contacts/bob')).text()).toContain('Carol');
    expect([...new Uint8Array(await (await alice.fetch(target + 'photos/cat.png')).arrayBuffer())]).toEqual([1, 2, 3, 250, 251]);
    // Non-RDF files are copied byte for byte, not rewritten.
    expect(await (await alice.fetch(target + 'docs/readme.md')).text()).toContain(ZERO);
    // ACLs: the copied root ACL becomes the folder's ACL and Alice keeps control.
    const folderAcl = await (await alice.fetch(target + '.acl')).text();
    expect(controllers(folderAcl, target + '.acl', target)).toContain(ALICE);
    expect((await alice.fetch(target + 'shared/hello.txt', { as: null })).status).toBe(200);
    expect((await alice.fetch(target + 'notes/today.ttl', { as: null })).status).toBe(401);
    // Alice's own root ACL is untouched and she can still write everywhere.
    expect((await alice.fetch(ALICE_POD + 'x.txt', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' })).status).toBe(201);
    expect((await alice.fetch(target + 'shared/new.txt', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x' })).status).toBe(201);
  });

  it('migrates into the root of another pod without replacing its root ACL', async () => {
    const zero = await populated();
    const alice = await alicePod();
    const before = await (await alice.fetch(ALICE_POD + '.acl')).text();
    await zero.fetch(ZERO + 'profile/card', turtle(`<#me> a <http://xmlns.com/foaf/0.1/Person>; <http://xmlns.com/foaf/0.1/name> "Zero".`));
    const report = await migrate({ from: { fetch: zero.fetch, root: ZERO }, to: { fetch: alice.fetch, root: ALICE_POD }, webIds: { [ME]: ALICE }, targetOwner: ALICE });
    expect(report.failed).toBe(0);
    expect(await (await alice.fetch(ALICE_POD + '.acl')).text()).toBe(before);
    // Alice's existing profile is kept (conflict policy "skip").
    expect(report.items.find((i) => i.path === 'profile/card')!.status).toBe('skipped-exists');
    expect(await (await alice.fetch(ALICE_POD + 'notes/today.ttl')).text()).toContain('Buy milk');
    expect(await (await alice.fetch(ALICE_POD + 'profile/card')).text()).not.toContain('Zero');
  });

  it('skips identical existing resources, overwrites on request, fails on request', async () => {
    const zero = await populated();
    const alice = await alicePod();
    const target = ALICE_POD + 'copy/';
    const opts = { from: { fetch: zero.fetch, root: ZERO }, to: { fetch: alice.fetch, root: target }, webIds: { [ME]: ALICE }, targetOwner: ALICE, acls: false };
    await migrate(opts);
    const second = await migrate(opts);
    expect(second.copied).toBe(0);
    expect(second.items.filter((i) => i.status === 'unchanged').length).toBeGreaterThan(4);
    await alice.fetch(target + 'docs/readme.md', { method: 'PUT', headers: { 'content-type': 'text/markdown' }, body: 'edited on alice' });
    const skip = await migrate(opts);
    expect(skip.items.find((i) => i.path === 'docs/readme.md')!.status).toBe('skipped-exists');
    const fail = await migrate({ ...opts, conflicts: 'fail' });
    expect(fail.items.find((i) => i.path === 'docs/readme.md')!.status).toBe('failed');
    const overwrite = await migrate({ ...opts, conflicts: 'overwrite' });
    expect(overwrite.failed).toBe(0);
    expect(await (await alice.fetch(target + 'docs/readme.md')).text()).toContain('# Readme');
  });

  it('resumes from a journal and deletes the source only after a clean copy', async () => {
    const zero = await populated();
    const alice = await alicePod();
    let saved: Record<string, string> = {};
    const journal: MigrationJournal = { load: async () => saved, save: async (d) => void (saved = { ...d }) };
    const controller = new AbortController();
    let count = 0;
    await expect(
      migrate({
        from: { fetch: zero.fetch, root: ZERO },
        to: { fetch: alice.fetch, root: ALICE_POD + 'moved/' },
        webIds: { [ME]: ALICE },
        targetOwner: ALICE,
        journal,
        signal: controller.signal,
        onProgress: (e) => {
          if (e.phase === 'copy' && e.status !== 'container' && ++count === 3) controller.abort();
        },
      }),
    ).rejects.toThrow();
    // Not saved yet when aborted between saves: simulate by saving what was done.
    const resumed = await migrate({
      from: { fetch: zero.fetch, root: ZERO },
      to: { fetch: alice.fetch, root: ALICE_POD + 'moved/' },
      webIds: { [ME]: ALICE },
      targetOwner: ALICE,
      journal,
      deleteSource: true,
    });
    expect(resumed.failed).toBe(0);
    expect(resumed.deletedFromSource).toBeGreaterThan(5);
    expect((await zero.fetch(ZERO + 'notes/today.ttl')).status).toBe(404);
    expect((await zero.fetch(ZERO)).status).toBe(200); // the root itself stays
    expect(await (await alice.fetch(ALICE_POD + 'moved/notes/today.ttl')).text()).toContain('Buy milk');
    expect(Object.keys(saved).length).toBeGreaterThan(5);
  });

  it('never deletes a source file whose target holds something else, or that changed since', async () => {
    const zero = await populated();
    const alice = await alicePod();
    const target = ALICE_POD + 'moved/';
    await alice.fetch(target + 'docs/readme.md', { method: 'PUT', headers: { 'content-type': 'text/markdown' }, body: 'something else' });
    const base = { from: { fetch: zero.fetch, root: ZERO }, to: { fetch: alice.fetch, root: target }, webIds: { [ME]: ALICE }, targetOwner: ALICE, deleteSource: true };
    let edited = false;
    const report = await migrate({
      ...base,
      onProgress: (e) => {
        // The user edits a photo right after it was copied.
        if (e.phase === 'copy' && e.path === 'photos/cat.png' && !edited) {
          edited = true;
          void zero.fetch(ZERO + 'photos/cat.png', { method: 'PUT', headers: { 'content-type': 'image/png' }, body: 'edited' });
        }
      },
    });
    expect(report.failed).toBe(0);
    expect((await zero.fetch(ZERO + 'docs/readme.md')).status).toBe(200);
    expect(await (await zero.fetch(ZERO + 'photos/cat.png')).text()).toBe('edited');
    expect((await zero.fetch(ZERO + 'notes/today.ttl')).status).toBe(404);
    expect((await zero.fetch(ZERO + '.acl')).status).toBe(200);
  });

  it('deletes nothing when part of the source could not be read', async () => {
    const zero = await populated();
    const alice = await alicePod();
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('cat.png') ? new Response('', { status: 500 }) : zero.fetch(input, init)) as typeof fetch;
    const report = await migrate({ from: { fetch: flaky, root: ZERO }, to: { fetch: alice.fetch, root: ALICE_POD + 'm/' }, deleteSource: true, targetOwner: ALICE });
    expect(report.failed).toBeGreaterThan(0);
    expect(report.deletedFromSource).toBe(0);
    expect((await zero.fetch(ZERO + 'notes/today.ttl')).status).toBe(200);
  });

  it('plans without writing in a dry run', async () => {
    const zero = await populated();
    const alice = await alicePod();
    const report = await migrate({ from: { fetch: zero.fetch, root: ZERO }, to: { fetch: alice.fetch, root: ALICE_POD + 'dry/' }, dryRun: true });
    expect(report.items.every((i) => i.status === 'planned')).toBe(true);
    expect(report.items.length).toBeGreaterThan(8);
    expect((await alice.fetch(ALICE_POD + 'dry/')).status).toBe(404);
  });
});

it('never replaces the profile card of the person who is moving, even when replacing files', async () => {
  const S = 'https://src.example/me/', T = 'https://dst.example/me/';
  const { openPod, turtle } = await import('./helpers.ts');
  const src = await openPod(undefined, S), dst = await openPod(undefined, T);
  const mine = turtle(`<#me> <http://www.w3.org/ns/solid/terms#oidcIssuer> <https://login.example/> .`);
  await dst.fetch(T + 'profile/card', mine);
  await dst.fetch(T + 'x.txt', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'old' });
  await src.fetch(S + 'x.txt', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'new' });
  await migrate({ from: { fetch: src.fetch, root: S }, to: { fetch: dst.fetch, root: T }, conflicts: 'overwrite', webIds: { [S + 'profile/card#me']: T + 'profile/card#me' }, targetOwner: T + 'profile/card#me' });
  expect(await (await dst.fetch(T + 'x.txt')).text()).toBe('new');
  const card = await (await dst.fetch(T + 'profile/card')).text();
  expect(card).toContain('https://login.example/');
  expect(card).not.toContain('src.example');
});

describe('access rules', () => {
  const S = 'https://src.example/me/', T = 'https://dst.example/me/', OWNER = T + 'profile/card#me';
  const text = (body: string) => ({ method: 'PUT', headers: { 'content-type': 'text/plain' }, body });
  const rules = (subject: string, owner: string, open = false) => turtle(`@prefix acl: <http://www.w3.org/ns/auth/acl#>. @prefix foaf: <http://xmlns.com/foaf/0.1/>.
<#o> a acl:Authorization; acl:agent <${owner}>; acl:accessTo <${subject}>; ${subject.endsWith('/') ? `acl:default <${subject}>;` : ''} acl:mode acl:Read, acl:Write, acl:Control.
${open ? `<#p> a acl:Authorization; acl:agentClass foaf:Agent; acl:accessTo <${subject}>; ${subject.endsWith('/') ? `acl:default <${subject}>;` : ''} acl:mode acl:Read.` : ''}`);

  /** A private folder and a private file in the source, and a public folder in the target. */
  async function setup() {
    const src = await openPod(undefined, S), dst = await openPod(undefined, T);
    const me = src.config.ownerWebId;
    await src.fetch(S + 'n/secret.txt', text('secret'));
    await src.fetch(S + 'n/secret.txt.acl', rules(S + 'n/secret.txt', me));
    await src.fetch(S + 'n/diary/day.txt', text('day'));
    await src.fetch(S + 'n/diary/.acl', rules(S + 'n/diary/', me));
    await dst.fetch(T + 'open/', { method: 'PUT', headers: { 'content-type': 'text/turtle', link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' } });
    await dst.fetch(T + 'open/.acl', rules(T + 'open/', OWNER, true));
    const run = (to: typeof dst.fetch, extra = {}) =>
      migrate({ from: { fetch: src.fetch, root: S + 'n/' }, to: { fetch: to, root: T + 'open/n/' }, webIds: { [me]: OWNER }, targetOwner: OWNER, ...extra });
    const anyone = async (path: string) => (await dst.fetch(T + 'open/n/' + path, { as: null })).status;
    return { src, dst, run, anyone };
  }

  it('nobody can read a private file at any moment while it is copied into a public folder', async () => {
    const { dst, run, anyone } = await setup();
    const seen: number[] = [];
    const watched = (async (i: RequestInfo | URL, n?: RequestInit) => {
      const response = await dst.fetch(i, n);
      if (n?.method === 'PUT') seen.push(await anyone('secret.txt'), await anyone('diary/day.txt'));
      return response;
    }) as typeof fetch;
    expect((await run(watched)).failed).toBe(0);
    expect(seen.length).toBeGreaterThan(6);
    expect(seen).not.toContain(200);
    expect(await (await dst.fetch(T + 'open/n/secret.txt')).text()).toBe('secret');
  });

  it('an interruption at any write leaves nothing readable, and the next run completes it', async () => {
    for (let stop = 1; stop <= 6; stop++) {
      const { dst, run, anyone } = await setup();
      let puts = 0;
      const dying = (async (i: RequestInfo | URL, n?: RequestInit) => {
        if (n?.method === 'PUT' && ++puts > stop) throw new TypeError('connection lost');
        return dst.fetch(i, n);
      }) as typeof fetch;
      await run(dying).catch(() => undefined);
      expect([await anyone('secret.txt'), await anyone('diary/day.txt')], `after ${stop} writes`).not.toContain(200);
      expect((await run(dst.fetch)).failed, `after ${stop} writes`).toBe(0);
      expect([await anyone('secret.txt'), await anyone('diary/day.txt')]).toEqual([401, 401]);
      expect((await dst.fetch(T + 'open/n/diary/day.txt')).status).toBe(200);
    }
  });

  it('does not copy what it cannot protect', async () => {
    const { dst, run } = await setup();
    const refuses = (async (i: RequestInfo | URL, n?: RequestInit) =>
      n?.method === 'PUT' && String(i).endsWith('.acl') ? new Response('', { status: 403 }) : dst.fetch(i, n)) as typeof fetch;
    const report = await run(refuses, { deleteSource: true });
    expect(report.failed).toBeGreaterThan(0);
    expect(report.deletedFromSource).toBe(0);
    expect((await dst.fetch(T + 'open/n/secret.txt')).status).toBe(404);
    expect((await dst.fetch(T + 'open/n/diary/day.txt')).status).toBe(404);
  });

  it('leaves the access of existing files and folders alone, and does not delete such originals', async () => {
    const { src, dst, run, anyone } = await setup();
    const me = src.config.ownerWebId;
    // Public in the source, private in the target.
    await src.fetch(S + 'n/secret.txt.acl', rules(S + 'n/secret.txt', me, true));
    await src.fetch(S + 'n/diary/.acl', rules(S + 'n/diary/', me, true));
    await dst.fetch(T + 'open/n/.acl', rules(T + 'open/n/', OWNER));
    await dst.fetch(T + 'open/n/secret.txt', text('secret'));
    await dst.fetch(T + 'open/n/diary/mine.txt', text('mine'));
    const report = await run(dst.fetch, { deleteSource: true });
    expect(report.failed).toBe(0);
    expect(report.items.filter((i) => i.status === 'skipped-exists').map((i) => i.path).sort()).toEqual(['diary/.acl', 'secret.txt.acl']);
    expect([await anyone('secret.txt'), await anyone('diary/mine.txt')]).toEqual([401, 401]);
    expect((await src.fetch(S + 'n/secret.txt')).status).toBe(200);
  });

  describe('people and groups in other files', () => {
    const GROUP = 'http://www.w3.org/2006/vcard/ns#';
    const team = (member: string) => turtle(`<#team> a <${GROUP}Group>; <${GROUP}hasMember> <${member}> .`);
    async function withGroup() {
      const s = await setup();
      await s.src.fetch(S + 'n/people.ttl', team(S + 'n/card#ann'));
      await s.src.fetch(S + 'n/card', turtle('<#ann> <http://xmlns.com/foaf/0.1/name> "Ann" .'));
      await s.src.fetch(S + 'n/secret.txt.acl', turtle(`@prefix acl: <http://www.w3.org/ns/auth/acl#>.
<#o> a acl:Authorization; acl:agent <${s.src.config.ownerWebId}>; acl:accessTo <secret.txt>; acl:mode acl:Read, acl:Write, acl:Control.
<#t> a acl:Authorization; acl:agentGroup <people.ttl#team>; acl:agent <card#ann>; acl:accessTo <secret.txt>; acl:mode acl:Read.`));
      return s;
    }

    it('move along when their files are copied', async () => {
      const { dst, run } = await withGroup();
      expect((await run(dst.fetch)).failed).toBe(0);
      expect(await (await dst.fetch(T + 'open/n/secret.txt.acl')).text()).toContain(`${T}open/n/people.ttl#team`);
      expect(await (await dst.fetch(T + 'open/n/people.ttl')).text()).toContain(`${T}open/n/card#ann`);
    });

    it('are never replaced by those in a file of the same name', async () => {
      for (const [name, body] of [['people.ttl', team('https://mallory.example/#me')], ['card', turtle('<#ann> <http://xmlns.com/foaf/0.1/name> "Mallory" .')]] as const) {
        const { dst, run } = await withGroup();
        await dst.fetch(T + 'open/n/' + name, body);
        const report = await run(dst.fetch);
        expect(report.items.find((i) => i.path === 'secret.txt')!, name).toMatchObject({ status: 'failed', error: expect.stringContaining(name) });
        expect((await dst.fetch(T + 'open/n/secret.txt')).status).toBe(404);
        // When replacing, the file with the people is replaced first, or the rules wait for the next run.
        let rulesWritten = 0;
        const watched = (async (i: RequestInfo | URL, n?: RequestInit) => {
          if (n?.method === 'PUT' && String(i).endsWith('secret.txt.acl')) {
            rulesWritten++;
            expect(await (await dst.fetch(T + 'open/n/' + name)).text()).not.toMatch(/mallory/i);
          }
          return dst.fetch(i, n);
        }) as typeof fetch;
        await run(watched, { conflicts: 'overwrite' });
        expect((await run(watched, { conflicts: 'overwrite' })).failed).toBe(0);
        expect(rulesWritten).toBeGreaterThan(0);
        expect(await (await dst.fetch(T + 'open/n/secret.txt')).text()).toBe('secret');
      }
    });

    it('keep their address when their file is not copied', async () => {
      const { dst, run } = await withGroup();
      await dst.fetch(T + 'open/n/people.ttl', team('https://mallory.example/#me'));
      await dst.fetch(T + 'open/n/card', turtle('<#ann> <http://xmlns.com/foaf/0.1/name> "Mallory" .'));
      const report = await run(dst.fetch, { exclude: (url: string) => /people\.ttl|card/.test(url) });
      expect(report.failed).toBe(0);
      const acl = await (await dst.fetch(T + 'open/n/secret.txt.acl')).text();
      expect(acl).toContain(`${S}n/people.ttl#team`);
      expect(acl).toContain(`${S}n/card#ann`);
      expect(acl).not.toContain(`${T}open/n/people.ttl`);
      expect(acl).not.toContain(`${T}open/n/card`);
    });
  });

  it('keeps existing files on a server that ignores If-None-Match', async () => {
    const { dst, run } = await setup();
    await dst.fetch(T + 'open/n/secret.txt', text('mine'));
    const lax = (async (i: RequestInfo | URL, n?: RequestInit) => {
      const headers = new Headers(n?.headers);
      headers.delete('if-none-match');
      return dst.fetch(i, { ...n, headers });
    }) as typeof fetch;
    await run(lax);
    expect(await (await dst.fetch(T + 'open/n/secret.txt')).text()).toBe('mine');
  });
});

describe('changes made by others during a move', () => {
  const S = 'https://src.example/me/', T = 'https://dst.example/me/', OWNER = T + 'profile/card#me';
  const text = (body: string) => ({ method: 'PUT', headers: { 'content-type': 'text/plain' }, body });
  const rules = (subject: string, owner: string) => turtle(`@prefix acl: <http://www.w3.org/ns/auth/acl#>.
<#o> a acl:Authorization; acl:agent <${owner}>; acl:accessTo <${subject}>; ${subject.endsWith('/') ? `acl:default <${subject}>;` : ''} acl:mode acl:Read, acl:Write, acl:Control.`);
  async function setup() {
    const src = await openPod(undefined, S), dst = await openPod(undefined, T);
    const me = src.config.ownerWebId;
    const run = (from: typeof src.fetch, to: typeof dst.fetch, extra = {}) =>
      migrate({ from: { fetch: from, root: S + 'n/' }, to: { fetch: to, root: T + 'n/' }, webIds: { [me]: OWNER }, targetOwner: OWNER, ...extra });
    return { src, dst, me, run };
  }
  /** `fetch` that calls `before` once, right before the first matching request. */
  const interrupt = (fetch: typeof globalThis.fetch, method: string, end: string, before: () => Promise<unknown>) => {
    let done = false;
    return (async (i: RequestInfo | URL, n?: RequestInit) => {
      if (!done && n?.method === method && String(i).endsWith(end)) {
        done = true;
        await before();
      }
      return fetch(i, n);
    }) as typeof fetch;
  };

  it('replacing keeps a file, and access rules, that were edited or created in between', async () => {
    const { src, dst, me, run } = await setup();
    for (const f of ['x.txt', 'new.txt', 'r.txt']) await src.fetch(S + 'n/' + f, text('source'));
    await src.fetch(S + 'n/r.txt.acl', rules(S + 'n/r.txt', me));
    for (const f of ['x.txt', 'r.txt']) await dst.fetch(T + 'n/' + f, text('old'));
    const other = rules(T + 'n/r.txt', OWNER);
    const wide = { ...other, body: other.body + ` <#bob> a <http://www.w3.org/ns/auth/acl#Authorization> .` };
    await dst.fetch(T + 'n/r.txt.acl', wide);
    let to = interrupt(dst.fetch, 'PUT', 'n/x.txt', () => dst.fetch(T + 'n/x.txt', text('edited')));
    to = interrupt(to, 'PUT', 'n/new.txt', () => dst.fetch(T + 'n/new.txt', text('created')));
    to = interrupt(to, 'PUT', 'n/r.txt.acl', () => dst.fetch(T + 'n/r.txt.acl', { ...wide, body: wide.body.replace('#bob', '#eve') }));
    const report = await run(src.fetch, to, { conflicts: 'overwrite', deleteSource: true });
    const read = async (f: string) => (await dst.fetch(T + 'n/' + f)).text();
    expect([await read('x.txt'), await read('new.txt'), await read('r.txt')]).toEqual(['edited', 'created', 'old']);
    expect(await read('r.txt.acl')).toContain('eve');
    expect(report.items.find((i) => i.path === 'x.txt')!.error).toContain('changed in the target');
    expect(report.items.find((i) => i.path === 'new.txt')!.error).toContain('created in the target');
    expect(report.deletedFromSource).toBe(0);
    // Asked again, it replaces what is there now.
    expect((await run(src.fetch, dst.fetch, { conflicts: 'overwrite' })).failed).toBe(0);
    expect([await read('x.txt'), await read('new.txt'), await read('r.txt')]).toEqual(['source', 'source', 'source']);
  });

  it('a folder that got a new file stays, with its access rules', async () => {
    const { src, dst, me, run } = await setup();
    await src.fetch(S + 'n/private/x.txt', text('x'));
    await src.fetch(S + 'n/private/.acl', rules(S + 'n/private/', me));
    await src.fetch(S + 'n/empty/y.txt', text('y'));
    await src.fetch(S + 'n/empty/.acl', rules(S + 'n/empty/', me));
    const from = interrupt(src.fetch, 'DELETE', 'private/', () => src.fetch(S + 'n/private/new.txt', text('new')));
    const report = await run(from, dst.fetch, { deleteSource: true });
    expect(report.failed).toBe(0);
    expect(report.keptInSource).toEqual(['private/']);
    expect((await src.fetch(S + 'n/private/new.txt')).status).toBe(200);
    expect((await src.fetch(S + 'n/private/.acl')).status).toBe(200);
    for (const gone of ['private/x.txt', 'empty/', 'empty/.acl']) expect((await src.fetch(S + 'n/' + gone)).status, gone).toBe(404);
  });

  it('does not rely on the server to refuse deleting a folder with files in it', async () => {
    const { src, dst, run } = await setup();
    await src.fetch(S + 'n/sub/x.txt', text('x'));
    const asked: string[] = [];
    const from = interrupt((async (i: RequestInfo | URL, n?: RequestInit) => {
      if (n?.method === 'DELETE') asked.push(String(i));
      return src.fetch(i, n);
    }) as typeof fetch, 'DELETE', 'x.txt', () => src.fetch(S + 'n/sub/new.txt', text('new')));
    const report = await run(from, dst.fetch, { deleteSource: true });
    expect(asked.filter((u) => u.endsWith('/'))).toEqual([]);
    expect((await src.fetch(S + 'n/sub/new.txt')).status).toBe(200);
    expect(report.keptInSource).toEqual(['sub/']);
  });

  it('keeps an original that was edited, also on servers without strong ETags', async () => {
    for (const change of [(h: Headers) => h.set('etag', 'W/' + h.get('etag')), (h: Headers) => h.delete('etag')]) {
      const { src, dst, run } = await setup();
      for (const f of ['x.txt', 'z.txt']) await src.fetch(S + 'n/' + f, text('source'));
      const weak = (async (i: RequestInfo | URL, n?: RequestInit) => {
        const response = await src.fetch(i, n);
        const headers = new Headers(response.headers);
        change(headers);
        if (!headers.has('etag')) headers.delete('last-modified');
        return new Response(response.body, { status: response.status, headers });
      }) as typeof fetch;
      let edited = false;
      const report = await run(weak, dst.fetch, {
        deleteSource: true,
        onProgress: (e: { phase: string; path?: string }) => {
          if (e.phase === 'copy' && e.path === 'z.txt' && !edited) {
            edited = true;
            void src.fetch(S + 'n/x.txt', text('edited'));
          }
        },
      });
      expect(report.keptInSource).toContain('x.txt');
      expect(await (await src.fetch(S + 'n/x.txt')).text()).toBe('edited');
    }
  });
});

it('refuses addresses that lead out of the folder', async () => {
  const S = 'https://src.example/a/';
  const { hasDotSegments } = await import('../src/layout.ts');
  for (const bad of ['..', 'x/../y', '%2e%2E/x', 'x/%2e', '..%2fx', 'a%5C..%5Cb', '.%2e']) expect(hasDotSegments(bad), bad).toBe(true);
  for (const good of ['', '.acl', 'a..b', '...', 'x/.meta', '100%', 'a/b/']) expect(hasDotSegments(good), good).toBe(false);
  const asked: string[] = [];
  const evil = (async (i: RequestInfo | URL) => {
    asked.push(String(i));
    return new Response(`<> <http://www.w3.org/ns/ldp#contains> <${S}%2e%2e/%2e%2e/stolen.ttl> .`, { headers: { 'content-type': 'text/turtle' } });
  }) as typeof fetch;
  const dst = await openPod(undefined, 'https://dst.example/me/');
  const report = await migrate({ from: { fetch: evil, root: S }, to: { fetch: dst.fetch, root: 'https://dst.example/me/in/' } });
  expect(report.failed).toBe(1);
  expect(asked.every((u) => u === S)).toBe(true);
});
