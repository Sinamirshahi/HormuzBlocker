// M2: the Lists tab and the static rule budget.
import { test, expect, openExtensionPage, waitForReconcile, waitForRulesets } from '../support/fixtures.ts';

test('enabling a ruleset that exceeds the available rules is refused with an explanation', async ({ context, sw, extensionId }) => {
  await waitForRulesets(sw);
  const page = await openExtensionPage(context, extensionId, 'ui/dashboard/index.html#lists');
  await expect(page.getByTestId('budget')).toContainText('Static rules');
  // click(), not check(): the refused checkbox must stay unchecked.
  await page.locator('[data-ruleset="test-huge"] input').click();
  await expect(page.getByTestId('refused')).toContainText('test-huge');
  await expect(page.locator('[data-ruleset="test-huge"] input')).not.toBeChecked();
  const settings = await sw.evaluate(async () => (await chrome.storage.local.get('settings'))['settings'] as { enabledRulesets?: string[] } | undefined);
  expect(settings?.enabledRulesets ?? []).not.toContain('test-huge');
  expect(await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).not.toContain('test-huge');
});

test('the reconciler refuses an oversized ruleset even if storage asks for it', async ({ sw }) => {
  await waitForRulesets(sw);
  const since = Date.now();
  await sw.evaluate(() => chrome.storage.local.set({ settings: { schemaVersion: 1, enabledRulesets: ['core', 'test-smoke', 'test-huge'] } }));
  const status = await waitForReconcile(sw, since);
  expect(status.ok).toBe(false);
  expect(JSON.stringify(status.refused)).toContain('test-huge');
  expect(await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).not.toContain('test-huge');
});

test('optional rulesets can be enabled and defaults disabled from the dashboard', async ({ context, sw, extensionId }) => {
  await waitForRulesets(sw);
  const page = await openExtensionPage(context, extensionId, 'ui/dashboard/index.html#lists');
  let since = Date.now();
  await page.locator('[data-ruleset="adguard-url-tracking"] input').check();
  await waitForReconcile(sw, since);
  expect(await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).toContain('adguard-url-tracking');
  since = Date.now();
  await page.locator('[data-ruleset="peter-lowe"] input').uncheck();
  await waitForReconcile(sw, since);
  const enabled = await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets());
  expect(enabled).not.toContain('peter-lowe');
  expect(enabled).toContain('core');
});
