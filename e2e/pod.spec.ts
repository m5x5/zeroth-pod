import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from './fixtures.ts';

const ready = (page: Page) => expect(page.getByRole('navigation', { name: 'Views' })).toBeVisible();

/** Every file in an OPFS directory, read directly, not through the pod. */
const opfsFiles = (page: Page, folder = 'zeroth-pod') =>
  page.evaluate(async (name) => {
    const out: Record<string, string> = {};
    const walk = async (dir: any, prefix: string) => {
      for await (const [n, h] of dir.entries()) {
        if (h.kind === 'directory') await walk(h, `${prefix}${n}/`);
        else out[prefix + n] = await (await h.getFile()).text();
      }
    };
    await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle(name), '');
    return out;
  }, folder);

test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => {
    throw e;
  });
  await page.goto('/');
  await ready(page);
});

test('edits in the UI are stored as plain files in OPFS and survive a reload', async ({ page }) => {
  await page.getByRole('button', { name: 'New folder' }).click();
  await page.getByLabel('Folder name').fill('my notes');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.getByRole('button', { name: 'my notes' }).click();
  await page.getByRole('button', { name: 'New file' }).click();
  await page.getByLabel('File name').fill('today.md');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.getByRole('textbox', { name: 'Content' }).fill('# Grüße\nmilk');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect((await opfsFiles(page))['my notes/today.md']).toBe('# Grüße\nmilk');

  await page.reload();
  await ready(page);
  await page.getByRole('button', { name: 'my notes' }).click();
  await page.getByRole('button', { name: 'today.md' }).click();
  await expect(page.getByRole('textbox', { name: 'Content' })).toHaveValue('# Grüße\nmilk');

  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete file' }).click();
  await expect(page.getByText('This folder is empty.')).toBeVisible();
  expect(await opfsFiles(page)).not.toHaveProperty('my notes/today.md');
});

test('an unsaved edit is not lost by opening another file or view', async ({ page }) => {
  await page.evaluate(async () => {
    for (const n of ['a', 'b']) await fetch(`/pod/${n}.txt`, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: n });
  });
  const content = page.getByRole('textbox', { name: 'Content' });
  await page.getByRole('button', { name: 'a.txt' }).click();
  await content.fill('a changed');
  await page.getByRole('button', { name: 'Storage' }).click();
  await page.getByRole('button', { name: 'Files' }).click();
  await expect(content).toHaveValue('a changed');
  await page.getByRole('button', { name: 'b.txt', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('unsaved changes');
  await page.getByRole('button', { name: 'Save and open b.txt' }).click();
  await expect(content).toHaveValue('b');
  expect((await opfsFiles(page))['a.txt']).toBe('a changed');
});

test('plain window.fetch reaches the pod: RDF, PATCH, conneg, access control, binary', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const base = `${location.origin}/pod/`;
    const put = await fetch(`${base}t/a.ttl`, { method: 'PUT', headers: { 'content-type': 'text/turtle' }, body: '<#a> <http://ex/p> "1" .' });
    const patch = await fetch(`${base}t/a.ttl`, {
      method: 'PATCH',
      headers: { 'content-type': 'text/n3' },
      body: '@prefix solid: <http://www.w3.org/ns/solid/terms#>. _:p a solid:InsertDeletePatch; solid:inserts { <#a> <http://ex/q> "2" . }.',
    });
    const json = await (await fetch(`${base}t/a.ttl`, { headers: { accept: 'application/ld+json' } })).json();
    const bytes = crypto.getRandomValues(new Uint8Array(60_000));
    await fetch(`${base}t/b.png`, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: bytes });
    const back = new Uint8Array(await (await fetch(new Request(`${base}t/b.png`))).arrayBuffer());
    const pod = (window as any).zeroth.pod;
    return {
      put: put.status,
      patch: patch.status,
      json: JSON.stringify(json),
      same: back.length === bytes.length && back.every((b, i) => b === bytes[i]),
      anonymous: (await pod.fetch(`${base}t/a.ttl`, { as: null })).status,
      stranger: (await pod.fetch(`${base}t/a.ttl`, { as: 'https://evil.example/#me' })).status,
      profile: (await pod.fetch(`${base}profile/card`, { as: null })).status,
      network: (await fetch('/')).headers.get('content-type'),
    };
  });
  expect(result).toMatchObject({ put: 201, patch: 204, same: true, anonymous: 401, stranger: 403, profile: 200 });
  expect(result.json).toContain('http://ex/q');
  expect(result.network).toContain('text/html');
});

