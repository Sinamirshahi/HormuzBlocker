// M4c: reveal (DESIGN.md section 19.9).

import { expect, tabIdOf, test, waitForReconcile, waitForRulesets, type Page } from '../support/fixtures.ts';
import { applyUserFilters, display } from '../m4/support.ts';
import { clickControl, extensionPage, inspect, isolated, startTool, userFiltersText, waitForTool } from '../m4b/support.ts';

const PAGE = `<!DOCTYPE html><html><body>
  <div class="hz-ad" id="ad">from a list</div>
  <div class="hz-sponsor" id="sponsor">Sponsored post</div>
  <div class="hz-mine" id="mine">my own rule</div>
  <div id="control">control</div>
</body></html>`;

interface RevealState {
  mode: string;
  rows: { selector: string; sources: string[]; count: number; filter?: string; list?: string; line?: number; done?: string }[];
}

const state = async (sw: Parameters<typeof inspect>[0], tabId: number) => (await inspect(sw, tabId)).state as unknown as RevealState;
const all = (page: Page) => Promise.all(['ad', 'sponsor', 'mine', 'control'].map((id) => display(page, id)));

test('reveal shows what is hidden and by which filter; "Keep showing" saves an exception; Done hides the rest again', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  await applyUserFilters(sw, 'site-a.test##.hz-mine\n');
  const page = await context.newPage();
  const url = server.html('site-a.test', '/reveal', PAGE);
  await page.goto(url);
  await expect.poll(() => all(page)).toEqual(['hidden', 'hidden', 'hidden', 'visible']);
  const tabId = await tabIdOf(sw, url);
  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'reveal');
  await waitForTool(sw, tabId, 'reveal');
  await expect.poll(() => all(page)).toEqual(['visible', 'visible', 'visible', 'visible']);
  await expect.poll(async () => (await state(sw, tabId)).rows.find((r) => r.selector === '.hz-ad')?.list).toBe('Test: content');
  const rows = (await state(sw, tabId)).rows;
  const ad = rows.find((r) => r.selector === '.hz-ad')!;
  expect(ad).toMatchObject({ sources: ['test-content'], count: 1, filter: 'site-a.test##.hz-ad' });
  expect(ad.line).toBeGreaterThan(0);
  expect(rows.find((r) => r.selector.startsWith('.hz-sponsor'))).toMatchObject({ sources: ['test-content'], count: 1 });
  expect(rows.find((r) => r.selector === '.hz-mine')).toMatchObject({ sources: ['user'], count: 1 });

  const i = rows.findIndex((r) => r.selector === '.hz-ad');
  await clickControl(page, sw, tabId, `keep-${i}`);
  await expect.poll(async () => (await state(sw, tabId)).rows[i]!.done).toBe('kept');
  expect(await userFiltersText(sw)).toContain('site-a.test#@#.hz-ad');
  await clickControl(page, sw, tabId, 'done');
  await expect.poll(async () => (await inspect(sw, tabId)).tool).toBeUndefined();
  await expect.poll(() => all(page)).toEqual(['visible', 'hidden', 'hidden', 'visible']);
  // The page cannot see the hiding: it is back in a user-origin sheet.
  await expect.poll(() => page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);

  await waitForReconcile(sw, Date.now() - 2_000);
  await page.reload();
  await expect.poll(() => all(page)).toEqual(['visible', 'hidden', 'hidden', 'visible']);
});

test('for the user\'s own rule reveal offers "Delete this rule", which Undo takes back', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  await applyUserFilters(sw, 'site-a.test##.hz-mine\n');
  const page = await context.newPage();
  const url = server.html('site-a.test', '/reveal-mine', PAGE);
  await page.goto(url);
  const tabId = await tabIdOf(sw, url);
  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'reveal');
  await waitForTool(sw, tabId, 'reveal');
  const i = (await state(sw, tabId)).rows.findIndex((r) => r.selector === '.hz-mine');
  await clickControl(page, sw, tabId, `delete-${i}`);
  await expect.poll(async () => (await state(sw, tabId)).rows[i]!.done).toBe('deleted');
  expect(await userFiltersText(sw)).toBe('');
  await clickControl(page, sw, tabId, `undo-${i}`);
  await expect.poll(() => userFiltersText(sw)).toBe('site-a.test##.hz-mine\n');
  // Quitting without a choice restores the hiding exactly.
  await page.keyboard.press('Escape');
  await expect.poll(() => all(page)).toEqual(['hidden', 'hidden', 'hidden', 'visible']);
});

test('a page with nothing hidden says so', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const page = await context.newPage();
  const url = server.html('site-c.test', '/reveal-nothing', '<!DOCTYPE html><p id="control">plain</p>');
  await page.goto(url);
  const tabId = await tabIdOf(sw, url);
  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'reveal');
  await waitForTool(sw, tabId, 'reveal');
  expect((await state(sw, tabId)).rows).toEqual([]);
  expect(await isolated(sw, tabId, () => !!(self as unknown as { hzTools?: { inspect(): { rect?(n: string): unknown } } }).hzTools?.inspect().rect?.('nothing'), null)).toBe(true);
});
