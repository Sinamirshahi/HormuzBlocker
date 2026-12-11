// M6: the logger, the analysis engine, the URL tester, the traffic journal
// and the dry run (DESIGN.md section 9).

import { expect, test, waitForReconcile, waitForRulesets, WorkerMonitor, type BrowserContext, type Page, type Worker } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';
import { applyUserFilters } from '../m4/support.ts';

async function setFirewall(sw: Worker, rules: { scope: string; dest: string; type: string; action: string }[]): Promise<void> {
  const since = Date.now();
  await sw.evaluate((r) => chrome.storage.local.set({ 'firewall.permanent': r }), rules);
  await waitForReconcile(sw, since);
}

/** Subscribes to a list served by the test server and waits until its rules are in. */
async function subscribe(context: BrowserContext, sw: Worker, extensionId: string, server: TestServer, body: string): Promise<string> {
  server.route('lists.test', '/m6-sub.txt', { type: 'text/plain; charset=utf-8', body });
  const url = server.url('lists.test', '/m6-sub.txt');
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#lists`);
  await dash.getByTestId('sub-url').fill(url);
  await dash.getByTestId('sub-add').click();
  await expect
    .poll(() => sw.evaluate(async (u) => ((await chrome.storage.local.get('subscriptions.status'))['subscriptions.status'] as Record<string, { state: string }> | undefined)?.[u]?.state, url), { timeout: 20_000 })
    .toBe('ok');
  await dash.close();
  return url;
}

/** Opens the logger and starts recording (the click grants the observe-only permission). */
async function openLogger(context: BrowserContext, extensionId: string, query = ''): Promise<Page> {
  const logger = await context.newPage();
  await logger.goto(`chrome-extension://${extensionId}/ui/logger/index.html${query}`);
  await logger.getByTestId('log-start').click();
  await expect(logger.getByTestId('log-not-recording')).toHaveCount(0);
  return logger;
}

const row = (logger: Page, url: string) => logger.locator(`[data-testid="log-row"][data-url="${url}"]`);

/** The scenario page: one image per kind of rule, and one that nothing blocks. */
function scenario(server: TestServer, tag: string) {
  const urls = {
    // `content-net^` needs a separator after it: `?` is one, `.` is not.
    list: server.url('ads.test', `/hzt/content-net?t=${tag}`),
    merged: server.url('lists.test', `/hzt/hzasset.gif?t=${tag}`),
    user: server.url('user-blk.test', `/hzt/hzasset.gif?t=${tag}`),
    firewall: server.url('fw-blk.test', `/hzt/hzasset.gif?t=${tag}`),
    subscription: server.url('sub-blk.test', `/hzt/hzasset.gif?t=${tag}`),
    allowed: server.url('cdn.test', `/hzt/hzasset.gif?t=${tag}`),
  };
  const page = server.html('site-a.test', `/m6-${tag}`, `<!DOCTYPE html>${Object.values(urls).map((u) => `<img src="${u}">`).join('')}`);
  return { urls, page };
}

async function setup(context: BrowserContext, sw: Worker, extensionId: string, server: TestServer): Promise<void> {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  expect((await applyUserFilters(sw, '||user-blk.test^\n')).ok).toBe(true);
  await setFirewall(sw, [{ scope: '*', dest: 'fw-blk.test', type: '*', action: 'block' }]);
  await subscribe(context, sw, extensionId, server, '! Title: M6 test list\n||sub-blk.test^\n');
}

