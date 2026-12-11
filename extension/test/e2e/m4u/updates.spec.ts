// M4u: list updates (DESIGN.md section 21), against versions of the test
// ruleset's list served by the test server.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { copyExtension, DIST_TEST, expect, getServiceWorker, launchWithExtension, test, waitForReconcile, waitForRulesets, type BrowserContext, type Page, type Worker } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';
import { display } from '../m4/support.ts';

const FIXTURE = readFileSync(path.resolve(import.meta.dirname, '..', '..', 'fixtures', 'lists', 'test-content.txt'), 'utf8');
const LIST_URL = 'https://lists.example/test-content.txt';
const RANGE = { min: 1_000_000, max: 9_999_999 };

/** A newer version of the fixture list: lines removed and lines added. */
function version(remove: string[], add: string[]): string {
  return `${FIXTURE.split('\n').filter((l) => !remove.includes(l.trim())).join('\n').trimEnd()}\n${add.join('\n')}\n`;
}

const V2 = version(['||important.test^$important', 'sub.site-a.test#@#.hz-ad', 'site-a.test##.hz-late'], ['||added.test^', 'site-a.test##.hz-new']);

/** Serves `body` as the list, with an ETag and conditional requests. Returns the request log. */
function serve(server: TestServer, body: string, type = 'text/plain; charset=utf-8'): void {
  const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
  server.route('lists.test', '/test-content.txt', (_u, req) => (req.headers['if-none-match'] === etag ? { status: 304, headers: { etag } } : { type, body, headers: { etag } }));
}

async function setup(context: BrowserContext, sw: Worker, server: TestServer, extensionId: string): Promise<Page> {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  await sw.evaluate((to) => chrome.storage.local.set({ 'test.listUrlPrefix': { from: 'https://lists.example/', to } }), `${server.origin('lists.test')}/`);
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#lists`);
  // The redirection is test plumbing outside the configuration, so it does not
  // run the reconciler by itself; the rule letting the extension reach the list host comes with this run.
  await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile' }));
  return dash;
}

const updateNow = (dash: Page) =>
  dash.evaluate(() => chrome.runtime.sendMessage({ type: 'lists.update', force: true })) as Promise<{ ok: boolean; summary: { rulesets: Record<string, { result: string; error?: string }> } }>;

const status = (sw: Worker) => sw.evaluate(async () => ((await chrome.storage.local.get('lists.status'))['lists.status'] as Record<string, { state: string; reason?: string; counts?: Record<string, number>; scriptlets?: string }>)?.['test-content']);
const updateRules = (sw: Worker) => sw.evaluate(async (r) => (await chrome.declarativeNetRequest.getDynamicRules()).filter((x) => x.id >= r.min && x.id <= r.max), RANGE);
const disabled = (sw: Worker) => sw.evaluate(() => chrome.declarativeNetRequest.getDisabledRuleIds({ rulesetId: 'test-content' }));

async function probe(page: Page, server: TestServer, host: string, tag: string): Promise<string> {
  return page.evaluate((u) => fetch(u, { mode: 'no-cors', cache: 'no-store' }).then(() => 'loaded', () => 'blocked'), server.url(host, `/hzt/hzasset.gif?t=${tag}`));
}

/** A rule as JSON without its id, keys sorted (Chrome returns dynamic rules with its own key order). */
const ruleKey = (r: Record<string, unknown>) => {
  const { id: _id, ...rest } = r;
  return JSON.stringify(rest, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v));
};

