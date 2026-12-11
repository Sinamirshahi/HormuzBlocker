// M0 checks 5 and 6: webRequest as an optional, observe-only permission
// (DESIGN.md sections 9 and 12, decision D10).
import { test, expect, openExtensionPage, runWithUserGesture, setDynamicRules, WorkerMonitor } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

type Event = { event: string; url: string; error?: string; type: string; tabId: number; initiator?: string; statusCode?: number; redirectUrl?: string };

async function grantWebRequest(page: import('@playwright/test').Page) {
  // permissions.request needs a user gesture.
  await page.evaluate(() => {
    (window as unknown as Record<string, unknown>)['__hzOnGesture'] = () => chrome.permissions.request({ permissions: ['webRequest'] });
  });
  return runWithUserGesture(page);
}

test('optional webRequest: grant, live availability, events for blocked requests', async ({ context, sw, server, extensionId }) => {
  const before = await sw.evaluate(() => typeof chrome.webRequest);
  const page = await openExtensionPage(context, extensionId);
  const grant = await grantWebRequest(page);
  const afterInPage = await page.evaluate(() => typeof chrome.webRequest);
  const afterInWorker = await sw.evaluate(() => typeof chrome.webRequest);

  // Observe from the extension page (the logger design): no worker involvement.
  await page.evaluate(() => {
    const w = window as unknown as { __events: unknown[] };
    w.__events = [];
    const filter = { urls: ['<all_urls>'] };
    const rec = (event: string) => (d: { url: string; type: string; tabId: number; initiator?: string }) => {
      if (d.url.includes('.test')) {
        const x = d as unknown as Record<string, unknown>;
        w.__events.push({ event, url: d.url, type: d.type, tabId: d.tabId, initiator: d.initiator, error: x['error'], statusCode: x['statusCode'], redirectUrl: x['redirectUrl'] });
      }
      return undefined;
    };
    chrome.webRequest.onBeforeRequest.addListener(rec('onBeforeRequest'), filter);
    chrome.webRequest.onBeforeRedirect.addListener(rec('onBeforeRedirect'), filter);
    chrome.webRequest.onCompleted.addListener(rec('onCompleted'), filter);
    chrome.webRequest.onErrorOccurred.addListener(rec('onErrorOccurred'), filter);
  });

  await setDynamicRules(sw, [
    { id: 1, priority: 10, action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['ads.test'] } },
    {
      id: 2,
      priority: 25,
      action: { type: 'redirect' as chrome.declarativeNetRequest.RuleActionType, redirect: { transform: { queryTransform: { removeParams: ['hz_track'] } } } },
      condition: { requestDomains: ['cdn.test'], urlFilter: '?hz_track=', isUrlFilterCaseSensitive: true },
    },
  ]);
  const site = await context.newPage();
  await site.goto(
    server.html(
      'site-a.test',
      '/wr',
      `<!DOCTYPE html>
       <img src="${server.url('ads.test', '/hzt/hzasset.gif?t=wr')}">
       <img src="${server.url('cdn.test', '/hzt/hzasset.gif?hz_track=x')}">`,
    ),
  );
  await page.waitForTimeout(500);
  const events = await page.evaluate(() => (window as unknown as { __events: Event[] }).__events);
  const byUrl: Record<string, Event[]> = {};
  for (const e of events) (byUrl[e.url.replace(/:\d+/, '')] ??= []).push(e);

  observe('5', { before, grant, afterInPage, afterInWorker, events: byUrl });
  expect(before).toBe('undefined');
  // No prompt: webRequest carries no permission warning.
  expect(grant).toEqual({ ok: true, value: true });
  // Available at once, without reloading the page or restarting the worker.
  expect(afterInPage).toBe('object');
  expect(afterInWorker).toBe('object');

  const blocked = byUrl['http://ads.test/hzt/hzasset.gif?t=wr'] ?? [];
  expect(blocked.map((e) => e.event)).toEqual(['onBeforeRequest', 'onErrorOccurred']);
  expect(blocked[1]?.error).toBe('net::ERR_BLOCKED_BY_CLIENT');
  const redirected = byUrl['http://cdn.test/hzt/hzasset.gif?hz_track=x'] ?? [];
  expect(redirected.map((e) => e.event)).toEqual(['onBeforeRequest', 'onBeforeRedirect']);
  expect(redirected[1]?.redirectUrl).toMatch(/\/hzasset\.gif$/);
});

test('top-level permission gate wakes the worker after a grant', async ({ context, sw, server, extensionId }) => {
  const monitor = await WorkerMonitor.attach(context, extensionId);
  const page = await openExtensionPage(context, extensionId);
  await grantWebRequest(page);

  // The running worker evaluated its gate before the grant, so no listener is
  // registered yet. Restart it so the top-level code runs with the permission.
  await monitor.stop();
  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'probe:ping' }));
  const gateAfterRestart = await sw.evaluate(() => (globalThis as unknown as { __hzProbe: { webRequestAvailable(): boolean } }).__hzProbe.webRequestAvailable());

  // Stop it again: a page load must wake it through the registered listener.
  await monitor.stop();
  const mark = monitor.statuses.length;
  const site = await context.newPage();
  await site.goto(server.html('site-a.test', '/gate', '<!DOCTYPE html><p>gate</p>'));
  await monitor.waitUntil(() => monitor.startedSince(mark), 10_000, 'worker was not woken').catch(() => undefined);
  const wokeUp = monitor.startedSince(mark);
  await site.waitForTimeout(500);
  const hits = await sw.evaluate(() => (globalThis as unknown as { __hzProbe: { gateHits(): Promise<string[]> } }).__hzProbe.gateHits());
  await monitor.detach();

  observe('6', { gateAfterRestart, wokeUp, statuses: monitor.statuses, gateHits: hits.filter((h) => h.includes('.test')) });
  expect(gateAfterRestart).toBe(true);
  expect(wokeUp).toBe(true);
  expect(hits.some((h) => h.includes('site-a.test') && h.includes('/gate'))).toBe(true);
});