test('tier 1: every blocked request names its exact filter and list, also a merged rule, a firewall rule, a user filter and a subscribed list', async ({ context, sw, server, extensionId }) => {
  await setup(context, sw, extensionId, server);
  const logger = await openLogger(context, extensionId);
  const { urls, page } = scenario(server, 't1');
  const site = await context.newPage();
  await site.goto(page);

  const expectExact = async (url: string, filter: string, list: string) => {
    const r = row(logger, url);
    await expect(r).toHaveAttribute('data-outcome', 'blocked', { timeout: 10_000 });
    const exact = r.getByTestId('exact');
    await expect(exact).toHaveAttribute('data-tier', '1');
    await expect(exact).toHaveAttribute('data-filter', filter);
    await expect(exact).toHaveAttribute('data-list', list);
    await expect(exact.getByTestId('tier')).toHaveText('exact');
  };
  await expectExact(urls.list, '||ads.test^*/hzt/content-net^', 'Test: content');
  // A merged rule (requestDomains of three filters): the filter for this host.
  await expectExact(urls.merged, '||lists.test^', 'Test: content');
  await expect(row(logger, urls.merged).getByTestId('exact')).toContainText('merged with 2 more');
  await expectExact(urls.user, '||user-blk.test^', 'My filters');
  await expectExact(urls.firewall, '* fw-blk.test * block', 'Firewall');
  await expectExact(urls.subscription, '||sub-blk.test^', 'M6 test list');
  await expect(row(logger, urls.allowed)).toHaveAttribute('data-outcome', 'allowed');
  // The Analyzer agrees with the lists' blocks, so no prediction is shown next to them.
  await expect(logger.getByTestId('analyzer-status')).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  await expect(row(logger, urls.user).getByTestId('disagree')).toHaveCount(0);

  // Row action: an exception for this request on this site goes into My filters.
  await row(logger, urls.user).getByTestId('act-exception').click();
  await expect(logger.getByTestId('log-toast')).toContainText('@@||user-blk.test^$domain=site-a.test');
  await expect
    .poll(() => sw.evaluate(async () => ((await chrome.storage.local.get('userFilters'))['userFilters'] as { text: string }).text))
    .toContain('@@||user-blk.test^$domain=site-a.test');
});

test('without tier 1: tier 3 predicts, a disagreement shows both, and tier 2 then names the rules', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  expect((await applyUserFilters(sw, '||user-blk.test^\n')).ok).toBe(true);
  await setFirewall(sw, [{ scope: '*', dest: 'fw-blk.test', type: '*', action: 'block' }]);
  const logger = await openLogger(context, extensionId, '?tier1=off');
  await expect(logger.getByTestId('analyzer-status')).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  const { urls, page } = scenario(server, 't2');
  const site = await context.newPage();
  await site.goto(page);

  // Tier 3: the Analyzer's filter, labelled "predicted".
  const predicted = (url: string) => row(logger, url).getByTestId('predicted');
  await expect(predicted(urls.user)).toHaveAttribute('data-filter', '||user-blk.test^', { timeout: 10_000 });
  await expect(predicted(urls.user).getByTestId('tier')).toHaveText('predicted');
  await expect(predicted(urls.list)).toHaveAttribute('data-filter', '||ads.test^*/hzt/content-net^');
  await expect(row(logger, urls.user).getByTestId('exact')).toHaveCount(0);
  // Blocked by the firewall, which the filter text knows nothing of: observed and predicted both shown.
  await expect(row(logger, urls.firewall)).toHaveAttribute('data-outcome', 'blocked');
  await expect(predicted(urls.firewall)).toHaveAttribute('data-blocked', 'false');
  await expect(row(logger, urls.firewall).getByTestId('disagree')).toBeVisible();

  // Tier 2: getMatchedRules from a click, paired with the requests by tab and time.
  await logger.getByTestId('log-match-now').click();
  const exact = (url: string) => row(logger, url).getByTestId('exact');
  await expect(exact(urls.user)).toHaveAttribute('data-tier', '2', { timeout: 10_000 });
  await expect(exact(urls.user)).toHaveAttribute('data-filter', '||user-blk.test^');
  await expect(exact(urls.user).getByTestId('tier')).toHaveText('exact rule');
  await expect(exact(urls.firewall)).toHaveAttribute('data-filter', '* fw-blk.test * block');
  await expect(exact(urls.list)).toHaveAttribute('data-filter', '||ads.test^*/hzt/content-net^');
  await expect(exact(urls.merged)).toHaveAttribute('data-filter', '||lists.test^');
  // The firewall's block is explained now; the prediction is not a disagreement any more.
  await expect(row(logger, urls.firewall).getByTestId('disagree')).toHaveCount(0);
});

