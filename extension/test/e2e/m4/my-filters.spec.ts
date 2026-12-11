// M4: the user's own filters (DESIGN.md section 19.1 to 19.3, 19.10).

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  copyExtension,
  DIST_TEST,
  expect,
  getServiceWorker,
  launchWithExtension,
  tabIdOf,
  test,
  waitForReconcile,
  waitForRulesets,
  WorkerMonitor,
  type Worker,
} from '../support/fixtures.ts';
import { applyUserFilters, display, inContentScript, popupFor, sha256, userRules, userStatus } from './support.ts';

const fetchStatus = (sw: Worker, url: string) =>
  sw.evaluate(async (u) => {
    // The extension's own requests are subject to its rules too (section 2).
    try {
      return (await fetch(u, { cache: 'no-store' })).status;
    } catch {
      return 'blocked';
    }
  }, url);

test('a user network filter blocks within a second of saving, and a user exception beats a bundled $important filter', async ({ context, sw, server }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const page = await context.newPage();
  const pageUrl = server.html('site-a.test', '/m4-net', '<!DOCTYPE html><p>net</p>');
  await page.goto(pageUrl);
  const probe = (host: string, tag: string) =>
    page.evaluate(async (u) => fetch(u, { cache: 'no-store', mode: 'no-cors' }).then(() => 'loaded', () => 'blocked'), server.url(host, `/hzt/hzasset.gif?t=${tag}`));

  expect(await probe('cdn.test', 'before')).toBe('loaded');
  expect(await probe('important.test', 'before')).toBe('blocked');

  const t0 = Date.now();
  await sw.evaluate(() => chrome.storage.local.set({ userFilters: { text: '||cdn.test^\n@@||important.test^\n', updatedAt: Date.now() } }));
  await expect.poll(() => probe('cdn.test', `poll-${Date.now()}`), { timeout: 5_000, intervals: [50] }).toBe('blocked');
  const elapsed = Date.now() - t0;
  test.info().annotations.push({ type: 'save to block, ms', description: String(elapsed) });
  expect(elapsed).toBeLessThan(1_000);
  expect(await probe('important.test', 'after')).toBe('loaded');

  const rules = await userRules(sw);
  expect(rules.map((r) => [r.id, r.priority, r.action.type])).toEqual([
    [100000, 110, 'block'],
    [100001, 120, 'allow'],
  ]);
});

test('user cosmetic filters hide before first paint with the worker asleep, and a user exception shows what a list hides', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const status = await applyUserFilters(sw, 'site-a.test##.hz-user\nsite-a.test#@#.hz-ad\n##.hz-everywhere\nsite-a.test,~sub.site-a.test##.hz-not-sub\n');
  expect(status.ok).toBe(true);
  // "Allow User Scripts" is off in the test browser: none of this needs it.
  expect(await sw.evaluate(() => typeof chrome.userScripts)).toBe('undefined');

  const monitor = await WorkerMonitor.attach(context, extensionId);
  await monitor.stop();
  const page = await context.newPage();
  await page.goto(
    server.html(
      'site-a.test',
      '/m4-paint',
      `<!DOCTYPE html><div class="hz-user" id="user">user</div><div class="hz-ad" id="ad">list</div><div class="hz-everywhere" id="every">every</div><div class="hz-not-sub" id="notsub">x</div><div id="control">c</div>
       <script>requestAnimationFrame(() => { window.hzFirstFrame = getComputedStyle(document.getElementById('user')).display; });</script>`,
    ),
  );
  // The first animation frame runs just before the first paint.
  await expect.poll(() => page.evaluate(() => (window as unknown as { hzFirstFrame?: string }).hzFirstFrame)).toBe('none');
  expect(await display(page, 'ad')).toBe('visible');
  expect(await display(page, 'every')).toBe('hidden');
  expect(await display(page, 'notsub')).toBe('hidden');
  expect(await display(page, 'control')).toBe('visible');

  await page.goto(server.html('sub.site-a.test', '/m4-sub', '<!DOCTYPE html><div class="hz-not-sub" id="notsub">x</div><div class="hz-user" id="user">u</div>'));
  await expect.poll(() => display(page, 'user')).toBe('hidden');
  expect(await display(page, 'notsub')).toBe('visible');
  await monitor.detach();
});

