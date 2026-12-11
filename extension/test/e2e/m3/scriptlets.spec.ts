// M3: scriptlets from compiled lists, using uBO's own scriptlet code, as
// YouTube's filters do (fixture: extension/test/fixtures/lists/test-content.txt).
import { test, expect, waitForReconcile, type Page } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';

const PLAYER_JSON = JSON.stringify({ adPlacements: [{ ad: 1 }], adSlots: [1, 2], videoDetails: { videoId: 'v1' } });

function routes(server: TestServer, host: string) {
  server.route(host, '/hzt/player', { type: 'application/json', body: PLAYER_JSON });
  return server.html(
    host,
    '/scriptlets',
    `<!DOCTYPE html><html><head>
     <script>
       window.hzSeen = { adsEnabled: typeof window.hzAdsEnabled === 'undefined' ? 'undefined' : window.hzAdsEnabled,
                         entity: window.hzEntityScriptlet, disabled: window.hzDisabled };
       window.ytInitialPlayerResponse = { adPlacements: [1], videoDetails: { videoId: 'v1' } };
       window.hzParsed = JSON.parse('{"adPlacements":[1],"adSlots":[2],"keep":1}');
     </script>
     <script>window.hzAdMarker = 1; window.hzMarkedScriptRan = true;</script>
     <script>window.hzAbortReached = 'before'; try { void window.hzAbortMe; window.hzAbortReached = 'after'; } catch (e) { window.hzAbortReached = 'threw'; }</script>
     <script>window.hzTimers = []; setTimeout(function hzAdTimer() { window.hzTimers.push('ad'); }, 10); setTimeout(function () { window.hzTimers.push('ok'); }, 10);</script>
     <script src="${server.url('ads.test', '/hzt/noop-me.js')}" onload="window.hzNoopLoaded = true" onerror="window.hzNoopLoaded = false"></script>
     </head><body>scriptlets</body></html>`,
  );
}

async function results(page: Page) {
  return page.evaluate(async () => {
    const w = window as unknown as Record<string, any>;
    const fetched = await (await fetch('/hzt/player')).json();
    const xhrText: string = await new Promise((resolve) => {
      const x = new XMLHttpRequest();
      x.open('GET', '/hzt/player');
      x.onload = () => resolve(x.responseText);
      x.send();
    });
    return {
      seen: w['hzSeen'],
      ytAdPlacements: w['ytInitialPlayerResponse']?.adPlacements ?? 'undefined',
      ytVideo: w['ytInitialPlayerResponse']?.videoDetails?.videoId,
      parsed: w['hzParsed'],
      fetched,
      // Raw text: JSON.parse itself is pruned by the json-prune scriptlet.
      xhrText,
      markedScriptRan: w['hzMarkedScriptRan'] === true,
      abort: w['hzAbortReached'],
      timers: w['hzTimers'],
      noopLoaded: w['hzNoopLoaded'],
      // The framework's secret key must be gone, and no other global left behind.
      leaked: Object.getOwnPropertyNames(window).filter((k) => /^hz[0-9a-f]{32}$/.test(k)),
    };
  });
}

test('scriptlets rewrite globals, JSON, fetch and XHR before the page reads them', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  const page = await context.newPage();
  await page.goto(routes(server, 'site-a.test'));
  const r = await results(page);
  expect(r.seen.adsEnabled).toBe(false); // set-constant, before the first page script
  expect(r.ytAdPlacements).toBe('undefined'); // set ytInitialPlayerResponse.adPlacements undefined
  expect(r.ytVideo).toBe('v1');
  expect(r.parsed).toEqual({ keep: 1 }); // json-prune
  expect(r.fetched).toEqual({ videoDetails: { videoId: 'v1' } }); // json-prune-fetch-response
  expect(r.xhrText).toBe('{"adPlacements":[{"ad":1}],"adSlots":[],"videoDetails":{"videoId":"v1"}}'); // trusted-replace-xhr-response
  expect(r.markedScriptRan).toBe(false); // rmnt (isolated world) emptied the marked script
  expect(r.abort).toBe('threw'); // abort-on-property-read
  expect(r.timers).toEqual(['ok']); // no-setTimeout-if
  expect(r.noopLoaded).toBe(true); // redirect=noopjs served the neutered script
  expect(server.hitsFor('ads.test', '/hzt/noop-me.js')).toEqual([]);
  expect(r.leaked).toEqual([]);
});

test('scriptlet exceptions, entities and disable-all', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  const page = await context.newPage();
  await page.goto(routes(server, 'sub.site-a.test'));
  expect((await results(page)).seen.adsEnabled).toBe('undefined'); // sub.site-a.test#@#+js(set-constant, hzAdsEnabled, false)
  await page.goto(routes(server, 'site-b.test'));
  expect((await results(page)).seen.entity).toBe(1); // site-b.*##+js(...)
  await page.goto(routes(server, 'cdn.test'));
  expect((await results(page)).seen.disabled).toBeUndefined(); // cdn.test#@#+js()
});

test('a trusted site gets no scriptlets', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  const since = Date.now();
  await sw.evaluate(() => chrome.storage.local.set({ sites: { 'site-a.test': { network: false } } }));
  await waitForReconcile(sw, since);
  const page = await context.newPage();
  await page.goto(routes(server, 'site-a.test'));
  const r = await results(page);
  expect(r.seen.adsEnabled).toBe('undefined');
  expect(r.ytAdPlacements).toEqual([1]);
  expect(r.markedScriptRan).toBe(true);
});

test('the content scripts are registered for the enabled rulesets', async ({ sw }) => {
  const status = await waitForReconcile(sw);
  expect(status.ok).toBe(true);
  const ids = await sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id).filter((id) => id.startsWith('hz-')));
  expect(ids).toContain('hz-scriptlets-main');
  expect(ids).toContain('hz-scriptlets-isolated');
  expect(ids).toContain('hz-cosmetic');
  expect(ids.some((id) => id.startsWith('hz-cosmetic-core-'))).toBe(true);
  expect(ids.some((id) => id.startsWith('hz-cosmetic-test-content-'))).toBe(true);
});
