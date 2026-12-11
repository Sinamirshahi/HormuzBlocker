// M8: privacy switches, profiles on a schedule, configuration as text, a uBO
// backup, pause on a tab (DESIGN.md section 11).

import { DIST_TEST, expect, getServiceWorker, launchWithExtension, tabIdOf, test, waitForReconcile, waitForRulesets, type BrowserContext, type Page, type Worker } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';
import { applyUserFilters, display } from '../m4/support.ts';

async function dashboard(context: BrowserContext, extensionId: string, tab: string): Promise<Page> {
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#${tab}`);
  return dash;
}

/** Clicks a privacy switch and waits until the reconciler has applied it. */
async function privacySwitch(context: BrowserContext, sw: Worker, extensionId: string, key: string): Promise<void> {
  const dash = await dashboard(context, extensionId, 'privacy');
  const since = Date.now();
  await dash.getByTestId(`privacy-${key}`).check();
  await waitForReconcile(sw, since);
  await dash.close();
}

test('privacy: tracking parameters are stripped from page addresses, and a block still applies', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  await privacySwitch(context, sw, extensionId, 'stripParams');
  server.html('site-a.test', '/m8-strip', '<!DOCTYPE html><p>landing</p>');
  const page = await context.newPage();
  await page.goto(`${server.url('site-a.test', '/m8-strip')}?utm_source=news&keep=1&fbclid=abc`);
  await expect.poll(() => page.evaluate(() => location.search)).toBe('?keep=1');
  const hits = server.hits.filter((h) => h.host === 'site-a.test' && h.path.startsWith('/m8-strip'));
  expect(hits.map((h) => h.path)).toEqual(['/m8-strip?keep=1']);
  // Stripped, then matched again: the list's block still applies to the frame.
  await page.goto(server.html('site-a.test', '/m8-strip-frame', `<!DOCTYPE html><iframe src="${server.url('ads.test', '/hzt/content-net?utm_source=x')}"></iframe>`));
  await page.waitForTimeout(300);
  expect(server.hits.some((h) => h.host === 'ads.test' && h.path.startsWith('/hzt/content-net'))).toBe(false);
});

test('privacy: Global Privacy Control sends Sec-GPC and sets navigator.globalPrivacyControl', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/m8-gpc-off', `<!DOCTYPE html><img src="${server.url('cdn.test', '/hzt/hzasset.gif?t=gpc-off')}">`));
  expect(server.hits.find((h) => h.path === '/m8-gpc-off')?.headers['sec-gpc']).toBeUndefined();
  expect(await page.evaluate(() => (navigator as unknown as { globalPrivacyControl?: boolean }).globalPrivacyControl)).not.toBe(true);

  await privacySwitch(context, sw, extensionId, 'gpc');
  await page.goto(server.html('site-a.test', '/m8-gpc', `<!DOCTYPE html><img src="${server.url('cdn.test', '/hzt/hzasset.gif?t=gpc')}">`));
  await page.waitForTimeout(300);
  expect(server.hits.find((h) => h.path === '/m8-gpc')?.headers['sec-gpc']).toBe('1');
  expect(server.hits.find((h) => h.path === '/hzt/hzasset.gif?t=gpc')?.headers['sec-gpc']).toBe('1');
  expect(await page.evaluate(() => (navigator as unknown as { globalPrivacyControl?: boolean }).globalPrivacyControl)).toBe(true);
});

test('privacy: pings (sendBeacon and hyperlink auditing) are blocked', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const send = async (page: Page, tag: string) => {
    await page.evaluate((u) => navigator.sendBeacon(u, 'x'), server.url('cdn.test', `/hzt/hzempty?beacon=${tag}`));
    await page.waitForTimeout(400);
    return server.hits.some((h) => h.path === `/hzt/hzempty?beacon=${tag}`);
  };
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/m8-ping', '<!DOCTYPE html><p>ping</p>'));
  expect(await send(page, 'off')).toBe(true);
  await privacySwitch(context, sw, extensionId, 'blockPings');
  await page.reload();
  expect(await send(page, 'on')).toBe(false);
});

