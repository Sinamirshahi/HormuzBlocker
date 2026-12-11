// M0 check 3: does an allow rule stop a modifyHeaders rule, and is a request
// redirected by queryTransform matched again (DESIGN.md section 6 bands)?
import { test, expect, setSessionRules, type Rule } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

const T = (t: string) => t as chrome.declarativeNetRequest.ResourceType;

const setHeader = (priority: number): Rule => ({
  id: 1,
  priority,
  action: {
    type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
    requestHeaders: [{ header: 'x-hz-test', operation: 'set' as chrome.declarativeNetRequest.HeaderOperation, value: '1' }],
  },
  condition: { requestDomains: ['cdn.test'] },
});

const allow = (priority: number, type: 'allow' | 'allowAllRequests' = 'allow'): Rule => ({
  id: 2,
  priority,
  action: { type: type as chrome.declarativeNetRequest.RuleActionType },
  condition: type === 'allow' ? { requestDomains: ['cdn.test'] } : { requestDomains: ['site-a.test'], resourceTypes: [T('main_frame')] },
});

test('allow vs modifyHeaders by priority', async ({ context, sw, server }) => {
  const results: Record<string, boolean> = {};
  const cases: [string, Rule[]][] = [
    ['modifyHeaders 25 alone', [setHeader(25)]],
    ['allow 20 < modifyHeaders 25', [setHeader(25), allow(20)]],
    ['allow 25 = modifyHeaders 25', [setHeader(25), allow(25)]],
    ['allow 30 > modifyHeaders 25', [setHeader(25), allow(30)]],
    ['allowAllRequests(page) 5000 > modifyHeaders 25', [setHeader(25), allow(5000, 'allowAllRequests')]],
    ['allowAllRequests(page) 20 < modifyHeaders 25', [setHeader(25), allow(20, 'allowAllRequests')]],
  ];
  const page = await context.newPage();
  for (const [i, [name, rules]] of cases.entries()) {
    await setSessionRules(sw, rules);
    const url = server.html('site-a.test', `/mh-${i}`, `<!DOCTYPE html><img src="${server.url('cdn.test', `/hzt/hzasset.gif?t=mh-${i}`)}">`);
    await page.goto(url);
    const hit = server.hits.find((h) => h.host === 'cdn.test' && h.path === `/hzt/hzasset.gif?t=mh-${i}`);
    results[`${name}: header applied`] = hit?.headers['x-hz-test'] === '1';
  }
  observe('3a', results);
  expect(results).toEqual({
    'modifyHeaders 25 alone: header applied': true,
    'allow 20 < modifyHeaders 25: header applied': true,
    'allow 25 = modifyHeaders 25: header applied': false,
    'allow 30 > modifyHeaders 25: header applied': false,
    'allowAllRequests(page) 5000 > modifyHeaders 25: header applied': false,
    'allowAllRequests(page) 20 < modifyHeaders 25: header applied': true,
  });
});

