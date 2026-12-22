// The whole journey against a real Community Solid Server: Solid-OIDC login from the app, moving the
// pod there, then keeping a folder in sync with concurrent edits on both sides.
import { startCss, type CssServer } from '../test/css-server.ts';
import { expect, test, type Page } from './fixtures.ts';

let css: CssServer;
test.beforeAll(async () => void (css = await startCss()));
test.afterAll(async () => css?.stop());

const put = (page: Page, path: string, body: string, type = 'text/turtle') =>
  page.evaluate(async ([p, b, t]) => (await fetch(`${location.origin}/pod/${p}`, { method: 'PUT', headers: { 'content-type': t }, body: b })).status, [path, body, type]);
/** Request to the server with the app's login. */
const remote = (page: Page, url: string, init?: { method: string; type: string; body: string }) =>
  page.evaluate(
    async ([u, i]) => {
      const session = (window as any).zerothSession;
      const r = await session.fetch(u, i ? { method: i.method, headers: { 'content-type': i.type }, body: i.body } : { cache: 'no-store' });
      return { status: r.status, text: await r.text() };
    },
    [url, init] as const,
  );

async function login(page: Page) {
  await page.getByLabel('Your other pod').fill(css.base);
  await page.getByRole('button', { name: 'Log in' }).click();
  await page.waitForURL((u) => u.href.startsWith(css.base));
  await page.getByLabel('Email').fill(css.email);
  await page.getByLabel('Password').fill(css.password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await page.getByRole('button', { name: 'Authorize' }).click();
  await page.waitForURL('http://localhost:5199/**');
  await expect(page.getByText('Logged in as')).toBeVisible({ timeout: 15_000 });
}

test('log in, move the pod, sync a folder and merge concurrent edits', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Views' })).toBeVisible();
  const origin = 'http://localhost:5199/pod/';
  await put(page, 'recipes/ramen.ttl', `<#it> <https://schema.org/name> "Ramen"; <https://schema.org/author> <${origin}profile/card#me>; <https://schema.org/image> <${origin}recipes/r.png> .`);
  await put(page, 'recipes/r.png', 'not really a png', 'image/png');

  await page.getByRole('button', { name: 'Move' }).click();
  await login(page);

  // The address is filled in with the user's own storage; move into a folder of it.
  await expect(page.getByLabel('Copy to')).toHaveValue(css.pod);
  await page.getByLabel('Copy to').fill(`${css.pod}moved/`);
  await page.getByRole('button', { name: 'Check what will be copied' }).click();
  await page.getByRole('button', { name: /^Copy \d+ files$/ }).click();
  await expect(page.getByText(/copied and \d+ checked/)).toBeVisible({ timeout: 30_000 });
  const moved = await remote(page, `${css.pod}moved/recipes/ramen.ttl`);
  expect(moved.text).toContain(css.webId);
  expect(moved.text).toContain(`${css.pod}moved/recipes/r.png`);
  expect(moved.text).not.toContain('localhost:5199');
  // Private stays private.
  expect((await page.request.get(`${css.pod}moved/recipes/ramen.ttl`)).status()).toBe(401);

  // Sync.
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByLabel('Folder in this pod').selectOption('recipes/');
  await page.getByLabel('Folder in the other pod').fill(`${css.pod}recipes/`);
  await page.getByRole('button', { name: 'Start syncing' }).click();
  await expect(page.getByText('sent to the other pod').first()).toBeVisible({ timeout: 20_000 });

  // A local edit travels by itself.
  await put(page, 'recipes/new.txt', 'typed here', 'text/plain');
  await expect.poll(async () => (await remote(page, `${css.pod}recipes/new.txt`)).text, { timeout: 20_000 }).toBe('typed here');

  // Both sides change the same document while they cannot see each other.
  await page.evaluate(() => (window as any).zeroth.setPairs((window as any).zeroth.settings.pairs.map((p: any) => ({ ...p, enabled: false }))));
  await expect(page.getByRole('button', { name: 'Sync now' })).toBeEnabled();
  const local = await page.evaluate(async () => (await fetch(`${location.origin}/pod/recipes/ramen.ttl`)).text());
  await put(page, 'recipes/ramen.ttl', local.replace('"Ramen"', '"Tonkotsu Ramen"'));
  const there = await remote(page, `${css.pod}recipes/ramen.ttl`);
  await remote(page, `${css.pod}recipes/ramen.ttl`, { method: 'PUT', type: 'text/turtle', body: `${there.text}\n<#it> <https://schema.org/recipeYield> "2 bowls" .` });
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByText('changed in both, merged')).toBeVisible({ timeout: 20_000 });
  for (const text of [(await remote(page, `${css.pod}recipes/ramen.ttl`)).text, await page.evaluate(async () => (await fetch(`${location.origin}/pod/recipes/ramen.ttl`)).text())]) {
    expect(text).toContain('Tonkotsu Ramen');
    expect(text).toContain('2 bowls');
    expect(text).toContain('https://vocab.noeldemartin.com/crdt/');
  }

  // The login and the pair survive a reload.
  await page.reload();
  await expect(page.getByText('Logged in as')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByText('Up to date')).toBeVisible({ timeout: 20_000 });
});
