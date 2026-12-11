// M7: the Breakage Doctor (DESIGN.md section 10).

import { expect, tabIdOf, test, waitForReconcile, waitForRulesets, type BrowserContext, type Page, type Worker } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';
import { applyUserFilters } from '../m4/support.ts';

const DOCTOR = { min: 5_000, max: 9_999 };

/** Session rules of the Doctor and tmp.doctor: keys: what must be gone when it ends. */
const leftovers = (sw: Worker) =>
  sw.evaluate(async (r) => {
    const rules = (await chrome.declarativeNetRequest.getSessionRules()).filter((x) => x.id >= r.min && x.id <= r.max).length;
    const keys = (await chrome.storage.local.getKeys()).filter((k) => k.startsWith('tmp.doctor:'));
    return { rules, keys };
  }, DOCTOR);

async function openDoctor(context: BrowserContext, sw: Worker, extensionId: string, url: string): Promise<Page> {
  const doc = await context.newPage();
  await doc.goto(`chrome-extension://${extensionId}/ui/doctor/index.html?tabId=${await tabIdOf(sw, url)}`);
  return doc;
}

/** Answers the Doctor's questions from the page's state until it reaches a result. */
async function diagnose(doc: Page, works: () => Promise<boolean>): Promise<void> {
  await doc.getByTestId('doctor-start').click();
  const end = doc.locator('[data-testid="doctor-found"],[data-testid="doctor-not-us"],[data-testid="doctor-unclear"]');
  for (let i = 0; i < 15; i++) {
    const q = doc.getByTestId('doctor-question');
    await expect(q.or(end)).toBeVisible({ timeout: 30_000 });
    if (await end.count()) return;
    const reloads = Number(await q.getAttribute('data-reloads'));
    await q.getByTestId((await works()) ? 'doctor-yes' : 'doctor-no').click();
    await expect(doc.locator(`[data-testid="doctor-question"][data-reloads="${reloads + 1}"]`).or(end)).toBeVisible({ timeout: 30_000 });
  }
  throw new Error('the Doctor did not finish');
}

/**
 * A page that loads 30 resources, one from each of b1.test … b30.test, and
 * needs the script from b17.test. User filters block enough of those hosts
 * that, with the bundled rules that match every page (uBO's Permissions-Policy
 * header rules), exactly 30 rules match; b17.test is among them.
 */
async function networkCase(context: BrowserContext, sw: Worker, server: TestServer, extensionId: string): Promise<{ site: Page; url: string; works: () => Promise<boolean> }> {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  server.route('b17.test', '/hzt/app.js', { type: 'text/javascript', body: 'document.body.dataset.works = "yes";' });
  const body = Array.from({ length: 30 }, (_, i) => i + 1)
    .map((n) => (n === 17 ? `<script src="${server.url('b17.test', '/hzt/app.js')}"></script>` : `<img src="${server.url(`b${n}.test`, '/hzt/hzasset.gif')}">`))
    .join('');
  const url = server.html('doc.test', '/broken', `<!DOCTYPE html><body>${body}</body>`);
  const site = await context.newPage();
  await site.goto(url);
  const tabId = await tabIdOf(sw, url);
  const matched = async () => {
    const p = await context.newPage();
    await p.goto(`chrome-extension://${extensionId}/ui/doctor/index.html`);
    // From a page: getMatchedRules from page.evaluate carries a user gesture (no quota).
    const n = await p.evaluate(async (t) => new Set((await chrome.declarativeNetRequest.getMatchedRules({ tabId: t })).rulesMatchedInfo.map((m) => `${m.rule.rulesetId}:${m.rule.ruleId}`)).size, tabId);
    await p.close();
    return n;
  };
  const others = await matched();
  const hosts = 30 - others;
  expect(hosts).toBeGreaterThanOrEqual(17);
  expect((await applyUserFilters(sw, Array.from({ length: hosts }, (_, i) => `||b${i + 1}.test^\n`).join(''))).ok).toBe(true);
  await site.reload();
  expect(await matched()).toBe(30);
  const works = () => site.evaluate(() => document.body.dataset['works'] === 'yes');
  expect(await works()).toBe(false);
  return { site, url, works };
}

test('a page broken by one of 30 matching network rules: found in at most 7 reloads, and the exception fixes it', async ({ context, sw, server, extensionId }) => {
  const { url, works } = await networkCase(context, sw, server, extensionId);
  const doc = await openDoctor(context, sw, extensionId, url);
  await diagnose(doc, works);
  const found = doc.getByTestId('doctor-found');
  await expect(found).toHaveAttribute('data-kind', 'rule');
  const suspects = Number(await found.getAttribute('data-suspects'));
  const reloads = Number(await found.getAttribute('data-reloads'));
  console.log(`[m7] network: ${suspects} suspects, ${reloads} reloads: ${await found.getAttribute('data-suspect-ids')}`);
  // 30 rules, and the scriptlet layer when generic scriptlets apply to every page (they do with the bundled lists).
  expect((await found.getAttribute('data-suspect-ids'))!.split(' ').filter((x) => x.includes(':'))).toHaveLength(30);
  expect(suspects).toBeLessThanOrEqual(31);
  expect(reloads).toBeLessThanOrEqual(7);
  await expect(doc.getByTestId('doctor-filter')).toHaveText('||b17.test^');
  await expect(doc.getByTestId('doctor-list')).toContainText('My filters');
  await expect(doc.getByTestId('doctor-fix-line')).toHaveText('@@||b17.test^$domain=doc.test');
  // The probes are off already, before the fix.
  expect(await leftovers(sw)).toEqual({ rules: 0, keys: [] });

  await doc.getByTestId('doctor-apply-fix').click();
  await expect(doc.getByTestId('doctor-fixed')).toBeVisible({ timeout: 30_000 });
  expect(await works()).toBe(true);
  expect(await leftovers(sw)).toEqual({ rules: 0, keys: [] });
});