test('a request redirected by queryTransform is matched again', async ({ context, sw, server }) => {
  const strip = (condition: chrome.declarativeNetRequest.RuleCondition): Rule => ({
    id: 1,
    priority: 25,
    action: {
      type: 'redirect' as chrome.declarativeNetRequest.RuleActionType,
      redirect: { transform: { queryTransform: { removeParams: ['hz_track'] } } },
    },
    condition: { requestDomains: ['cdn.test'], resourceTypes: [T('image')], ...condition },
  });
  // A strip rule whose condition still matches after stripping.
  const broadStrip = strip({});
  // A strip rule that matches only while the parameter is present.
  const paramStrip = strip({ urlFilter: 'hz_track=' });
  // Matches only the stripped URL (no query string).
  const blockStripped: Rule = {
    id: 2,
    priority: 10,
    action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType },
    condition: { requestDomains: ['cdn.test'], urlFilter: '/hzt/hzstrip.gif|' },
  };
  server.route('cdn.test', '/hzt/hzstrip.gif', { type: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64') });
  const withParam = server.html('site-a.test', '/strip', `<!DOCTYPE html><img src="${server.url('cdn.test', '/hzt/hzstrip.gif?hz_track=x')}">`);
  const withoutParam = server.html('site-a.test', '/nostrip', `<!DOCTYPE html><img src="${server.url('cdn.test', '/hzt/hzstrip.gif')}">`);
  const page = await context.newPage();

  const run = async (rules: Rule[], url: string) => {
    server.hits.length = 0;
    await setSessionRules(sw, rules);
    await page.goto(url);
    return server.hitsFor('cdn.test', '/hzt/hzstrip.gif').map((h) => h.path);
  };

  const results = {
    broadStripOnly: await run([broadStrip], withParam),
    paramStripThenBlock: await run([paramStrip, blockStripped], withParam),
    broadStripThenBlock: await run([broadStrip, blockStripped], withParam),
    broadStripNoParamBlock: await run([broadStrip, blockStripped], withoutParam),
  };
  observe('3b', results);
  // The stripped request is matched again...
  expect(results.broadStripOnly).toEqual(['/hzt/hzstrip.gif']);
  expect(results.paramStripThenBlock).toEqual([]);
  // ...but a strip rule that still matches turns into a no-op redirect that
  // wins over every lower-priority block, even for URLs without the parameter.
  expect(results.broadStripThenBlock).toEqual(['/hzt/hzstrip.gif']);
  expect(results.broadStripNoParamBlock).toEqual(['/hzt/hzstrip.gif']);
});

// The encoding DESIGN.md section 5 adopts for removeparam=<name>: two rules
// whose urlFilters require the parameter (first or later position), case
// sensitive, so the stripped URL never matches them again.
test('removeparam encoded as ?name= / &name= rules never shadows a block', async ({ context, sw, server }) => {
  const strip = (id: number, urlFilter: string): Rule => ({
    id,
    priority: 25,
    action: {
      type: 'redirect' as chrome.declarativeNetRequest.RuleActionType,
      redirect: { transform: { queryTransform: { removeParams: ['hz_track'] } } },
    },
    condition: { urlFilter, isUrlFilterCaseSensitive: true, resourceTypes: [T('image')] },
  });
  const rules: Rule[] = [
    strip(1, '?hz_track='),
    strip(2, '&hz_track='),
    { id: 3, priority: 10, action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['ads.test'] } },
  ];
  await setSessionRules(sw, rules);
  const img = (host: string, q: string) => `<img src="${server.url(host, `/hzt/hzasset.gif${q}`)}">`;
  const page = await context.newPage();
  await page.goto(
    server.html(
      'site-a.test',
      '/rp',
      `<!DOCTYPE html>
       ${img('cdn.test', '?hz_track=a&t=first&x=1')}
       ${img('cdn.test', '?t=later&hz_track=b')}
       ${img('cdn.test', '?t=upper&HZ_TRACK=c')}
       ${img('ads.test', '?t=ad-plain')}
       ${img('ads.test', '?t=ad-param&hz_track=d')}`,
    ),
  );
  const cdn = server.hitsFor('cdn.test', '/hzt/hzasset.gif').map((h) => h.path).sort();
  const ads = server.hitsFor('ads.test', '/hzt/hzasset.gif').map((h) => h.path);
  observe('3c', { cdn, ads });
  expect(cdn).toEqual(['/hzt/hzasset.gif?t=first&x=1', '/hzt/hzasset.gif?t=later', '/hzt/hzasset.gif?t=upper&HZ_TRACK=c']);
  expect(ads).toEqual([]);
});

test('modifyHeaders at a higher priority does not shadow a block', async ({ context, sw, server }) => {
  await setSessionRules(sw, [
    setHeader(25),
    { id: 3, priority: 10, action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['cdn.test'] } },
  ]);
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/mhb', `<!DOCTYPE html><img src="${server.url('cdn.test', '/hzt/hzasset.gif?t=mhb')}">`));
  const reached = server.hit('cdn.test', '/hzt/hzasset.gif?t=mhb');
  observe('3d', { reached });
  expect(reached).toBe(false);
});