test('the user filter is in place at parse time once the data is ready', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  await applyUserFilters(sw, 'site-a.test##.hz-user\n');
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/m4-parse', `<!DOCTYPE html><div class="hz-user" id="user">user</div><script>setTimeout(() => { window.hzSoon = getComputedStyle(document.getElementById('user')).display; }, 0);</script>`));
  await expect.poll(() => page.evaluate(() => (window as unknown as { hzSoon?: string }).hzSoon)).toBe('none');
});

test('storage.session holds only runtime cosmetic data, and an invalid entry written there is not applied', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  await applyUserFilters(sw, 'site-a.test##.hz-user\n');
  const keys = await sw.evaluate(() => chrome.storage.session.getKeys());
  expect(keys.length).toBeGreaterThan(0);
  expect(keys.every((k) => k.startsWith('cs:'))).toBe(true);

  // As a compromised page process could: write straight into storage.session.
  await sw.evaluate(() =>
    chrome.storage.session.set({
      'cs:site-b.test': {
        s: ['.hz-direct', { s: '.hz-leak', a: { type: 'style', declarations: 'background: url(http://ads.test/hzt/hzasset.gif?t=leak)' } }, 'a{}body{display:none}'],
      },
    }),
  );
  const page = await context.newPage();
  await page.goto(server.html('site-b.test', '/m4-tamper', '<!DOCTYPE html><div class="hz-direct" id="direct">d</div><div class="hz-leak" id="leak">l</div><p id="body">b</p>'));
  await expect.poll(() => display(page, 'direct')).toBe('hidden');
  await page.waitForTimeout(300);
  expect(await display(page, 'leak')).toBe('visible');
  expect(await display(page, 'body')).toBe('visible');
  expect(server.hit('ads.test', '/hzt/hzasset.gif?t=leak')).toBe(false);
});

test('a content script may not ask the worker to reconcile', async ({ context, sw, server }) => {
  const before = await waitForReconcile(sw);
  const page = await context.newPage();
  const url = server.html('site-a.test', '/m4-sender', '<!DOCTYPE html><p>s</p>');
  await page.goto(url);
  const answer = await inContentScript(sw, await tabIdOf(sw, url), () => chrome.runtime.sendMessage({ type: 'reconcile' }).then((r) => r ?? 'no answer', (e: unknown) => `error: ${String(e)}`));
  expect(answer === 'no answer' || String(answer).startsWith('error')).toBe(true);
  const after = await sw.evaluate(async () => ((await chrome.storage.local.get('reconciler'))['reconciler'] as { at: number }).at);
  expect(after).toBe(before.at);
});

test('Chrome-refused regexes, over-budget lines and scriptlets are reported, and the rest applies', async ({ sw }) => {
  await waitForReconcile(sw);
  const refusedRegex = String.raw`/^https:\/\/[a-z]{16,}\.s3\.[-a-z]+1\.amazonaws\.com\/[a-z]{66,}(?:\/[a-z]{45})?\.html/`;
  const many = Array.from({ length: 5_001 }, (_, i) => `||h${i}.example^`).join('\n');
  await applyUserFilters(sw, `${refusedRegex}\nsite-a.test##+js(set-constant, hzUser, 1)\n||popup.example^$popup\n${many}\n`);
  const s = await userStatus(sw);
  const byLine = new Map(s.problems.map((p) => [p.n, p]));
  expect(byLine.get(1)).toMatchObject({ state: 'dropped' });
  expect(byLine.get(1)!.reason).toContain('regex-chromium');
  expect(byLine.get(2)).toMatchObject({ state: 'pending', reason: 'needs-user-scripts' });
  expect(byLine.get(3)?.state).toBe('dropped');
  expect(byLine.get(5_004)).toMatchObject({ state: 'over-budget' });
  expect(s.counts['overBudget']).toBe(1);
  expect(s.counts['rules']).toBe(5_000);
  expect((await userRules(sw)).length).toBe(5_000);
});

