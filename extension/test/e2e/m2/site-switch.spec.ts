// M2: switching blocking off for a site.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  test,
  expect,
  copyExtension,
  DIST_TEST,
  getServiceWorker,
  launchWithExtension,
  openExtensionPage,
  tabIdOf,
  waitForReconcile,
  waitForRulesets,
  WorkerMonitor,
  type BrowserContext,
  type Worker,
} from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';

/** Loads a page with a smoke-blocked image on `host`; returns whether it loaded. */
async function smokeLoads(context: BrowserContext, server: TestServer, host: string, tag: string): Promise<boolean> {
  const page = await context.newPage();
  await page.goto(server.html(host, `/s-${tag}`, `<!DOCTYPE html><img src="${server.url('ads.test', `/smoke/${tag}.gif`)}">`));
  await page.close();
  return server.hit('ads.test', `/smoke/${tag}.gif`);
}

async function siteRules(sw: Worker) {
  return sw.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 1000 && r.id <= 9999));
}

test('the popup switch allows everything on the site and nothing elsewhere', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  expect(await smokeLoads(context, server, 'site-a.test', 'before')).toBe(false);

  const page = await context.newPage();
  const url = server.html('site-a.test', '/target', '<!DOCTYPE html><p>target</p>');
  await page.goto(url);
  const tabId = await tabIdOf(sw, url);
  const popup = await openExtensionPage(context, extensionId, `ui/popup/index.html?tabId=${tabId}`);
  await expect(popup.getByTestId('state')).toHaveText('Blocking is on for site-a.test');
  const since = Date.now();
  await popup.getByTestId('toggle').click();
  await expect(popup.getByTestId('state')).toHaveText('Blocking is off for site-a.test');
  await expect(popup.getByTestId('reload')).toBeVisible();
  const status = await waitForReconcile(sw, since);
  expect(status.ok).toBe(true);
  expect((await siteRules(sw)).length).toBe(2);

  expect(await smokeLoads(context, server, 'site-a.test', 'off')).toBe(true);
  expect(await smokeLoads(context, server, 'sub.site-a.test', 'off-sub')).toBe(true);
  expect(await smokeLoads(context, server, 'site-b.test', 'off-elsewhere')).toBe(false);

  // And back on.
  const since2 = Date.now();
  await popup.getByTestId('toggle').click();
  await expect(popup.getByTestId('state')).toHaveText('Blocking is on for site-a.test');
  await waitForReconcile(sw, since2);
  expect(await siteRules(sw)).toEqual([]);
  expect(await smokeLoads(context, server, 'site-a.test', 'on-again')).toBe(false);
});

test('a site switch survives a browser restart', async ({ server }) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-restart-'));
  // One copy for both launches: an unpacked extension's id comes from its path.
  const ext = await copyExtension(DIST_TEST);
  try {
    let context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    let sw = await getServiceWorker(context);
    await waitForRulesets(sw);
    await waitForReconcile(sw);
    const since = Date.now();
    await sw.evaluate(() => chrome.storage.local.set({ sites: { 'site-a.test': { network: false } } }));
    await waitForReconcile(sw, since);
    await context.close();

    context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    sw = await getServiceWorker(context);
    await waitForRulesets(sw);
    expect(await smokeLoads(context, server, 'site-a.test', 'restart')).toBe(true);
    expect(await smokeLoads(context, server, 'site-b.test', 'restart-b')).toBe(false);
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(ext, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

test('a worker killed mid-update is repaired by the next run', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  const monitor = await WorkerMonitor.attach(context, extensionId);
  const page = await openExtensionPage(context, extensionId, 'ui/dashboard/index.html#sites');
  // The change arrives, and the worker is stopped while it may be reconciling.
  await page.evaluate(() => chrome.storage.local.set({ sites: { 'site-a.test': { network: false }, 'other.test': { network: false } } }));
  await monitor.stop();
  // Next trigger: any run recomputes from storage.
  const since = Date.now();
  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile' }));
  await waitForReconcile(sw, since);
  const rules = await siteRules(sw);
  expect(rules.map((r) => r.condition.requestDomains ?? r.condition.topDomains)).toEqual([
    ['other.test', 'site-a.test'],
    ['other.test', 'site-a.test'],
  ]);
  expect(await smokeLoads(context, server, 'site-a.test', 'repaired')).toBe(true);
  await monitor.detach();
});

test('the dashboard lists trusted sites and can switch blocking back on', async ({ context, sw, extensionId }) => {
  await sw.evaluate(() => chrome.storage.local.set({ sites: { 'site-a.test': { network: false } } }));
  const page = await openExtensionPage(context, extensionId, 'ui/dashboard/index.html#sites');
  await expect(page.locator('[data-site="site-a.test"]')).toBeVisible();
  await page.fill('#add-site', 'https://www.Example.com/x');
  await page.click('form.add button[type=submit]');
  await expect(page.locator('[data-site="www.example.com"]')).toBeVisible();
  await page.locator('[data-site="site-a.test"] button').click();
  await expect(page.locator('[data-site="site-a.test"]')).toHaveCount(0);
  const sites = await sw.evaluate(async () => (await chrome.storage.local.get('sites'))['sites']);
  expect(sites).toEqual({ 'www.example.com': { network: false } });
});
