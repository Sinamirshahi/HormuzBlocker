// M0 check 4: getMatchedRules with declarativeNetRequestFeedback: what it
// returns, the quota, and the user-gesture exemption (DESIGN.md section 9, tier 2).
import { test, expect, openExtensionPage, runWithUserGesture, setDynamicRules } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

test('getMatchedRules returns rule ids per tab, for static and dynamic rules', async ({ context, sw, server }) => {
  await setDynamicRules(sw, [{ id: 7, priority: 10, action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['ads.test'], urlFilter: '/hzt/hzasset.gif' } }]);
  const page = await context.newPage();
  await page.goto(
    server.html(
      'site-a.test',
      '/mr',
      `<!DOCTYPE html>
       <img src="${server.url('ads.test', '/hzt/hzasset.gif?t=mr')}">
       <img src="${server.url('ads.test', '/smoke/x.gif')}">`,
    ),
  );
  const result = await sw.evaluate(async (pageUrl) => {
    const [tab] = await chrome.tabs.query({ url: pageUrl.replace(/:\d+\//, '/') });
    const matched = await chrome.declarativeNetRequest.getMatchedRules({ tabId: tab!.id! });
    return { tabId: tab!.id, rulesMatched: matched.rulesMatchedInfo };
  }, page.url());
  observe('4a', result);
  // The core ruleset also matches on every page (uBO's Permissions-Policy
  // header rules); look only at the rules this test set up.
  const ids = result.rulesMatched
    .filter((m) => m.rule.rulesetId === '_dynamic' || m.rule.rulesetId === 'test-smoke')
    .map((m) => `${m.rule.rulesetId}:${m.rule.ruleId}`)
    .sort();
  expect(ids).toEqual(['_dynamic:7', 'test-smoke:1']);
  for (const m of result.rulesMatched) {
    expect(m.tabId).toBe(result.tabId);
    expect(Object.keys(m).sort()).toEqual(['rule', 'tabId', 'timeStamp']);
  }
});

test('getMatchedRules quota, and the user-gesture exemption', async ({ context, sw, extensionId }) => {
  const outcomes = await sw.evaluate(async () => {
    const out: string[] = [];
    for (let i = 0; i < 25; i++) {
      try {
        await chrome.declarativeNetRequest.getMatchedRules({});
        out.push('ok');
      } catch (err) {
        out.push(String((err as Error).message));
      }
    }
    return out;
  });
  const firstFailure = outcomes.findIndex((o) => o !== 'ok');
  // Note: Playwright's page.evaluate() itself runs with a user gesture, so a
  // "no gesture" call must come from the worker, as above.
  const page = await openExtensionPage(context, extensionId);
  await page.evaluate(() => {
    (window as unknown as Record<string, unknown>)['__hzOnGesture'] = () => chrome.declarativeNetRequest.getMatchedRules({});
  });
  const withGesture = await runWithUserGesture(page);
  observe('4b', { firstFailure, failureMessage: outcomes[firstFailure], withGesture: withGesture.ok ? 'ok' : withGesture.error });
  // The quota applies even with declarativeNetRequestFeedback...
  expect(firstFailure).toBe(20);
  expect(outcomes[firstFailure]).toContain('MAX_GETMATCHEDRULES_CALLS_PER_INTERVAL');
  // ...and calls made with a user gesture are exempt.
  expect(withGesture.ok).toBe(true);
});
