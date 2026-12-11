// M5: the per-site firewall (DESIGN.md section 7).

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { copyExtension, DIST_TEST, expect, getServiceWorker, launchWithExtension, tabIdOf, test, waitForReconcile, waitForRulesets, type Page, type Worker } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';

interface FwRule {
  scope: string;
  dest: string;
  type: string;
  action: string;
  expiresAt?: number;
}

async function setRules(sw: Worker, rules: FwRule[]): Promise<void> {
  const since = Date.now();
  await sw.evaluate((r) => chrome.storage.local.set({ 'firewall.permanent': r }), rules);
  await waitForReconcile(sw, since);
}

const fwRules = (sw: Worker) => sw.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 10_000 && r.id <= 99_999));

/** A page on site-a.test with a third-party script, a list-redirected script and a list-blocked image. */
async function load(page: Page, server: TestServer, tag: string): Promise<{ thirdParty: boolean; listRedirected: boolean; listBlocked: boolean }> {
  server.route('cdn.test', '/hzt/fw.js', { type: 'text/javascript', body: 'window.hzFw = 1;' });
  await page.goto(
    server.html(
      'site-a.test',
      `/fw-${tag}`,
      `<!DOCTYPE html><script src="${server.url('cdn.test', `/hzt/fw.js?t=${tag}`)}"></script>
       <script src="${server.url('ads.test', `/hzt/noop-me.js?t=${tag}`)}"></script>
       <img src="${server.url('ads.test', `/smoke/hzasset.gif?t=${tag}`)}">`,
    ),
  );
  await page.waitForTimeout(300);
  return {
    thirdParty: server.hit('cdn.test', `/hzt/fw.js?t=${tag}`),
    listRedirected: server.hit('ads.test', `/hzt/noop-me.js?t=${tag}`),
    listBlocked: server.hit('ads.test', `/smoke/hzasset.gif?t=${tag}`),
  };
}

test('block, noop and allow rules: the firewall over the lists, and noop handing back to them', async ({ context, sw, server }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const page = await context.newPage();
  expect(await load(page, server, 'none')).toEqual({ thirdParty: true, listRedirected: false, listBlocked: false });

  await setRules(sw, [{ scope: '*', dest: '*', type: '3p-script', action: 'block' }]);
  expect(await load(page, server, 'block')).toEqual({ thirdParty: false, listRedirected: false, listBlocked: false });

  // noop on this site: the lists decide again (the listed script stays redirected, the unlisted one loads).
  await setRules(sw, [
    { scope: '*', dest: '*', type: '3p-script', action: 'block' },
    { scope: 'site-a.test', dest: '*', type: '3p-script', action: 'noop' },
  ]);
  expect(await load(page, server, 'noop')).toEqual({ thirdParty: true, listRedirected: false, listBlocked: false });

  // allow for a destination overrides a list's block.
  await setRules(sw, [{ scope: 'site-a.test', dest: 'ads.test', type: '*', action: 'allow' }]);
  expect(await load(page, server, 'allow')).toMatchObject({ listBlocked: true });
});

test('popup matrix edits are temporary: gone after a restart unless saved; Revert drops them', async ({ server }) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-m5-'));
  const ext = await copyExtension(DIST_TEST);
  try {
    let context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    let sw = await getServiceWorker(context);
    const id = new URL(sw.url()).host;
    await waitForReconcile(sw);
    const page = await context.newPage();
    const url = server.html('site-a.test', '/fw-popup', `<!DOCTYPE html><img src="${server.url('cdn.test', '/hzt/hzasset.gif?t=popup')}"><img src="${server.url('ads.test', '/hzt/hzasset.gif?t=popup')}">`);
    await page.goto(url);
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${id}/ui/popup/index.html?tabId=${await tabIdOf(sw, url)}`);
    await popup.getByTestId('fw-advanced').click();
    // The page's contacted hosts are rows.
    await expect(popup.locator('tr[data-row="cdn.test"]')).toBeVisible();
    await expect(popup.locator('tr[data-row="ads.test"]')).toBeVisible();

    await popup.locator('[data-cell="*|3p-script"]').click();
    await expect(popup.locator('[data-cell="*|3p-script"]')).toHaveAttribute('data-action', 'block');
    await expect.poll(async () => (await fwRules(sw)).length).toBeGreaterThan(0);
    await popup.getByTestId('fw-revert').click();
    await expect.poll(async () => (await fwRules(sw)).length).toBe(0);

    await popup.locator('[data-cell="site-a.test|cdn.test"]').click();
    await expect.poll(async () => (await fwRules(sw)).length).toBe(1);
    await context.close();

    // Temporary: gone after a restart.
    let since = Date.now();
    context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    sw = await getServiceWorker(context);
    await waitForReconcile(sw, since);
    expect((await fwRules(sw)).length).toBe(0);

    // Saved: stays.
    const page2 = await context.newPage();
    await page2.goto(url);
    const popup2 = await context.newPage();
    await popup2.goto(`chrome-extension://${id}/ui/popup/index.html?tabId=${await tabIdOf(sw, url)}`);
    await popup2.getByTestId('fw-advanced').click();
    await popup2.locator('[data-cell="site-a.test|3p"]').click();
    await popup2.getByTestId('fw-save').click();
    await expect.poll(() => sw.evaluate(async () => ((await chrome.storage.local.get('firewall.permanent'))['firewall.permanent'] as unknown[] | undefined)?.length)).toBe(1);
    await context.close();
    since = Date.now();
    context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    sw = await getServiceWorker(context);
    await waitForReconcile(sw, since);
    expect((await fwRules(sw)).length).toBe(1);
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(ext, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

test('a rule with an expiry is gone after its alarm', async ({ sw }) => {
  await waitForReconcile(sw);
  await setRules(sw, [{ scope: 'site-a.test', dest: '*', type: '*', action: 'allow', expiresAt: Date.now() + 2_500 }]);
  expect((await fwRules(sw)).length).toBe(1);
  expect(await sw.evaluate(async () => !!(await chrome.alarms.get('hz-firewall')))).toBe(true);
  await expect.poll(async () => (await fwRules(sw)).length, { timeout: 15_000 }).toBe(0);
  expect(await sw.evaluate(async () => (await chrome.storage.local.get('firewall.permanent'))['firewall.permanent'])).toEqual([]);
});

test('a uBO "My rules" file with its seven standard types imports without loss', async ({ context, sw, extensionId }) => {
  await waitForReconcile(sw);
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#firewall`);
  const ubo = [
    'no-csp-reports: * true',
    'behind-the-scene * * noop',
    '* * * noop',
    '* * 3p block',
    'example.com * image allow',
    '* * inline-script block',
    'example.com * 1p-script noop',
    '* * 3p-script block',
    '* * 3p-frame block',
    'example.com cdn.example.net * allow',
  ].join('\n');
  await dash.getByTestId('fw-import-file').setInputFiles({ name: 'my-ubo-rules.txt', mimeType: 'text/plain', buffer: Buffer.from(ubo) });
  await expect(dash.getByTestId('fw-message')).toContainText('8 rules added');
  await dash.getByTestId('fw-apply').click();
  await expect(dash.getByTestId('fw-message')).toHaveText('Applied.');
  const stored = await sw.evaluate(async () => ((await chrome.storage.local.get('firewall.permanent'))['firewall.permanent'] as { type: string }[]).map((r) => r.type).sort());
  expect(stored).toEqual(['*', '*', '1p-script', '3p', '3p-frame', '3p-script', 'image', 'inline-script']);
  expect((await fwRules(sw)).length).toBeGreaterThan(0);
});
