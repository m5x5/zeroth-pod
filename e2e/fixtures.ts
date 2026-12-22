// Runs every test in a persistent profile: WebKit's private contexts have no OPFS.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, type BrowserContext } from '@playwright/test';

export { expect, type Page } from '@playwright/test';

export const test = base.extend<{ context: BrowserContext }>({
  context: async ({ playwright, browserName, baseURL }, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'zeroth-profile-'));
    const context = await playwright[browserName].launchPersistentContext(dir, {
      baseURL,
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
      ...(browserName === 'chromium' ? { channel: 'chromium-headless-shell' } : {}),
    });
    await use(context);
    await context.close();
    rmSync(dir, { recursive: true, force: true });
  },
  page: async ({ context }, use) => {
    // WebKit shares this origin's storage between profiles, so start clean, before the app runs.
    // In its own tab: after navigating away from the stub page, WebKit's hit testing was off.
    const cleaner = await context.newPage();
    await cleaner.route('**/blank', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>blank</title>' }));
    await cleaner.goto('/blank');
    await cleaner.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const names: string[] = [];
      for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
      for (const name of names) await root.removeEntry(name, { recursive: true });
      localStorage.clear();
      for (const { name } of await indexedDB.databases()) indexedDB.deleteDatabase(name!);
    });
    await cleaner.close();
    await use(await context.newPage());
  },
});
