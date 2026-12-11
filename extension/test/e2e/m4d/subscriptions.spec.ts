// M4d: subscribed lists, the budget planner, scriptlets from runtime sources
// (DESIGN.md sections 6, 8, 12, 16, 19.2).

import { expect, test, waitForReconcile, waitForRulesets, type BrowserContext, type Page, type Worker } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';
import { applyUserFilters, display, userStatus } from '../m4/support.ts';

const SLOT0 = { min: 200_000, max: 249_999 };

interface SubStatus {
  state: string;
  title?: string;
  counts?: { rules: number; overBudget: number; cosmeticOverBudget?: boolean };
  dropped?: Record<string, number>;
  scriptlets?: string;
}

const subStatus = (sw: Worker, url: string) => sw.evaluate(async (u) => ((await chrome.storage.local.get('subscriptions.status'))['subscriptions.status'] as Record<string, SubStatus> | undefined)?.[u], url);
const subRules = (sw: Worker, range = { min: 200_000, max: 999_999 }) => sw.evaluate(async (r) => (await chrome.declarativeNetRequest.getDynamicRules()).filter((x) => x.id >= r.min && x.id <= r.max), range);

function serve(server: TestServer, name: string, body: string, status = 200): string {
  server.route('lists.test', `/${name}`, { status, type: 'text/plain; charset=utf-8', body });
  return server.url('lists.test', `/${name}`);
}

async function dashboard(context: BrowserContext, sw: Worker, extensionId: string): Promise<Page> {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#lists`);
  return dash;
}

async function subscribe(dash: Page, url: string): Promise<void> {
  await dash.getByTestId('sub-url').fill(url);
  await dash.getByTestId('sub-add').click();
  await expect(dash.getByTestId('sub-message')).toContainText('Subscribed');
}

const updateNow = (dash: Page) => dash.evaluate(() => chrome.runtime.sendMessage({ type: 'lists.update', force: true }));

test('a subscribed list becomes rules in its slot, with its report, and its hiding filters apply', async ({ context, sw, server, extensionId }) => {
  const url = serve(server, 'sub-a.txt', '! Title: Test list A\n||sub-a1.test^\n||sub-a2.test^$image\n||popup.test^$popup\nsite-a.test##.hz-sub\n');
  const dash = await dashboard(context, sw, extensionId);
  await subscribe(dash, url);
  await expect.poll(() => subStatus(sw, url), { timeout: 15_000 }).toMatchObject({ state: 'ok', title: 'Test list A' });
  const s = (await subStatus(sw, url))!;
  expect(s.counts!.rules).toBe(2);
  expect(s.dropped).toMatchObject({ 'type-unsupported-only': 1 });
  const rules = await subRules(sw, SLOT0);
  expect(rules.length).toBe(2);
  await expect(dash.locator(`[data-sub="${url}"] [data-testid="sub-counts"]`)).toContainText('2 rules');

  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/sub-a', `<!DOCTYPE html><div class="hz-sub" id="sub">s</div>`));
  await expect.poll(() => display(page, 'sub')).toBe('hidden');
  expect(await page.evaluate((u) => fetch(u, { mode: 'no-cors' }).then(() => 'loaded', () => 'blocked'), server.url('sub-a1.test', '/hzt/hzasset.gif'))).toBe('blocked');

  // A failed update keeps the previous version.
  serve(server, 'sub-a.txt', 'gone', 404);
  const r = (await updateNow(dash)) as { summary: { subscriptions: Record<string, { result: string }> } };
  expect(r.summary.subscriptions[url]!.result).toBe('error');
  expect((await subRules(sw, SLOT0)).length).toBe(2);
});

test('a list larger than the remaining budget is cut at the boundary, and the order decides which one', async ({ context, sw, server, extensionId }) => {
  const big = serve(server, 'sub-big.txt', Array.from({ length: 17_000 }, (_, i) => `||b${i}.test/p${i}.js`).join('\n'));
  const small = serve(server, 'sub-small.txt', Array.from({ length: 2_000 }, (_, i) => `||s${i}.test/p${i}.js`).join('\n'));
  const dash = await dashboard(context, sw, extensionId);
  await subscribe(dash, big);
  await subscribe(dash, small);
  await expect.poll(async () => (await subStatus(sw, small))?.counts?.overBudget, { timeout: 30_000 }).toBe(1_100);
  expect((await subStatus(sw, big))!.counts!.overBudget).toBe(0);
  expect((await subRules(sw)).length).toBe(17_900);
  await expect(dash.locator(`[data-sub="${small}"] [data-testid="sub-over-budget"]`)).toBeVisible();

  await dash.locator(`[data-sub="${small}"] [data-testid="sub-up"]`).click();
  await expect.poll(async () => (await subStatus(sw, big))?.counts?.overBudget, { timeout: 30_000 }).toBe(1_100);
  expect((await subStatus(sw, small))!.counts!.overBudget).toBe(0);
  await expect(dash.getByTestId('planner')).toContainText('Subscribed lists: 17,900');
});