test('exports to a folder, and that folder opens as a pod', async ({ page }) => {
  // OPFS directories are the same FileSystemDirectoryHandle type the folder picker returns.
  const out = await page.evaluate(async () => {
    const app = (window as any).zeroth;
    const base = app.pod.baseUrl;
    await fetch(`${base}x/doc`, { method: 'PUT', headers: { 'content-type': 'text/turtle' }, body: `<#a> <http://ex/link> <${base}x/other> .` });
    const target = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked', { create: true });
    const first = await app.pod.exportTo(target);
    const second = await app.pod.exportTo(target);
    await app.open({ kind: 'folder', handle: target });
    await fetch(`${base}x/new.txt`, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'in the folder' });
    return { failed: first.failed.length, written: first.written, again: second.written, doc: await (await fetch(`${base}x/doc`)).text(), load: app.pod.load };
  });
  expect(out.failed).toBe(0);
  expect(out.written).toBeGreaterThan(2);
  expect(out.again).toBe(0);
  expect(out.doc).toContain('/pod/x/other');
  expect(out.load.skipped).toEqual([]);
  expect((await opfsFiles(page, 'picked'))['x/new.txt']).toBe('in the folder');
  expect(await opfsFiles(page)).not.toHaveProperty('x/new.txt');
  // The folder is reopened on the next visit.
  await page.reload();
  await ready(page);
  expect(await page.evaluate(async () => (await fetch(`${location.origin}/pod/x/new.txt`)).text())).toBe('in the folder');
});

test('downloads a zip where no folder picker exists, and imports a folder', async ({ page }) => {
  await page.addInitScript(() => delete (window as any).showDirectoryPicker);
  await page.reload();
  await ready(page);
  await page.getByRole('button', { name: 'Storage' }).click();
  await page.getByTestId('import-folder').setInputFiles(new URL('../test/fixtures/mypod', import.meta.url).pathname);
  await expect(page.getByText(/files? imported/)).toBeVisible();
  const card = await page.evaluate(async () => (await fetch(`${location.origin}/pod/public/hello.ttl`)).text());
  expect(card).toContain('Hello');

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export' }).click();
  const dir = mkdtempSync(join(tmpdir(), 'zeroth-e2e-'));
  await (await download).saveAs(join(dir, 'pod.zip'));
  execFileSync('unzip', ['-q', 'pod.zip', '-d', 'pod'], { cwd: dir });
  expect(readFileSync(join(dir, 'pod/public/README.txt'), 'utf8')).toBe('Some readme text\n');
  expect(readFileSync(join(dir, 'pod/favicon.png')).equals(readFileSync(new URL('../test/fixtures/mypod/favicon.png', import.meta.url)))).toBe(true);
});

test('a second tab is refused instead of overwriting the first', async ({ page, context }) => {
  const second = await context.newPage();
  await second.goto('/');
  await expect(second.getByRole('alert')).toContainText('already open in another tab');
  await page.close();
  await second.getByRole('button', { name: 'Try again' }).click();
  await ready(second);
});

test('loads a pod of 1000 files', async ({ page }) => {
  await page.evaluate(async () => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('zeroth-pod');
    const dir = await root.getDirectoryHandle('many', { create: true });
    await Promise.all(
      Array.from({ length: 1000 }, async (_, i) => {
        const w = await (await dir.getFileHandle(`n${i}.ttl`, { create: true })).createWritable();
        await w.write(`<#n> <http://ex/i> "${i}" .`);
        await w.close();
      }),
    );
  });
  await page.reload();
  await expect(page.getByRole('navigation', { name: 'Views' })).toBeVisible({ timeout: 30_000 });
  const load = await page.evaluate(() => (window as any).zeroth.pod.load);
  expect(load.skipped).toEqual([]);
  expect(load.files).toBeGreaterThanOrEqual(1000);
  console.log(`loaded ${load.files} files in ${load.ms} ms`);
});
