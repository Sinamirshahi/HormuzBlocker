// M0 check 1: topDomains / excludedTopDomains (DESIGN.md section 2).
import { test, expect, setSessionRules } from '../support/fixtures.ts';
import { gotoOutcome, observe, pageWithAdAndFrame, serviceWorkerPage, swFetch } from '../support/pages.ts';

test('topDomains matches subresources and frames by top-level site', async ({ context, sw, server }) => {
  await setSessionRules(sw, [
    { id: 1, priority: 1, action: { type: 'block' }, condition: { topDomains: ['site-a.test'], requestDomains: ['ads.test'] } },
  ]);
  const page = await context.newPage();
  await page.goto(pageWithAdAndFrame(server, 'site-a.test', 'a'));
  await page.goto(pageWithAdAndFrame(server, 'sub.site-a.test', 'sub'));
  await page.goto(pageWithAdAndFrame(server, 'site-b.test', 'b'));

  const seen = {
    aTop: server.hit('ads.test', '/hzt/hzasset.gif?t=a-top'),
    aFrame: server.hit('ads.test', '/hzt/hzasset.gif?t=a-frame'),
    subTop: server.hit('ads.test', '/hzt/hzasset.gif?t=sub-top'),
    subFrame: server.hit('ads.test', '/hzt/hzasset.gif?t=sub-frame'),
    bTop: server.hit('ads.test', '/hzt/hzasset.gif?t=b-top'),
    bFrame: server.hit('ads.test', '/hzt/hzasset.gif?t=b-frame'),
  };
  observe('1a', seen);
  expect(seen).toEqual({ aTop: false, aFrame: false, subTop: false, subFrame: false, bTop: true, bFrame: true });
});

test('topDomains matches the sub_frame request itself', async ({ context, sw, server }) => {
  await setSessionRules(sw, [
    {
      id: 1,
      priority: 1,
      action: { type: 'block' },
      condition: { topDomains: ['site-a.test'], requestDomains: ['cdn.test'], resourceTypes: ['sub_frame' as chrome.declarativeNetRequest.ResourceType] },
    },
  ]);
  const page = await context.newPage();
  await page.goto(pageWithAdAndFrame(server, 'site-a.test', 'a'));
  await page.goto(pageWithAdAndFrame(server, 'site-b.test', 'b'));
  const seen = { aFrameDoc: server.hit('cdn.test', '/hzt/hzframe?t=a-frame'), bFrameDoc: server.hit('cdn.test', '/hzt/hzframe?t=b-frame') };
  observe('1b', seen);
  expect(seen).toEqual({ aFrameDoc: false, bFrameDoc: true });
});

test('excludedTopDomains carves a site out', async ({ context, sw, server }) => {
  await setSessionRules(sw, [
    { id: 1, priority: 1, action: { type: 'block' }, condition: { excludedTopDomains: ['site-a.test'], requestDomains: ['ads.test'] } },
  ]);
  const page = await context.newPage();
  await page.goto(pageWithAdAndFrame(server, 'site-a.test', 'a'));
  await page.goto(pageWithAdAndFrame(server, 'site-b.test', 'b'));
  const seen = {
    aTop: server.hit('ads.test', '/hzt/hzasset.gif?t=a-top'),
    aFrame: server.hit('ads.test', '/hzt/hzasset.gif?t=a-frame'),
    bTop: server.hit('ads.test', '/hzt/hzasset.gif?t=b-top'),
    bFrame: server.hit('ads.test', '/hzt/hzasset.gif?t=b-frame'),
  };
  observe('1c', seen);
  expect(seen).toEqual({ aTop: true, aFrame: true, bTop: false, bFrame: false });
});

