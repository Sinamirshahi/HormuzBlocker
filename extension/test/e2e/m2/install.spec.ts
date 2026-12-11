// M2: a fresh install blocks with the bundled lists.
import { test, expect, setDynamicRules, waitForReconcile, waitForRulesets } from '../support/fixtures.ts';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const INDEX = path.resolve(import.meta.dirname, '..', '..', '..', '..', 'rulesets', 'index.json');

test('default rulesets are enabled on install, and nothing else', async ({ sw }) => {
  const index = JSON.parse(await readFile(INDEX, 'utf8')) as { rulesets: { id: string; defaultEnabled: boolean }[] };
  const defaults = index.rulesets.filter((r) => r.defaultEnabled).map((r) => r.id);
  expect(defaults).toContain('core');
  const enabled = await waitForRulesets(sw);
  expect(enabled.sort()).toEqual([...defaults, 'test-smoke', 'test-content'].sort());
  const status = await waitForReconcile(sw);
  expect(status.ok).toBe(true);
});

test('the core ruleset blocks a well-known ad script (testMatchOutcome)', async ({ sw }) => {
  await waitForRulesets(sw);
  const outcome = await sw.evaluate(() =>
    chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
      initiator: 'https://news.example',
      type: 'script' as chrome.declarativeNetRequest.ResourceType,
    }),
  );
  expect(outcome.matchedRules.some((r) => r.rulesetId === 'core')).toBe(true);
  const benign = await sw.evaluate(() =>
    chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://news.example/static/app.js',
      initiator: 'https://news.example',
      type: 'script' as chrome.declarativeNetRequest.ResourceType,
    }),
  );
  expect(benign.matchedRules).toEqual([]);
});

test('a page load is filtered on a fresh install', async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(
    server.html(
      'site-a.test',
      '/fresh',
      `<!DOCTYPE html><img src="${server.url('ads.test', '/smoke/a.gif')}"><img src="${server.url('cdn.test', '/hzt/hzasset.gif?t=fresh')}">`,
    ),
  );
  expect(server.hit('ads.test', '/smoke/a.gif')).toBe(false);
  expect(server.hit('cdn.test', '/hzt/hzasset.gif?t=fresh')).toBe(true);
});

// The compiler puts IP hosts into requestDomains (checked to be accepted in M1).
test('an IP address in requestDomains matches requests to that IP', async ({ context, sw, server }) => {
  await setDynamicRules(sw, [{ id: 1, priority: 10, action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['127.0.0.1'] } }]);
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/ip', `<!DOCTYPE html><img src="http://127.0.0.1:${server.port}/hzt/hzasset.gif?t=ip"><img src="${server.url('cdn.test', '/hzt/hzasset.gif?t=ip-control')}">`));
  expect(server.hits.some((h) => h.path === '/hzt/hzasset.gif?t=ip')).toBe(false);
  expect(server.hit('cdn.test', '/hzt/hzasset.gif?t=ip-control')).toBe(true);
});