test('stopping the worker in the middle of a compile keeps the old rules; the next run finishes the job', async ({ context, sw, extensionId }) => {
  await waitForReconcile(sw);
  await applyUserFilters(sw, '||old.example^\n');
  const monitor = await WorkerMonitor.attach(context, extensionId);
  const big = `${Array.from({ length: 4_000 }, (_, i) => `||n${i}.example^$script,domain=s${i}.example`).join('\n')}\n`;
  await sw.evaluate((t) => chrome.storage.local.set({ userFilters: { text: t, updatedAt: Date.now() } }), big);
  await new Promise((r) => setTimeout(r, 30));
  await monitor.stop();
  // Read through an extension page: the stopped worker cannot be evaluated in.
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  const count = () => dash.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 100_000 && r.id <= 199_999).length);
  // Either the old rule set or the new one: never empty, never a mix.
  expect([1, 4_000]).toContain(await count());
  const s = await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile' }));
  expect(s).toMatchObject({ ok: true });
  expect(await count()).toBe(4_000);
  expect(await dash.evaluate(async () => ((await chrome.storage.local.get('userFilters.status'))['userFilters.status'] as { counts: { rules: number } }).counts.rules)).toBe(4_000);
  await monitor.detach();
});

test('after a browser restart the user filters still apply, tmp. keys are gone, and unchanged filters load no WASM', async ({ server }) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-m4-restart-'));
  const ext = await copyExtension(DIST_TEST);
  try {
    let context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    let sw = await getServiceWorker(context);
    await waitForRulesets(sw);
    await waitForReconcile(sw);
    await applyUserFilters(sw, 'site-a.test##.hz-user\n||cdn.test^$image\n');
    await sw.evaluate(() => chrome.storage.local.set({ 'tmp.something': 1 }));
    await context.close();

    const since = Date.now();
    context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    sw = await getServiceWorker(context);
    // The harness installs the extension afresh at every start (section 2), so
    // its content scripts are registered again by the first run.
    await waitForReconcile(sw, since);
    const page = await context.newPage();
    await page.goto(server.html('site-a.test', '/m4-restart', `<!DOCTYPE html><div class="hz-user" id="user">u</div><img id="img" src="${server.url('cdn.test', '/hzt/hzasset.gif?t=restart')}">`));
    await expect.poll(() => display(page, 'user'), { timeout: 10_000 }).toBe('hidden');
    expect(server.hit('cdn.test', '/hzt/hzasset.gif?t=restart')).toBe(false);
    expect(await sw.evaluate(async () => (await chrome.storage.local.getKeys()).filter((k) => k.startsWith('tmp.')))).toEqual([]);
    expect(await sw.evaluate(() => (globalThis as { __hzCompilerLoads?: number }).__hzCompilerLoads ?? 0)).toBe(0);
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(ext, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

test('with storage.session empty (as after a browser start), a page asks the worker and still gets the user filters', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  await applyUserFilters(sw, 'site-a.test##.hz-user\n');
  await sw.evaluate(() => chrome.storage.session.clear());
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/m4-empty-session', '<!DOCTYPE html><div class="hz-user" id="user">u</div>'));
  await expect.poll(() => display(page, 'user')).toBe('hidden');
  expect(await sw.evaluate(async () => !!(await chrome.storage.session.get('cs:ready'))['cs:ready'])).toBe(true);
});

test('My filters: per-line status, Apply, Revert and Import', async ({ context, sw, extensionId }) => {
  await waitForReconcile(sw);
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#filters`);
  const editor = dash.getByTestId('filters-editor');
  await editor.fill('||good.example^\n||bad.example^$popup\n!~ site-a.test##.old\n');
  await expect(dash.locator('.gutter [data-line="1"]')).toHaveAttribute('data-state', 'ok');
  await expect(dash.locator('.gutter [data-line="2"]')).toHaveAttribute('data-state', 'dropped');
  await expect(dash.locator('.gutter [data-line="3"]')).toHaveAttribute('data-state', 'off');
  await expect(dash.getByTestId('filters-problems')).toContainText('Line 2');

  await dash.getByTestId('filters-apply').click();
  await expect(dash.getByTestId('filters-message')).toHaveText(/Applied/);
  expect((await userRules(sw)).length).toBe(1);

  await editor.fill('||other.example^\n');
  await dash.getByTestId('filters-revert').click();
  await expect(editor).toHaveValue('||good.example^\n||bad.example^$popup\n!~ site-a.test##.old\n');

  await dash.getByTestId('filters-import-file').setInputFiles({ name: 'my-filters.txt', mimeType: 'text/plain', buffer: Buffer.from('! uBO My filters\r\nexample.org##.imported\r\n') });
  await expect(editor).toHaveValue('||good.example^\n||bad.example^$popup\n!~ site-a.test##.old\n! uBO My filters\nexample.org##.imported\n');
  await dash.getByTestId('filters-apply').click();
  await expect(dash.getByTestId('filters-message')).toHaveText(/Applied/);
  expect((await userStatus(sw)).scopes['example.org']).toEqual([5]);
});

test("popup: the site's rules, switched off, deleted and undone", async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const text = ['||everywhere.example^', 'www.site-a.test##.www-only', 'site-a.test##.parent', 'site-a.*##.entity', 'site-b.test##.other', '||cdn.test^$domain=site-a.test', ''].join('\n');
  await applyUserFilters(sw, text);
  const page = await context.newPage();
  const url = server.html('www.site-a.test', '/m4-popup', '<!DOCTYPE html><div class="parent" id="parent">p</div>');
  await page.goto(url);
  await expect.poll(() => display(page, 'parent')).toBe('hidden');
  const popup = await popupFor(context, extensionId, await tabIdOf(sw, url));
  await expect(popup.getByTestId('site-rules-toggle')).toHaveText('Your rules on this site (4)');
  await popup.getByTestId('site-rules-toggle').click();
  const list = popup.getByTestId('site-rules-list');
  await expect(list.locator('li[data-line] code')).toHaveText(['www.site-a.test##.www-only', 'site-a.test##.parent', 'site-a.*##.entity', '||cdn.test^$domain=site-a.test']);

  // Switch the parent-domain rule off.
  await list.locator('li[data-line="3"] [data-testid="site-rule-on"]').click();
  await expect(popup.getByTestId('reload')).toBeVisible();
  expect((await sw.evaluate(async () => ((await chrome.storage.local.get('userFilters'))['userFilters'] as { text: string }).text)).split('\n')[2]).toBe('!~ site-a.test##.parent');
  await page.reload();
  await page.waitForTimeout(200);
  expect(await display(page, 'parent')).toBe('visible');

  // Delete the entity rule, then undo.
  await expect(list.locator('li[data-line="4"]')).toBeVisible();
  await list.locator('li[data-line="4"] [data-testid="site-rule-delete"]').click();
  await expect(list.locator('li[data-line] code')).toHaveText(['www.site-a.test##.www-only', 'site-a.test##.parent', '||cdn.test^$domain=site-a.test']);
  await popup.getByTestId('site-rules-undo').click();
  await expect(list.locator('li[data-line] code')).toHaveText(['www.site-a.test##.www-only', 'site-a.test##.parent', 'site-a.*##.entity', '||cdn.test^$domain=site-a.test']);
  const stored = await sw.evaluate(async () => ((await chrome.storage.local.get('userFilters'))['userFilters'] as { text: string }).text);
  expect(sha256(stored)).toBe(sha256(text.replace('site-a.test##.parent', '!~ site-a.test##.parent')));
});