test('an untrusted list loses redirects, CSP, style rules and trusted scriptlets; trusting it converts them', async ({ context, sw, server, extensionId }) => {
  const url = serve(
    server,
    'sub-untrusted.txt',
    [`site-a.test##+js(trusted-set, hzTrusted, 1)`, `||d.test^$csp=script-src 'none'`, `||d.test/x.js$script,redirect=noopjs`, `site-a.test##.hz-d:style(color: red)`, `||d-ok.test^`].join('\n'),
  );
  const dash = await dashboard(context, sw, extensionId);
  await subscribe(dash, url);
  await expect.poll(() => subStatus(sw, url), { timeout: 15_000 }).toMatchObject({ state: 'ok' });
  expect((await subStatus(sw, url))!.dropped).toMatchObject({ 'untrusted:scriptlet': 1, 'untrusted:csp': 1, 'untrusted:redirect': 1, 'untrusted:action': 1 });
  await dash.locator(`[data-sub="${url}"] [data-testid="sub-trusted"]`).check();
  await expect.poll(async () => Object.keys((await subStatus(sw, url))?.dropped ?? {}).filter((k) => k.startsWith('untrusted'))).toEqual([]);
  expect((await subRules(sw)).some((r) => r.action.type === 'redirect')).toBe(true);
});

test('runtime scriptlets wait for "Allow User Scripts"; then the user\'s own, a subscription\'s and the user\'s exceptions apply', async ({ context, sw, server, extensionId }) => {
  const url = serve(server, 'sub-scriptlets.txt', 'site-a.test##+js(set-constant, hzSub, 9)\n');
  const dash = await dashboard(context, sw, extensionId);
  await subscribe(dash, url);
  await applyUserFilters(sw, 'site-a.test##+js(set-constant, hzMine, 5)\nsite-a.test#@#+js(set-constant, hzAdsEnabled, false)\n');
  // Both the scriptlet and the exception to a bundled one wait for user scripts.
  expect((await userStatus(sw)).problems).toEqual([
    expect.objectContaining({ n: 1, state: 'pending', reason: 'needs-user-scripts' }),
    expect.objectContaining({ n: 2, state: 'pending', reason: 'needs-user-scripts' }),
  ]);
  await expect.poll(async () => (await subStatus(sw, url))?.scriptlets, { timeout: 15_000 }).toBe('needs-user-scripts');
  const page = await context.newPage();
  const pageUrl = server.html('site-a.test', '/sub-scriptlets', '<!DOCTYPE html><p>s</p>');
  const globals = () => page.evaluate(() => ['hzMine', 'hzSub', 'hzAdsEnabled'].map((k) => (window as unknown as Record<string, unknown>)[k] ?? null));
  await page.goto(pageUrl);
  expect(await globals()).toEqual([null, null, false]);

  const ext = await context.newPage();
  await ext.goto(`chrome://extensions/?id=${extensionId}`);
  await ext.locator('extensions-toggle-row#allow-user-scripts cr-toggle').click();
  await ext.close();
  await expect.poll(() => sw.evaluate(() => typeof chrome.userScripts)).toBe('object');
  await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile' }));
  expect((await userStatus(sw)).problems).toEqual([]);
  expect((await subStatus(sw, url))!.scriptlets).toBe('active');
  await page.reload();
  await expect.poll(globals).toEqual([5, 9, null]);
});

test('hiding data over the 8 MB limit is left out for that list only, and the Lists tab says so', async ({ context, sw, server, extensionId }) => {
  test.setTimeout(120_000);
  const huge = serve(server, 'sub-huge.txt', Array.from({ length: 340_000 }, (_, i) => `site-a.test##.hz-huge-${i}-with-a-long-class-name`).join('\n'));
  const small = serve(server, 'sub-small-cs.txt', 'site-a.test##.hz-small\n');
  const dash = await dashboard(context, sw, extensionId);
  await subscribe(dash, huge);
  await subscribe(dash, small);
  await expect.poll(async () => (await subStatus(sw, small))?.state, { timeout: 60_000 }).toBe('ok');
  await expect.poll(async () => (await subStatus(sw, huge))?.counts?.cosmeticOverBudget, { timeout: 60_000 }).toBe(true);
  expect((await subStatus(sw, small))!.counts!.cosmeticOverBudget).toBeUndefined();
  await expect(dash.locator(`[data-sub="${huge}"]`)).toContainText('did not fit the space for hiding data');
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/sub-huge', '<!DOCTYPE html><div class="hz-huge-7-with-a-long-class-name" id="huge">h</div><div class="hz-small" id="small">s</div>'));
  await expect.poll(() => display(page, 'small')).toBe('hidden');
  expect(await display(page, 'huge')).toBe('visible');
});