test('the logger registers no listeners in the service worker, and closing it leaves none behind', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const logger = await openLogger(context, extensionId);
  const listeners = () =>
    sw.evaluate(() => {
      const wr = chrome.webRequest;
      return wr ? [wr.onBeforeRequest, wr.onBeforeRedirect, wr.onCompleted, wr.onErrorOccurred].filter((e) => e.hasListeners()).length : -1;
    });
  // The permission is there (the worker sees the API), but the worker has no listener.
  expect(await listeners()).toBe(0);
  const site = await context.newPage();
  // A host no hiding filter names: on site-a.test the cosmetic script would message the worker (insertCSS) and wake it.
  const url = server.html('quiet.test', '/m6-close', `<!DOCTYPE html><img src="${server.url('cdn.test', '/hzt/hzasset.gif?t=close')}">`);
  await site.goto(url);
  await expect(row(logger, url)).toHaveCount(1);

  await logger.close();
  // The permission went back with the page.
  await expect.poll(() => sw.evaluate(() => chrome.permissions.contains({ permissions: ['webRequest'] }))).toBe(false);
  // A stopped worker is not woken by page traffic.
  const monitor = await WorkerMonitor.attach(context, extensionId);
  try {
    await monitor.stop();
    const mark = monitor.statuses.length;
    await site.goto(server.html('quiet.test', '/m6-after', `<!DOCTYPE html><img src="${server.url('cdn.test', '/hzt/hzasset.gif?t=after')}">`));
    await site.waitForTimeout(1_000);
    expect(monitor.startedSince(mark)).toBe(false);
  } finally {
    await monitor.detach();
  }
});

test('URL tester: the Analyzer, the reference matcher and the browser name the same filter', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  expect((await applyUserFilters(sw, '||user-blk.test^\n')).ok).toBe(true);
  const q = new URLSearchParams({ url: server.url('user-blk.test', '/hzt/hzasset.gif'), page: server.url('site-a.test', '/'), type: 'image' });
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#tools?${q}`);
  await expect(dash.getByTestId('tester-analyzer')).toHaveAttribute('data-filter', '||user-blk.test^', { timeout: 20_000 });
  await expect(dash.getByTestId('tester-analyzer')).toHaveAttribute('data-blocked', 'true');
  await expect(dash.getByTestId('tester-dnr')).toHaveAttribute('data-outcome', 'blocked');
  await expect(dash.getByTestId('tester-deciding')).toHaveAttribute('data-filter', '||user-blk.test^');
  await expect(dash.getByTestId('tester-deciding')).toHaveAttribute('data-list', 'My filters');
  await expect(dash.getByTestId('tester-browser-rule').first()).toHaveAttribute('data-filter', '||user-blk.test^');

  // A merged static rule, from the form.
  await dash.getByTestId('tester-url').fill(server.url('lists.test', '/x.gif'));
  await dash.getByTestId('tester-run').click();
  await expect(dash.getByTestId('tester-deciding')).toHaveAttribute('data-filter', '||lists.test^');
  await expect(dash.getByTestId('tester-deciding')).toHaveAttribute('data-list', 'Test: content');
});

