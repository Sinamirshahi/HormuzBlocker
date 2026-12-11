// Lists milestone (DESIGN.md section 20): regional lists switched on from the
// browser's languages on the first run, the welcome panel and its cookie question.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { copyExtension, DIST_TEST, expect, getServiceWorker, launchWithExtension, test, waitForReconcile, waitForRulesets, type Worker } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';
import { display } from '../m4/support.ts';

interface FirstRun {
  languages: string[];
  enabled: { id: string; language: string }[];
  refused: { id: string; reason: string }[];
}

const firstRun = (sw: Worker) => sw.evaluate(async () => (await chrome.storage.local.get('firstRun'))['firstRun'] as FirstRun | undefined);
const wanted = (sw: Worker) => sw.evaluate(async () => ((await chrome.storage.local.get('settings'))['settings'] as { enabledRulesets?: string[] } | undefined)?.enabledRulesets);

async function launch(server: TestServer, ext: string, profile: string, acceptLang: string) {
  const context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true, extraArgs: [`--accept-lang=${acceptLang}`] });
  const sw = await getServiceWorker(context);
  await expect.poll(() => firstRun(sw), { timeout: 15_000 }).toBeTruthy();
  await waitForReconcile(sw);
  return { context, sw };
}

async function withProfile(fn: (ext: string, profile: string) => Promise<void>): Promise<void> {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-lists-'));
  const ext = await copyExtension(DIST_TEST);
  try {
    await fn(ext, profile);
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(ext, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
}

test('a browser whose languages include German gets the German regional rulesets on the first run', async ({ server }) => {
  await withProfile(async (ext, profile) => {
    const { context, sw } = await launch(server, ext, profile, 'de-DE,de');
    const fr = (await firstRun(sw))!;
    expect(fr.languages).toContain('de');
    expect(fr.enabled).toContainEqual({ id: 'test-region-de', language: 'de' });
    expect(await wanted(sw)).toContain('test-region-de');
    await expect.poll(() => sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).toContain('test-region-de');
    await context.close();
  });
});

test('English only: no regional ruleset; later starts with other languages change nothing', async ({ server }) => {
  await withProfile(async (ext, profile) => {
    let { context, sw } = await launch(server, ext, profile, 'en-US,en');
    expect((await firstRun(sw))!.enabled).toEqual([]);
    expect(await wanted(sw)).toBeUndefined();
    await context.close();
    // The harness installs afresh at every start (section 2): the first run must not repeat.
    ({ context, sw } = await launch(server, ext, profile, 'de-DE,de'));
    expect((await firstRun(sw))!.languages).not.toContain('de');
    expect(await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).not.toContain('test-region-de');
    await context.close();
  });
});

test('a regional ruleset that does not fit the static budget is left off and reported', async ({ server }) => {
  await withProfile(async (ext, profile) => {
    const { context, sw } = await launch(server, ext, profile, 'fr-FR,fr');
    const fr = (await firstRun(sw))!;
    expect(fr.refused.map((r) => r.id)).toContain('test-region-fr');
    expect(fr.enabled.map((e) => e.id)).not.toContain('test-region-fr');
    expect(await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).not.toContain('test-region-fr');
    await context.close();
  });
});

test('the welcome panel names the lists and why, and its cookie question switches the cookie-notice list on', async ({ server }) => {
  await withProfile(async (ext, profile) => {
    const { context, sw } = await launch(server, ext, profile, 'de-DE,de');
    await waitForRulesets(sw);
    const id = new URL(sw.url()).host;
    const page = await context.newPage();
    const url = server.html('site-a.test', '/welcome', '<!DOCTYPE html><div class="hz-cookie-notice" id="notice">We use cookies</div>');
    await page.goto(url);
    await page.waitForTimeout(300);
    expect(await display(page, 'notice')).toBe('visible');

    const dash = await context.newPage();
    await dash.goto(`chrome-extension://${id}/ui/dashboard/index.html#welcome`);
    await expect(dash.locator('[data-ruleset-on="test-region-de"]')).toContainText('because your browser lists');
    await expect(dash.getByTestId('welcome-refused')).toHaveCount(0);
    const since = Date.now();
    await dash.getByTestId('welcome-cookies-yes').click();
    await expect(dash.getByTestId('welcome-answer')).toContainText('hidden');
    await waitForReconcile(sw, since);
    expect(await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).toContain('test-cookies');
    await page.reload();
    await expect.poll(() => display(page, 'notice')).toBe('hidden');

    // The Lists tab groups the rulesets; switching the cookie list off shows the notice again.
    await dash.getByTestId('welcome-done').click();
    await expect(dash.locator('[data-group="regions"] [data-ruleset="test-region-de"]')).toBeVisible();
    const since2 = Date.now();
    await dash.locator('[data-group="annoyances"] [data-ruleset="test-cookies"] input').uncheck();
    await waitForReconcile(sw, since2);
    await page.reload();
    await page.waitForTimeout(300);
    expect(await display(page, 'notice')).toBe('visible');
    await context.close();
  });
});