// Not documented. Observed: for a main_frame request the "top domain" is the
// destination's domain (the document being loaded), not the page navigated from.
test('topDomains on main_frame requests is the destination', async ({ context, sw, server }) => {
  const mainFrame = ['main_frame' as chrome.declarativeNetRequest.ResourceType];
  const linkPage = server.html('site-a.test', '/links', `<!DOCTYPE html><a id="go" href="${server.url('site-b.test', '/hzt/hzpage')}">go</a>`);
  const results: Record<string, string> = {};

  // Rule names the destination site.
  await setSessionRules(sw, [{ id: 1, priority: 1, action: { type: 'block' }, condition: { topDomains: ['site-b.test'], resourceTypes: mainFrame } }]);
  let page = await context.newPage();
  results['dest-rule, typed navigation'] = await gotoOutcome(page, server.url('site-b.test', '/hzt/hzpage'));
  await page.close();
  page = await context.newPage();
  await page.goto(linkPage);
  await Promise.all([page.waitForEvent('framenavigated').catch(() => undefined), page.click('#go')]);
  await page.waitForTimeout(500);
  results['dest-rule, link from site-a'] = page.url().includes('site-b.test') && server.hit('site-b.test', '/hzt/hzpage') ? 'loaded' : 'blocked';
  await page.close();

  // Rule names the site the navigation starts from.
  server.hits.length = 0;
  await setSessionRules(sw, [{ id: 1, priority: 1, action: { type: 'block' }, condition: { topDomains: ['site-a.test'], resourceTypes: mainFrame } }]);
  page = await context.newPage();
  await page.goto(server.url('site-b.test', '/hzt/hzpage'));
  await page.goto(linkPage).catch(() => undefined);
  results['origin-rule, site-a itself typed'] = server.hit('site-a.test', '/links') ? 'loaded' : 'blocked';
  await page.close();
  page = await context.newPage();
  await setSessionRules(sw, []);
  await page.goto(linkPage);
  await setSessionRules(sw, [{ id: 1, priority: 1, action: { type: 'block' }, condition: { topDomains: ['site-a.test'], resourceTypes: mainFrame } }]);
  server.hits.length = 0;
  await page.click('#go');
  await page.waitForTimeout(1000);
  results['origin-rule, link from site-a to site-b'] = server.hit('site-b.test', '/hzt/hzpage') ? 'loaded' : 'blocked';
  await page.close();

  observe('1d', results);
  expect(results).toEqual({
    'dest-rule, typed navigation': 'blocked',
    'dest-rule, link from site-a': 'blocked',
    'origin-rule, site-a itself typed': 'blocked',
    'origin-rule, link from site-a to site-b': 'loaded',
  });
});

test('topDomains for requests from a service worker', async ({ context, sw, server }) => {
  const page = await context.newPage();
  await page.goto(serviceWorkerPage(server, 'site-a.test'));
  await page.evaluate(() => (window as unknown as { swReady: Promise<unknown> }).swReady);

  const results: Record<string, boolean> = {};
  const cases: [string, chrome.declarativeNetRequest.RuleCondition][] = [
    ['topDomains site-a', { topDomains: ['site-a.test'], requestDomains: ['ads.test'] }],
    ['topDomains site-b', { topDomains: ['site-b.test'], requestDomains: ['ads.test'] }],
    ['excludedTopDomains site-a', { excludedTopDomains: ['site-a.test'], requestDomains: ['ads.test'] }],
    ['initiatorDomains site-a', { initiatorDomains: ['site-a.test'], requestDomains: ['ads.test'] }],
  ];
  for (const [i, [name, condition]] of cases.entries()) {
    await setSessionRules(sw, [{ id: 1, priority: 1, action: { type: 'block' }, condition }]);
    await swFetch(page, server.url('ads.test', `/hzt/hzasset.gif?t=sw-${i}`));
    results[`${name}: reached server`] = server.hit('ads.test', `/hzt/hzasset.gif?t=sw-${i}`);
  }
  observe('1e', results);
  expect(results).toEqual({
    'topDomains site-a: reached server': false,
    'topDomains site-b: reached server': true,
    'excludedTopDomains site-a: reached server': true,
    'initiatorDomains site-a: reached server': false,
  });
});