test('a scheduled profile switch happens with the browser running and no extension page open', async ({ context, sw }) => {
  test.setTimeout(90_000);
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hms = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const from = new Date(Date.now() + 5_000);
  const to = new Date(Date.now() + 3_600_000);
  // Saved earlier in the Profiles tab; now nothing of the extension is open.
  await sw.evaluate(
    ({ from, to }) =>
      chrome.storage.local.set({
        profiles: [
          { id: 'focus', name: 'Focus', mode: 'basic', privacy: { blockPings: true }, firewall: ['* * 3p-frame block'] },
          { id: 'normal', name: 'Normal', firewall: [] },
        ],
        schedules: { items: [{ id: 's1', profile: 'focus', days: [0, 1, 2, 3, 4, 5, 6], from, to }] },
      }),
    { from: hms(from), to: hms(to) },
  );
  for (const p of context.pages()) if (p.url().startsWith('chrome-extension://')) await p.close();
  expect(await sw.evaluate(async () => ((await chrome.storage.local.get('settings'))['settings'] as { activeProfile?: string } | undefined)?.activeProfile)).toBeUndefined();
  await expect
    .poll(() => sw.evaluate(async () => ((await chrome.storage.local.get('settings'))['settings'] as { activeProfile?: string; mode?: string } | undefined) ?? {}), { timeout: 60_000 })
    .toMatchObject({ activeProfile: 'focus', mode: 'basic', privacy: { blockPings: true } });
  // And applied: the profile's privacy rule and firewall rule are in force.
  await expect
    .poll(() => sw.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => (r.id >= 80 && r.id <= 999) || (r.id >= 10_000 && r.id <= 99_999)).map((r) => r.action.type)))
    .toEqual(['block', 'block']);
});

/** Everything the reconciler applies, with the extension id taken out (it differs per install). */
const applied = (sw: Worker) =>
  sw.evaluate(async () => {
    const id = chrome.runtime.id;
    const status = (await chrome.storage.local.get('reconciler'))['reconciler'] as { desiredHash: string; enabledRulesets: string[] };
    const scripts = await chrome.scripting.getRegisteredContentScripts();
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    const norm = (x: unknown) => JSON.stringify(x).replaceAll(id, 'EXT');
    return {
      desiredHash: status.desiredHash,
      enabled: [...status.enabledRulesets].sort(),
      rules: norm(rules.sort((a, b) => a.id - b.id)),
      scripts: norm(scripts.sort((a, b) => a.id.localeCompare(b.id))),
    };
  });

test('export, then import on a clean profile, reproduces the same rules and registrations', async ({ context, sw, server, extensionId }) => {
  test.setTimeout(120_000);
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  server.route('lists.test', '/m8-sub.txt', { type: 'text/plain; charset=utf-8', body: '! Title: M8 list\n||m8-sub.test^\nsite-a.test##.m8-sub\n' });
  const sub = server.url('lists.test', '/m8-sub.txt');
  // A configuration in every section.
  await sw.evaluate(
    async (sub) => {
      const settings = ((await chrome.storage.local.get('settings'))['settings'] as Record<string, unknown> | undefined) ?? { schemaVersion: 1 };
      await chrome.storage.local.set({
        settings: { ...settings, mode: 'complete', privacy: { stripParams: true, gpc: true, blockPings: true }, strictExempt: ['ok.example'] },
        sites: { 'trusted.test': { network: false }, 'quiet.test': { cosmetic: false } },
        'firewall.permanent': [
          { scope: '*', dest: 'fw-x.test', type: '*', action: 'block' },
          { scope: 'site-a.test', dest: '*', type: '3p-script', action: 'block' },
        ],
        userFilters: { text: '||m8-user.test^\nsite-a.test##.m8-user\n', updatedAt: Date.now() },
        subscriptions: [{ url: sub, slot: 0, enabled: true, trusted: false, added: Date.now() }],
        profiles: [{ id: 'p', name: 'P', mode: 'basic', firewall: [] }],
        schedules: { items: [{ id: 's', profile: 'p', days: [6], from: '03:00', to: '04:00' }] },
      });
    },
    sub,
  );
  const dash = await dashboard(context, extensionId, 'lists');
  await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'lists.update', force: true }));
  await expect.poll(() => sw.evaluate(async (u) => ((await chrome.storage.local.get('subscriptions.status'))['subscriptions.status'] as Record<string, { state: string }> | undefined)?.[u]?.state, sub)).toBe('ok');
  await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile' }));
  const before = await applied(sw);

  // A new page: from #lists to #backup would only change the hash, and the dashboard picks its tab when it loads.
  const backup = await dashboard(context, extensionId, 'backup');
  await backup.getByTestId('export-run').click();
  const text = await backup.getByTestId('export-text').inputValue();
  expect(JSON.parse(text)).toMatchObject({ format: 'hormuzblocker-config', version: 1, userFilters: '||m8-user.test^\nsite-a.test##.m8-user\n' });

  // A clean profile, another copy of the extension (so another id).
  const other = await launchWithExtension(DIST_TEST, server);
  try {
    const sw2 = await getServiceWorker(other);
    await waitForRulesets(sw2);
    await waitForReconcile(sw2);
    const id2 = new URL(sw2.url()).host;
    expect(id2).not.toBe(extensionId);
    const dash2 = await dashboard(other, id2, 'backup');
    await dash2.getByTestId('import-text').fill(text);
    await dash2.getByTestId('import-check').click();
    await expect(dash2.getByTestId('import-plan')).toHaveAttribute('data-source', 'hormuzblocker');
    const sections = await dash2.getByTestId('import-change').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset['section']));
    expect(sections).toEqual(['settings', 'sites', 'firewall', 'userFilters', 'subscriptions', 'profiles', 'schedules']);
    await dash2.getByTestId('import-apply').click();
    await expect(dash2.getByTestId('import-message')).toBeVisible();
    await expect.poll(() => sw2.evaluate(async (u) => ((await chrome.storage.local.get('subscriptions.status'))['subscriptions.status'] as Record<string, { state: string }> | undefined)?.[u]?.state, sub), { timeout: 20_000 }).toBe('ok');
    await dash2.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile' }));
    const after = await applied(sw2);
    expect(after.desiredHash).toBe(before.desiredHash);
    expect(after.enabled).toEqual(before.enabled);
    expect(after.rules).toBe(before.rules);
    expect(after.scripts).toBe(before.scripts);
  } finally {
    await other.close();
  }
});

