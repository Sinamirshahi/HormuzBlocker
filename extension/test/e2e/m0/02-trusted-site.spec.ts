// M0 check 2: the trusted-site rule pair of DESIGN.md section 8 allows
// everything on the site, including service-worker requests, and nothing elsewhere.
import { test, expect, setDynamicRules, setSessionRules, type Rule } from '../support/fixtures.ts';
import { observe, pageWithAdAndFrame, serviceWorkerPage, swFetch } from '../support/pages.ts';

const T = (t: string) => t as chrome.declarativeNetRequest.ResourceType;

const listBlock: Rule[] = [
  { id: 1, priority: 10, action: { type: 'block' }, condition: { requestDomains: ['ads.test'] } },
  // A list rule blocking site-a's own document, to show the pair also wins there.
  { id: 2, priority: 30, action: { type: 'block' }, condition: { requestDomains: ['site-a.test'], urlFilter: '/blocked-doc', resourceTypes: [T('main_frame')] } },
];

const trustedPair = (sites: string[]): Rule[] => [
  { id: 1000, priority: 5000, action: { type: 'allowAllRequests' }, condition: { requestDomains: sites, resourceTypes: [T('main_frame')] } },
  { id: 1001, priority: 5000, action: { type: 'allow' }, condition: { topDomains: sites } },
];

async function visit(context: import('@playwright/test').BrowserContext, server: import('../support/server.ts').TestServer, host: string, tag: string) {
  const page = await context.newPage();
  await page.goto(pageWithAdAndFrame(server, host, tag));
  await page.goto(serviceWorkerPage(server, host));
  await swFetch(page, server.url('ads.test', `/hzt/hzasset.gif?t=${tag}-sw`));
  await page.close();
  return {
    top: server.hit('ads.test', `/hzt/hzasset.gif?t=${tag}-top`),
    frame: server.hit('ads.test', `/hzt/hzasset.gif?t=${tag}-frame`),
    sw: server.hit('ads.test', `/hzt/hzasset.gif?t=${tag}-sw`),
  };
}

test('trusted-site pair allows everything on the site and nothing elsewhere', async ({ context, sw, server }) => {
  await setDynamicRules(sw, listBlock);
  await setSessionRules(sw, trustedPair(['site-a.test']));
  server.html('site-a.test', '/blocked-doc', '<!DOCTYPE html><p>doc</p>');

  const a = await visit(context, server, 'site-a.test', 'a');
  const sub = await visit(context, server, 'sub.site-a.test', 'sub');
  const b = await visit(context, server, 'site-b.test', 'b');
  const page = await context.newPage();
  await page.goto(server.url('site-a.test', '/blocked-doc'));
  const docLoaded = server.hit('site-a.test', '/blocked-doc');

  observe('2a', { a, sub, b, docLoaded });
  expect(a).toEqual({ top: true, frame: true, sw: true });
  expect(sub).toEqual({ top: true, frame: true, sw: true });
  expect(b).toEqual({ top: false, frame: false, sw: false });
  expect(docLoaded).toBe(true);
});

test('which half of the pair is needed', async ({ context, sw, server }) => {
  await setDynamicRules(sw, listBlock);
  const [allowAll, allowTop] = trustedPair(['site-a.test']);

  await setSessionRules(sw, [allowAll!]);
  const onlyAllowAll = await visit(context, server, 'site-a.test', 'aa');
  await setSessionRules(sw, [allowTop!]);
  const onlyTopAllow = await visit(context, server, 'site-a.test', 'at');

  observe('2b', { onlyAllowAll, onlyTopAllow });
  // allowAllRequests does not cover the page's service worker; allow+topDomains does.
  expect(onlyAllowAll).toEqual({ top: true, frame: true, sw: false });
  expect(onlyTopAllow).toEqual({ top: true, frame: true, sw: true });
});