test('an update changes exactly what the new list changes: network rules, hiding rules and exceptions', async ({ context, sw, server, extensionId }) => {
  const dash = await setup(context, sw, server, extensionId);
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/u1', '<!DOCTYPE html><p>u1</p>'));
  expect(await probe(page, server, 'important.test', 'before')).toBe('blocked');
  expect(await probe(page, server, 'added.test', 'before')).toBe('loaded');

  serve(server, V2);
  const r = await updateNow(dash);
  expect(r.summary.rulesets['test-content']).toEqual({ result: 'changed' });
  // ||added.test^ merges with the bundled ||lists.test^ into one rule, so that rule is replaced too:
  // two bundled rules disabled (it and the $important one), one merged rule added.
  expect(await status(sw)).toMatchObject({ state: 'updated', counts: { added: 1, disabled: 2 } });

  expect(await probe(page, server, 'important.test', 'after')).toBe('loaded');
  expect(await probe(page, server, 'added.test', 'after')).toBe('blocked');

  // The rules in force equal a fresh compile of the new text.
  const effective = await sw.evaluate(
    async (range) => {
      const path = chrome.runtime.getManifest().declarative_net_request!.rule_resources.find((x) => x.id === 'test-content')!.path;
      const stat = (await (await fetch(chrome.runtime.getURL(path))).json()) as { id: number }[];
      const off = new Set(await chrome.declarativeNetRequest.getDisabledRuleIds({ rulesetId: 'test-content' }));
      const dyn = (await chrome.declarativeNetRequest.getDynamicRules()).filter((x) => x.id >= range.min && x.id <= range.max);
      return [...stat.filter((x) => !off.has(x.id)), ...dyn];
    },
    RANGE,
  );
  const fresh = await sw.evaluate(
    (text) => (globalThis as unknown as { __hzProbe: { compileRules(l: unknown): Promise<unknown[]> } }).__hzProbe.compileRules([{ id: 'test-content', text }]),
    `! hormuz-source: ${LIST_URL}\n${V2.trimEnd()}\n`,
  );
  expect((effective as Record<string, unknown>[]).map(ruleKey).sort()).toEqual((fresh as Record<string, unknown>[]).map(ruleKey).sort());

  // Cosmetic: added hides, removed no longer hides, a removed exception lets the bundled filter hide again.
  await page.goto(server.html('site-a.test', '/u1-cosmetic', '<!DOCTYPE html><div class="hz-new" id="new">n</div><div class="hz-late" id="late">l</div><div class="hz-ad" id="ad">a</div>'));
  await expect.poll(() => display(page, 'new')).toBe('hidden');
  expect(await display(page, 'late')).toBe('visible');
  expect(await display(page, 'ad')).toBe('hidden');
  await page.goto(server.html('sub.site-a.test', '/u1-sub', '<!DOCTYPE html><div class="hz-ad" id="ad">a</div>'));
  await expect.poll(() => display(page, 'ad')).toBe('hidden');
});

test('updated scriptlets run with "Allow User Scripts" on; without it the packaged ones stay and the Lists tab says why', async ({ context, sw, server, extensionId }) => {
  const dash = await setup(context, sw, server, extensionId);
  serve(server, version(['site-a.test##+js(set-constant, hzAdsEnabled, false)'], ['site-a.test##+js(set-constant, hzUpdated, 7)']));
  await updateNow(dash);
  expect(await status(sw)).toMatchObject({ state: 'updated', scriptlets: 'needs-user-scripts' });
  const page = await context.newPage();
  const url = server.html('site-a.test', '/u2', '<!DOCTYPE html><p>u2</p>');
  await page.goto(url);
  const globals = () => page.evaluate(() => [(window as unknown as Record<string, unknown>)['hzAdsEnabled'], (window as unknown as Record<string, unknown>)['hzUpdated']]);
  expect(await globals()).toEqual([false, undefined]);
  await dash.reload();
  await expect(dash.getByTestId('update-needs-user-scripts')).toBeVisible();

  // Switch on "Allow User Scripts" (as the user would on the extension's details page).
  const ext = await context.newPage();
  await ext.goto(`chrome://extensions/?id=${extensionId}`);
  await ext.locator('extensions-toggle-row#allow-user-scripts cr-toggle').click();
  await ext.close();
  await expect.poll(() => sw.evaluate(() => typeof chrome.userScripts)).toBe('object');
  await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile' }));
  expect(await status(sw)).toMatchObject({ scriptlets: 'updated' });
  await page.reload();
  await expect.poll(globals).toEqual([undefined, 7]);
});

