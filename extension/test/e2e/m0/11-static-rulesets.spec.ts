// M0 check 11: static ruleset limits and failure modes (DESIGN.md sections 2 and 6).
import { test, expect, launchAdHoc, waitForRulesets, type Rule } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

const block = (id: number, condition: chrome.declarativeNetRequest.RuleCondition): Rule => ({
  id,
  priority: 1,
  action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType },
  condition,
});

const regexRules = (n: number, tag: string): Rule[] =>
  Array.from({ length: n }, (_, i) => block(i + 1, { regexFilter: `^https?://${tag}${i}\\.example/[a-z]+\\d` }));

const manifest = (rulesets: { id: string; enabled: boolean }[]) => ({
  manifest_version: 3,
  name: 'static-ruleset-probe',
  version: '1',
  permissions: ['declarativeNetRequest', 'declarativeNetRequestFeedback'],
  background: { service_worker: 'sw.js' },
  declarative_net_request: { rule_resources: rulesets.map((r) => ({ ...r, path: `${r.id}.json` })) },
});

test('available static rule count on a clean profile', async ({ server }) => {
  const { context, sw, error } = await launchAdHoc(server, {
    'manifest.json': manifest([{ id: 'one', enabled: true }]),
    'sw.js': '',
    'one.json': [block(1, { requestDomains: ['ads.test'] })],
  });
  expect(error).toBeUndefined();
  const available = await sw!.evaluate(() => chrome.declarativeNetRequest.getAvailableStaticRuleCount());
  await context.close();
  observe('11a', { available });
  // 30,000 guaranteed plus a 300,000 global pool, minus the one rule enabled.
  expect(available).toBe(329_999);
});

test('regex rules across two enabled static rulesets', async ({ server }) => {
  const { context, sw, error } = await launchAdHoc(server, {
    'manifest.json': manifest([
      { id: 'ra', enabled: true },
      { id: 'rb', enabled: true },
    ]),
    'sw.js': '',
    'ra.json': regexRules(600, 'a'),
    'rb.json': regexRules(600, 'b'),
  });
  expect(error).toBeUndefined();
  const immediately = await sw!.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets());
  const settled = await waitForRulesets(sw!, 3_000);
  const enableBoth = await sw!.evaluate(() =>
    chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: ['ra', 'rb'] }).then(
      () => 'ok',
      (e: Error) => e.message,
    ),
  );
  const enabledAfter = await sw!.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets());
  await context.close();
  observe('11b', { immediately, settled, enableBoth, enabledAfter });
  // The regex limit (1,000) counts across all enabled static rulesets. At
  // install, rulesets are enabled in manifest order and the one that would
  // exceed it is left disabled, without any error the extension can see.
  expect(settled).toEqual(['ra']);
  expect(enableBoth).toContain('regular expression rule count limit');
  expect(enabledAfter).toEqual(['ra']);
});

test('an invalid rule inside a static ruleset', async ({ server }) => {
  const cases: Record<string, Rule[]> = {
    'non-ascii urlFilter': [block(1, { requestDomains: ['ads.test'] }), block(2, { urlFilter: 'ädvert' })],
    'unsupported regex (lookahead)': [block(1, { requestDomains: ['ads.test'] }), block(2, { regexFilter: '^https://(?!x)ads' })],
    'regex over memory limit': [block(1, { requestDomains: ['ads.test'] }), block(2, { regexFilter: '(a|b|c|d|e|f|g|h){200}x{200}' })],
    'unknown action type': [block(1, { requestDomains: ['ads.test'] }), { id: 2, priority: 1, action: { type: 'explode' as chrome.declarativeNetRequest.RuleActionType }, condition: {} }],
  };
  const results: Record<string, unknown> = {};
  for (const [name, rules] of Object.entries(cases)) {
    const { context, sw, error } = await launchAdHoc(server, {
      'manifest.json': manifest([{ id: 'rs', enabled: true }]),
      'sw.js': '',
      'rs.json': rules,
    });
    if (error) {
      results[name] = { extensionLoaded: false };
    } else {
      const enabled = await waitForRulesets(sw!);
      const validRuleActive = await sw!.evaluate(async () => {
        const test = await chrome.declarativeNetRequest.testMatchOutcome({ url: 'http://ads.test/x', type: 'image' as chrome.declarativeNetRequest.ResourceType });
        return test.matchedRules.some((r) => r.ruleId === 1);
      });
      results[name] = { extensionLoaded: true, enabled, validRuleActive };
    }
    await context.close();
  }
  observe('11c', results);
  // A rule that parses but fails validation stops an unpacked extension from
  // loading at all. Rules that do not parse, or exceed the regex memory limit,
  // are skipped silently. The build must validate every static rule.
  expect(results).toEqual({
    'non-ascii urlFilter': { extensionLoaded: false },
    'unsupported regex (lookahead)': { extensionLoaded: false },
    'regex over memory limit': { extensionLoaded: true, enabled: ['rs'], validRuleActive: true },
    'unknown action type': { extensionLoaded: true, enabled: ['rs'], validRuleActive: true },
  });
});