test('a page broken by one cosmetic filter: found, and the exception fixes it', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const filters = [...Array.from({ length: 7 }, (_, i) => `doc2.test##.c${i + 1}`), 'doc2.test###app'].join('\n');
  expect((await applyUserFilters(sw, `${filters}\n`)).ok).toBe(true);
  const url = server.html('doc2.test', '/broken', `<!DOCTYPE html><body>${Array.from({ length: 7 }, (_, i) => `<div class="c${i + 1}">ad ${i + 1}</div>`).join('')}<div id="app">the app</div></body>`);
  const site = await context.newPage();
  await site.goto(url);
  const works = async () => {
    await site.waitForTimeout(250);
    return site.evaluate(() => getComputedStyle(document.getElementById('app')!).display !== 'none');
  };
  await expect.poll(works).toBe(false);

  const doc = await openDoctor(context, sw, extensionId, url);
  await diagnose(doc, works);
  const found = doc.getByTestId('doctor-found');
  await expect(found).toHaveAttribute('data-kind', 'cosmetic');
  console.log(`[m7] cosmetic: ${await found.getAttribute('data-suspects')} suspects, ${await found.getAttribute('data-reloads')} reloads`);
  expect(Number(await found.getAttribute('data-reloads'))).toBeLessThanOrEqual(7);
  await expect(doc.getByTestId('doctor-filter')).toHaveText('#app');
  await expect(doc.getByTestId('doctor-fix-line')).toHaveText('doc2.test#@##app');
  await doc.getByTestId('doctor-apply-fix').click();
  await expect(doc.getByTestId('doctor-fixed')).toBeVisible({ timeout: 30_000 });
  await expect.poll(works).toBe(true);
  // The other filters still hide.
  expect(await site.evaluate(() => getComputedStyle(document.querySelector('.c1')!).display)).toBe('none');
  expect(await leftovers(sw)).toEqual({ rules: 0, keys: [] });
});

test('when the blocker is not the cause, the Doctor says so after step 1', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const url = server.html('doc.test', '/self-broken', '<!DOCTYPE html><body><script>/* the app never starts */</script></body>');
  const site = await context.newPage();
  await site.goto(url);
  const doc = await openDoctor(context, sw, extensionId, url);
  await diagnose(doc, () => site.evaluate(() => document.body.dataset['works'] === 'yes'));
  await expect(doc.getByTestId('doctor-not-us')).toBeVisible();
  expect(await leftovers(sw)).toEqual({ rules: 0, keys: [] });
});

test('cancelling, closing the tab, or closing the Doctor mid-run leaves no session rules and no tmp. keys', async ({ context, sw, server, extensionId }) => {
  const { site, url } = await networkCase(context, sw, server, extensionId);
  const midRun = async (doc: Page) => {
    await doc.getByTestId('doctor-start').click();
    await expect(doc.getByTestId('doctor-question')).toHaveAttribute('data-phase', 'all-off', { timeout: 30_000 });
    await doc.getByTestId('doctor-yes').click();
    await expect(doc.getByTestId('doctor-question')).toHaveAttribute('data-phase', 'bisect', { timeout: 30_000 });
    // A probe is in force: neutralised rules for the tab, and its state.
    const now = await leftovers(sw);
    expect(now.rules).toBeGreaterThan(0);
    expect(now.keys).toHaveLength(1);
  };

  // Cancel.
  let doc = await openDoctor(context, sw, extensionId, url);
  await midRun(doc);
  await doc.getByTestId('doctor-cancel').click();
  await expect(doc.getByTestId('doctor-done')).toBeVisible({ timeout: 30_000 });
  expect(await leftovers(sw)).toEqual({ rules: 0, keys: [] });

  // Close the Doctor.
  await doc.reload();
  await midRun(doc);
  await doc.close();
  await expect.poll(() => leftovers(sw)).toEqual({ rules: 0, keys: [] });

  // Close the tab.
  doc = await openDoctor(context, sw, extensionId, url);
  await midRun(doc);
  await site.close();
  await expect.poll(() => leftovers(sw)).toEqual({ rules: 0, keys: [] });
  await expect(doc.getByTestId('doctor-done')).toBeVisible();
});