test('the update stays in force after a browser restart, and an unchanged list is not compiled again', async ({ server }) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-m4u-restart-'));
  const ext = await copyExtension(DIST_TEST);
  try {
    let context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    let sw = await getServiceWorker(context);
    const extensionId = new URL(sw.url()).host;
    const dash = await setup(context, sw, server, extensionId);
    serve(server, V2);
    await updateNow(dash);
    const before = { rules: (await updateRules(sw)).length, disabled: await disabled(sw) };
    expect(before.rules).toBe(1);
    expect(before.disabled.length).toBe(2);
    await context.close();

    const since = Date.now();
    context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    sw = await getServiceWorker(context);
    await waitForReconcile(sw, since);
    expect({ rules: (await updateRules(sw)).length, disabled: await disabled(sw) }).toEqual(before);
    expect(await sw.evaluate(() => (globalThis as { __hzCompilerLoads?: number }).__hzCompilerLoads ?? 0)).toBe(0);
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(ext, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

test('automatic updates come from the alarm with no page open; manual mode waits for Update now', async ({ context, sw, server, extensionId }) => {
  const dash = await setup(context, sw, server, extensionId);
  serve(server, V2);
  // The file is due now (as if last checked long ago).
  const makeDue = () =>
    sw.evaluate((u) => chrome.storage.local.set({ 'lists.fetch': { [u]: { sha256: '', bytes: 0, fetchedAt: 0, checkedAt: 0, interval: 14_400_000, failures: 0 } } }), LIST_URL);

  await dash.evaluate(() => chrome.storage.local.set({ settings: { schemaVersion: 1, listUpdates: 'manual' } }));
  await makeDue();
  await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile' }));
  expect(await sw.evaluate(() => chrome.alarms.get('hz-lists'))).toBeUndefined();
  await new Promise((r) => setTimeout(r, 2_500));
  expect((await updateRules(sw)).length).toBe(0);

  await dash.evaluate(() => chrome.storage.local.set({ settings: { schemaVersion: 1, listUpdates: 'auto' } }));
  await waitForReconcile(sw, Date.now() - 100);
  for (const p of context.pages()) await p.close();
  await expect.poll(() => updateRules(sw), { timeout: 15_000 }).toHaveLength(1);
  expect(await status(sw)).toMatchObject({ state: 'updated' });
});

test('requests: no cookies, a conditional request the second time, a 304 changes nothing, and a blocked list host stays reachable for the extension only', async ({ context, sw, server, extensionId }) => {
  const dash = await setup(context, sw, server, extensionId);
  server.route('lists.test', '/set-cookie', { type: 'text/html', body: '<p>cookie</p>', headers: { 'set-cookie': 'hz=1; Path=/' } });
  const page = await context.newPage();
  await page.goto(server.url('lists.test', '/set-cookie'));
  serve(server, V2);
  await updateNow(dash);
  const rulesAfterFirst = await updateRules(sw);
  await updateNow(dash);
  const hits = server.hitsFor('lists.test', '/test-content.txt');
  expect(hits.length).toBe(2);
  expect(hits[0]!.headers['if-none-match']).toBeUndefined();
  expect(hits[1]!.headers['if-none-match']).toMatch(/^"/);
  expect(hits.every((h) => h.headers.cookie === undefined)).toBe(true);
  expect(await updateRules(sw)).toEqual(rulesAfterFirst);
  // A bundled filter blocks lists.test: web pages stay blocked from it.
  await page.goto(server.html('site-a.test', '/u5', '<!DOCTYPE html><p>u5</p>'));
  expect(await page.evaluate((u) => fetch(u, { mode: 'no-cors' }).then(() => 'loaded', () => 'blocked'), server.url('lists.test', '/test-content.txt'))).toBe('blocked');
});

test('refused downloads and updates keep the previous version; too large a delta asks for a rebuild', async ({ context, sw, server, extensionId }) => {
  const dash = await setup(context, sw, server, extensionId);
  serve(server, V2);
  await updateNow(dash);
  const good = await updateRules(sw);
  expect(good.length).toBe(1);

  for (const [body, type] of [
    ['<!DOCTYPE html><title>Log in to the Wi-Fi</title>', 'text/html'],
    ['', 'text/plain'],
    ['! Title: tiny\n||a.test^\n', 'text/plain'],
  ] as const) {
    serve(server, body, type);
    const r = await updateNow(dash);
    expect(r.summary.rulesets['test-content']!.result).toBe('error');
    expect(await updateRules(sw)).toEqual(good);
  }

  // Under 80 % of the build's network filters, padded to the same size.
  const net = FIXTURE.split('\n').filter((l) => /^(\|\||@@)/.test(l.trim()));
  const truncated = version(net.slice(1), [`! ${'x'.repeat(400)}`]);
  serve(server, truncated);
  await updateNow(dash);
  expect(await status(sw)).toMatchObject({ state: 'refused', reason: 'looks-truncated' });
  expect(await updateRules(sw)).toEqual(good);

  // More added rules than the update budget allows.
  serve(server, version([], Array.from({ length: 4_001 }, (_, i) => `||h${i}.test/p${i}.js`)));
  await updateNow(dash);
  expect(await status(sw)).toMatchObject({ state: 'over-budget' });
  expect(await updateRules(sw)).toEqual(good);
  await dash.reload();
  await expect(dash.locator('[data-update-ruleset="test-content"] [data-testid="update-line"]')).toContainText('npm run update-lists');
});

test('"Use the bundled version" takes the delta back and stops updates; switching it off restores them', async ({ context, sw, server, extensionId }) => {
  const dash = await setup(context, sw, server, extensionId);
  serve(server, V2);
  await updateNow(dash);
  expect((await updateRules(sw)).length).toBe(1);
  await dash.reload();
  const box = dash.locator('[data-update-ruleset="test-content"] [data-testid="update-use-bundled"]');
  await box.check();
  await expect.poll(() => updateRules(sw)).toHaveLength(0);
  expect(await disabled(sw)).toEqual([]);
  expect((await updateNow(dash)).summary.rulesets['test-content']).toEqual({ result: 'skipped' });
  await box.uncheck();
  await expect.poll(() => updateRules(sw)).toHaveLength(1);
  expect((await disabled(sw)).length).toBe(2);
});

test('texts recorded for another build are not used', async ({ context, sw, server, extensionId }) => {
  const dash = await setup(context, sw, server, extensionId);
  serve(server, V2);
  await updateNow(dash);
  expect((await updateRules(sw)).length).toBe(1);
  await sw.evaluate(async () => {
    const all = (await chrome.storage.local.get('lists.state'))['lists.state'] as Record<string, { build: string }>;
    all['test-content']!.build = 'an older build';
    await chrome.storage.local.set({ 'lists.state': all });
  });
  await expect.poll(() => updateRules(sw)).toHaveLength(0);
  expect(await status(sw)).toMatchObject({ state: 'bundled' });
  // The next check downloads again for this build.
  expect((await updateNow(dash)).summary.rulesets['test-content']!.result).toBe('changed');
  expect((await updateRules(sw)).length).toBe(1);
});

test('with Full Blockade on, lists still update', async ({ context, sw, server, extensionId }) => {
  const dash = await setup(context, sw, server, extensionId);
  await sw.evaluate(() => chrome.storage.local.set({ settings: { schemaVersion: 1, blockade: true } }));
  await waitForReconcile(sw, Date.now() - 100);
  serve(server, V2);
  expect((await updateNow(dash)).summary.rulesets['test-content']).toEqual({ result: 'changed' });
  expect((await updateRules(sw)).length).toBe(1);
});
