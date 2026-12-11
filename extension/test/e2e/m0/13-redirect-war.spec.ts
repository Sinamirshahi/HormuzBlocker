// M0 check 13: redirect.extensionPath to a web-accessible resource works for
// script and image requests (DESIGN.md section 5, redirect=).
import { test, expect, setSessionRules } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

const T = (t: string) => t as chrome.declarativeNetRequest.ResourceType;

test('redirect to a web-accessible resource', async ({ context, sw, server }) => {
  await setSessionRules(sw, [
    {
      id: 1,
      priority: 11,
      action: { type: 'redirect' as chrome.declarativeNetRequest.RuleActionType, redirect: { extensionPath: '/war/hz-test-marker.js' } },
      condition: { requestDomains: ['ads.test'], urlFilter: '/hzt/hzasset.js', resourceTypes: [T('script')] },
    },
    {
      id: 2,
      priority: 11,
      action: { type: 'redirect' as chrome.declarativeNetRequest.RuleActionType, redirect: { extensionPath: '/war/hz-test.svg' } },
      condition: { requestDomains: ['ads.test'], urlFilter: '/hzt/hzasset.gif', resourceTypes: [T('image')] },
    },
    // The plain block of the same requests, one step lower (section 6 bands).
    { id: 3, priority: 10, action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['ads.test'] } },
  ]);
  const page = await context.newPage();
  await page.goto(
    server.html(
      'site-a.test',
      '/war',
      `<!DOCTYPE html>
       <script>window.events = [];</script>
       <script src="${server.url('ads.test', '/hzt/hzasset.js?name=ad')}" onload="events.push('script:load')" onerror="events.push('script:error')"></script>
       <img id="img" src="${server.url('ads.test', '/hzt/hzasset.gif?t=war')}" onload="events.push('img:load')" onerror="events.push('img:error')">`,
    ),
  );
  await page.waitForFunction(() => (window as unknown as { events: string[] }).events.length === 2);
  const result = await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const img = document.getElementById('img') as HTMLImageElement;
    return {
      events: (w['events'] as string[]).sort(),
      originalScriptRan: w['__ran_ad'] === true,
      redirectedScriptRan: w['__hzWarRan'] === true,
      imgSize: `${img.naturalWidth}x${img.naturalHeight}`,
    };
  });
  const reachedServer = server.hitsFor('ads.test').length > 0;
  observe('13', { ...result, reachedServer });
  expect(result).toEqual({ events: ['img:load', 'script:load'], originalScriptRan: false, redirectedScriptRan: true, imgSize: '3x2' });
  expect(reachedServer).toBe(false);
});