test('dry run: a test list against the recorded journal reports what it would block, and enables nothing', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#tools`);
  await dash.getByTestId('journal-logger').check();
  await expect.poll(() => sw.evaluate(async () => ((await chrome.storage.local.get('settings'))['settings'] as { journal?: string } | undefined)?.journal)).toBe('logger');

  // Record a page while the logger is open.
  const logger = await openLogger(context, extensionId);
  server.route('site-a.test', '/hzt/dry-own.js', { type: 'text/javascript', body: 'fetch("/hzt/dry-api?x=1");' });
  server.route('site-a.test', '/hzt/dry-api', { type: 'application/json', body: '{}' });
  server.route('cdn.test', '/hzt/dry-lib.js', { type: 'text/javascript', body: '1;' });
  const site = await context.newPage();
  await site.goto(
    server.html(
      'site-a.test',
      '/m6-dry',
      `<!DOCTYPE html><script src="/hzt/dry-own.js"></script><script src="${server.url('cdn.test', '/hzt/dry-lib.js')}"></script>
       <img src="${server.url('cdn.test', '/hzt/hzasset.gif?t=dry')}"><img src="${server.url('ads.test', '/hzt/content-net?t=dry')}">`,
    ),
  );
  await expect(row(logger, server.url('site-a.test', '/hzt/dry-api?x=1'))).toHaveAttribute('data-outcome', 'allowed');
  // The logger writes the journal shortly after each request ends.
  const journalSize = () =>
    logger.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const r = indexedDB.open('hormuz');
          r.onsuccess = () => {
            const q = r.result.transaction('journal').objectStore('journal').getAll();
            q.onsuccess = () => resolve(q.result.filter((e) => typeof e === 'object').length);
          };
        }),
    );
  await expect.poll(journalSize).toBeGreaterThanOrEqual(6);
  await logger.close();

  const before = {
    rules: await sw.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id)),
    stored: await sw.evaluate(() => chrome.storage.local.get(['userFilters', 'subscriptions'])),
  };
  await dash.reload();
  await expect(dash.getByTestId('journal-count')).not.toContainText(/^0 /);
  await dash.getByTestId('try-text').fill('||cdn.test^*/dry-lib.js\n/hzt/dry-own.js$script\n/hzt/dry-api\n/hzt/content-net^\n||nowhere.test^\n');
  await dash.getByTestId('try-run').click();
  const result = dash.getByTestId('try-result');
  await expect(result).toBeVisible({ timeout: 20_000 });
  const hits = await dash.getByTestId('try-hit').evaluateAll((els) => els.map((e) => ({ url: (e as HTMLElement).dataset['url']!.replace(/:\d+\//, '/'), hints: (e as HTMLElement).dataset['hints'] })));
  expect(hits.sort((a, b) => a.url.localeCompare(b.url))).toEqual([
    { url: 'http://ads.test/hzt/content-net?t=dry', hints: '' },
    { url: 'http://cdn.test/hzt/dry-lib.js', hints: '' },
    { url: 'http://site-a.test/hzt/dry-api?x=1', hints: 'xhr' },
    { url: 'http://site-a.test/hzt/dry-own.js', hints: 'first_party_script' },
  ]);
  // One of them is blocked already (by the bundled test list).
  await expect(dash.getByTestId('try-summary')).toContainText('1 of them are blocked now');

  // Nothing changed: no rules, no filters, no subscription.
  await dash.waitForTimeout(500);
  expect(await sw.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id))).toEqual(before.rules);
  expect(await sw.evaluate(() => chrome.storage.local.get(['userFilters', 'subscriptions']))).toEqual(before.stored);
});

test('background observer: the journal records with the logger closed, and the firewall matrix lists hosts only it saw', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#tools`);
  await dash.getByTestId('journal-always').check();
  // The worker holds listeners now (the gate's job at its next start; startObserver at once).
  await expect.poll(() => sw.evaluate(() => chrome.webRequest?.onCompleted.hasListeners() ?? false)).toBe(true);

  const site = await context.newPage();
  // A request only the network saw: blocked, made from script, so neither an element nor resource timing names it.
  const url = server.html('site-a.test', '/m6-obs', `<!DOCTYPE html><script>fetch("${server.url('obs-only.test', '/hzt/x')}", { mode: "no-cors" }).catch(() => 0)</script>`);
  await setFirewall(sw, [{ scope: '*', dest: 'obs-only.test', type: '*', action: 'block' }]);
  await site.goto(url);
  await site.waitForTimeout(500);
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u.replace(/:\d+\//, '/') }))[0]!.id!, url);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html?tabId=${tabId}`);
  await popup.getByTestId('fw-advanced').click();
  await expect(popup.locator('[data-cell="*|obs-only.test"]')).toBeVisible({ timeout: 10_000 });

  // Off again: the listeners and the permission go.
  await dash.getByTestId('journal-off').check();
  await expect.poll(() => sw.evaluate(() => chrome.permissions.contains({ permissions: ['webRequest'] }))).toBe(false);
});
