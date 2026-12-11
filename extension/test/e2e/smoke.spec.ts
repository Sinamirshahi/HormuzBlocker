import { test, expect } from './support/fixtures.ts';

test('the extension loads and its service worker starts', async ({ sw, extensionId }) => {
  expect(extensionId).toMatch(/^[a-p]{32}$/);
  const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.manifest_version).toBe(3);
});

test('the popup renders', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await expect(page.locator('h1')).toHaveText('HormuzBlocker');
});

test('a static rule blocks ads.test', async ({ context, server }) => {
  const page = await context.newPage();
  const url = server.html(
    'site-a.test',
    '/smoke',
    `<!DOCTYPE html>
     <img src="${server.url('ads.test', '/smoke/banner.gif')}">
     <img src="${server.url('ads.test', '/hzt/hzasset.gif?t=smoke-control')}">`,
  );
  await page.goto(url);
  expect(server.hit('ads.test', '/hzt/hzasset.gif?t=smoke-control')).toBe(true);
  expect(server.hit('ads.test', '/smoke/banner.gif')).toBe(false);
});
