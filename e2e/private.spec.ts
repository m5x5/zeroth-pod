import { expect, test } from '@playwright/test';

test('a private window without storage offers a temporary pod', async ({ browser, browserName }) => {
  test.skip(browserName !== 'webkit', 'only WebKit has no OPFS in private windows');
  const page = await browser.newPage();
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('cannot store files');
  await page.getByRole('button', { name: 'Use a temporary pod' }).click();
  await expect(page.getByRole('navigation', { name: 'Views' })).toBeVisible();
  await page.getByRole('button', { name: 'Storage' }).click();
  await expect(page.getByText('Only in this window')).toBeVisible();
});