test('a uBO backup brings in "My filters", "My rules" and trusted sites', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const backup = {
    timeStamp: 1765400000000,
    version: '1.60.0',
    userSettings: { advancedUserEnabled: true },
    selectedFilterLists: ['user-filters', 'ublock-filters'],
    whitelist: ['chrome-extension-scheme', 'trusted-ubo.test'],
    dynamicFilteringString: 'no-large-media: behind-the-scene false\nbehind-the-scene * * noop\n* ubo-fw.test * block\nsite-a.test * 3p-frame block',
    userFilters: '||ubo-user.test^\nsite-a.test##.ubo-hide',
  };
  const dash = await dashboard(context, extensionId, 'backup');
  await dash.getByTestId('import-text').fill(JSON.stringify(backup));
  await dash.getByTestId('import-check').click();
  await expect(dash.getByTestId('import-plan')).toHaveAttribute('data-source', 'ubo');
  // uBO's switch line, its behind-the-scene rule, and the non-host whitelist entry.
  await expect(dash.getByTestId('import-skipped')).toContainText('3 entries left out');
  const since = Date.now();
  await dash.getByTestId('import-apply').click();
  await expect(dash.getByTestId('import-message')).toBeVisible();
  await waitForReconcile(sw, since);
  await expect.poll(() => sw.evaluate(async () => ((await chrome.storage.local.get('userFilters.status'))['userFilters.status'] as { counts?: { network: number } } | undefined)?.counts?.network), { timeout: 20_000 }).toBe(1);

  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/m8-ubo', '<!DOCTYPE html><div class="ubo-hide" id="h">x</div>'));
  await expect.poll(() => display(page, 'h')).toBe('hidden');
  const blocked = (host: string) => page.evaluate((u) => fetch(u, { mode: 'no-cors' }).then(() => 'loaded', () => 'blocked'), server.url(host, '/hzt/hzasset.gif'));
  expect(await blocked('ubo-user.test')).toBe('blocked');
  expect(await blocked('ubo-fw.test')).toBe('blocked');
  const stored = await sw.evaluate(() => chrome.storage.local.get(['firewall.permanent', 'sites']));
  expect(stored['firewall.permanent']).toEqual([
    { scope: '*', dest: 'ubo-fw.test', type: '*', action: 'block' },
    { scope: 'site-a.test', dest: '*', type: '3p-frame', action: 'block' },
  ]);
  expect((stored['sites'] as Record<string, unknown>)['trusted-ubo.test']).toEqual({ network: false });
});

test('pause on this tab: nothing blocked or hidden there until resumed, other tabs unaffected', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  expect((await applyUserFilters(sw, '||pz.test^\nsite-a.test##.pz\n')).ok).toBe(true);
  const url = server.html('site-a.test', '/m8-pause', `<!DOCTYPE html><div class="pz" id="pz">hidden</div><img src="${server.url('pz.test', '/hzt/hzasset.gif?t=pause')}">`);
  const page = await context.newPage();
  await page.goto(url);
  await expect.poll(() => display(page, 'pz')).toBe('hidden');
  const loaded = () => server.hits.filter((h) => h.host === 'pz.test').length;
  expect(loaded()).toBe(0);

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html?tabId=${await tabIdOf(sw, url)}`);
  await popup.getByTestId('pause-tab').click();
  await expect(popup.getByTestId('pause-tab')).toHaveAttribute('aria-pressed', 'true');
  await expect(popup.getByTestId('reload')).toBeVisible();
  await page.reload();
  await expect.poll(() => display(page, 'pz')).toBe('visible');
  expect(loaded()).toBe(1);

  // Another tab on the same page is not paused.
  const other = await context.newPage();
  await other.goto(url);
  await expect.poll(() => display(other, 'pz')).toBe('hidden');
  expect(loaded()).toBe(1);

  await popup.getByTestId('pause-tab').click();
  await expect(popup.getByTestId('pause-tab')).toHaveAttribute('aria-pressed', 'false');
  // Disabled while the change is applied.
  await expect(popup.getByTestId('pause-tab')).toBeEnabled();
  await page.reload();
  await expect.poll(() => display(page, 'pz')).toBe('hidden');
  expect(loaded()).toBe(1);
});
