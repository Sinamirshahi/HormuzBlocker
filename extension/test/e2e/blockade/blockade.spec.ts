// Full Blockade, the text-only mode (DESIGN.md section 11): pages load their
// document and stylesheets and nothing else; trusted sites are exempt.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BLOCKADE_BADGE_COLOR } from '../../../src/sw/desired.ts';
import {
  test,
  expect,
  copyExtension,
  DIST_TEST,
  getServiceWorker,
  launchWithExtension,
  openExtensionPage,
  setSessionRules,
  tabIdOf,
  waitForReconcile,
  waitForRulesets,
  type BrowserContext,
  type Worker,
} from '../support/fixtures.ts';
import { gotoOutcome, observe } from '../support/pages.ts';
import type { TestServer } from '../support/server.ts';

async function setBlockade(sw: Worker, on: boolean): Promise<void> {
  const since = Date.now();
  await sw.evaluate(async (on) => {
    const cur = ((await chrome.storage.local.get('settings'))['settings'] ?? { schemaVersion: 1 }) as Record<string, unknown>;
    await chrome.storage.local.set({ settings: { ...cur, blockade: on } });
  }, on);
  const status = await waitForReconcile(sw, since);
  expect(status.ok).toBe(true);
}

async function blockadeRules(sw: Worker) {
  return sw.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 1 && r.id <= 9).map((r) => r.id));
}

async function badge(sw: Worker): Promise<{ color: number[]; title: string }> {
  return sw.evaluate(async () => ({ color: await chrome.action.getBadgeBackgroundColor({}), title: await chrome.action.getTitle({}) }));
}

/**
 * A page on `host` that uses every kind of request: its own and a third-party
 * stylesheet, an image, an external and an inline script, a frame, a web font
 * and a background image (both from the stylesheet). Subresources come from
 * cdn.test, under /hzt/ so that no filter list matches them.
 */
function richPage(server: TestServer, host: string, tag: string): string {
  const cdn = (p: string) => server.url('cdn.test', p);
  server.route(host, `/b-${tag}/style.css`, {
    type: 'text/css',
    body: `body { color: rgb(1, 2, 3); }
      .bg { width: 20px; height: 20px; background-image: url(${cdn(`/hzt/hzasset.png?t=${tag}-bg`)}); }
      @font-face { font-family: hzfont; src: url(${cdn(`/hzt/hzasset.woff2?t=${tag}-font`)}); }
      .f { font-family: hzfont, sans-serif; }`,
  });
  server.route('cdn.test', `/b-${tag}/cdn.css`, { type: 'text/css', body: '#text { font-weight: 700; }' });
  return server.html(
    host,
    `/b-${tag}`,
    `<!DOCTYPE html><html><head>
       <link rel="stylesheet" href="/b-${tag}/style.css">
       <link rel="stylesheet" href="${cdn(`/b-${tag}/cdn.css`)}">
     </head><body>
       <p id="text">Readable text</p>
       <p class="f">Text in a web font</p>
       <div class="bg"></div>
       <img src="${cdn(`/hzt/hzasset.gif?t=${tag}-img`)}">
       <script src="${cdn(`/hzt/hzasset.js?name=${tag}`)}"></script>
       <script>window.__inline = true; document.getElementById('text').dataset.js = '1';</script>
       <iframe src="${cdn(`/hzt/hzpage?t=${tag}-frame`)}"></iframe>
     </body></html>`,
  );
}

interface Outcome {
  document: boolean;
  stylesheet: boolean;
  thirdPartyStylesheet: boolean;
  styled: boolean;
  image: boolean;
  externalScriptRequested: boolean;
  externalScript: boolean;
  inlineScript: boolean;
  frame: boolean;
  font: boolean;
  background: boolean;
  fetch: boolean;
  firstPartyFetch: boolean;
}

/** Loads richPage on `host` and reports which of its requests got through. */
async function loadRichPage(context: BrowserContext, server: TestServer, host: string, tag: string, expectAll = false): Promise<Outcome> {
  const url = richPage(server, host, tag);
  const page = await context.newPage();
  await page.goto(url);
  // Fonts and background images are fetched after layout.
  await page.evaluate(() => document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))));
  const fetchUrl = server.url('cdn.test', `/hzt/hzempty?t=${tag}-fetch`);
  // fetch() from page.evaluate runs in the page and is subject to its CSP. A third-party
  // fetch is also blocked by rule 2; a first-party one only by the appended CSP.
  await page.evaluate((u) => fetch(u, { mode: 'no-cors', cache: 'no-store' }).then(() => 'ok', () => 'failed'), fetchUrl);
  await page.evaluate((u) => fetch(u, { cache: 'no-store' }).then(() => 'ok', () => 'failed'), server.url(host, `/hzt/hzempty?t=${tag}-fetch1p`));
  const hit = (h: string, p: string) => server.hit(h, p);
  const late = () => hit('cdn.test', `/hzt/hzasset.woff2?t=${tag}-font`) && hit('cdn.test', `/hzt/hzasset.png?t=${tag}-bg`);
  if (expectAll) await expect.poll(late).toBe(true);
  else await page.waitForTimeout(300);
  const inPage = await page.evaluate(
    (name) => ({
      styled: getComputedStyle(document.body).color === 'rgb(1, 2, 3)',
      inline: (window as unknown as Record<string, unknown>)['__inline'] === true && document.getElementById('text')?.dataset['js'] === '1',
      external: (window as unknown as Record<string, unknown>)[`__ran_${name}`] === true,
    }),
    tag,
  );
  await page.close();
  return {
    document: hit(host, `/b-${tag}`),
    stylesheet: hit(host, `/b-${tag}/style.css`),
    thirdPartyStylesheet: hit('cdn.test', `/b-${tag}/cdn.css`),
    styled: inPage.styled,
    image: hit('cdn.test', `/hzt/hzasset.gif?t=${tag}-img`),
    externalScriptRequested: hit('cdn.test', `/hzt/hzasset.js?name=${tag}`),
    externalScript: inPage.external,
    inlineScript: inPage.inline,
    frame: hit('cdn.test', `/hzt/hzpage?t=${tag}-frame`),
    font: hit('cdn.test', `/hzt/hzasset.woff2?t=${tag}-font`),
    background: hit('cdn.test', `/hzt/hzasset.png?t=${tag}-bg`),
    fetch: hit('cdn.test', `/hzt/hzempty?t=${tag}-fetch`),
    firstPartyFetch: hit(host, `/hzt/hzempty?t=${tag}-fetch1p`),
  };
}

const EVERYTHING: Outcome = {
  document: true,
  stylesheet: true,
  thirdPartyStylesheet: true,
  styled: true,
  image: true,
  externalScriptRequested: true,
  externalScript: true,
  inlineScript: true,
  frame: true,
  font: true,
  background: true,
  fetch: true,
  firstPartyFetch: true,
};

const TEXT_ONLY: Outcome = {
  document: true,
  stylesheet: true,
  thirdPartyStylesheet: true,
  styled: true,
  image: false,
  externalScriptRequested: false,
  externalScript: false,
  inlineScript: false,
  frame: false,
  font: false,
  background: false,
  fetch: false,
  firstPartyFetch: false,
};

test('Full Blockade lets through only the document and its stylesheets', async ({ context, sw, server }) => {
  // Control: without the mode, every request of the page goes through.
  expect(await loadRichPage(context, server, 'site-a.test', 'off', true)).toEqual(EVERYTHING);

  await setBlockade(sw, true);
  expect(await blockadeRules(sw)).toEqual([1, 2, 3, 4]);
  const on = await loadRichPage(context, server, 'site-a.test', 'on');
  observe('blockade', on);
  expect(on).toEqual(TEXT_ONLY);

  await setBlockade(sw, false);
  expect(await blockadeRules(sw)).toEqual([]);
  expect(await loadRichPage(context, server, 'site-a.test', 'again', true)).toEqual(EVERYTHING);
});

test("the extension's own requests are exempt, so list updates keep working", async ({ context, sw, server, extensionId }) => {
  await setBlockade(sw, true);
  const fromWorker = await sw.evaluate((u) => fetch(u, { cache: 'no-store' }).then((r) => r.status, () => 0), server.url('cdn.test', '/hzt/hzempty?t=own-worker'));
  const dash = await openExtensionPage(context, extensionId, 'ui/dashboard/index.html');
  const fromPage = await dash.evaluate((u) => fetch(u, { cache: 'no-store' }).then((r) => r.status, () => 0), server.url('cdn.test', '/hzt/hzempty?t=own-page'));
  // A web page's fetch of the same kind stays blocked.
  const web = await context.newPage();
  await web.goto(server.html('site-a.test', '/own-web', '<!DOCTYPE html><p>web</p>'));
  const fromWeb = await web.evaluate((u) => fetch(u, { cache: 'no-store', mode: 'no-cors' }).then(() => 'ok', () => 'failed'), server.url('cdn.test', '/hzt/hzempty?t=own-web'));
  observe('blockade-own', { fromWorker, fromPage, fromWeb });
  expect({ fromWorker, fromPage, fromWeb }).toEqual({ fromWorker: 200, fromPage: 200, fromWeb: 'failed' });
  expect(server.hit('cdn.test', '/hzt/hzempty?t=own-web')).toBe(false);
});

test("a site's own service worker still delivers the text, and nothing that is not text", async ({ context, sw, server }) => {
  // A pass-through worker, as many sites have: it answers every request with
  // fetch(event.request), which the browser reports as xmlhttprequest with no tab.
  server.route('site-a.test', '/hzswpass.js', {
    type: 'text/javascript',
    body: `self.addEventListener('install', () => self.skipWaiting());
      self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
      self.addEventListener('fetch', (e) => e.respondWith(fetch(e.request)));`,
  });
  server.html('site-a.test', '/swp/install', `<!DOCTYPE html><script>window.ready = navigator.serviceWorker.register('/hzswpass.js', { scope: '/' }).then(() => navigator.serviceWorker.ready);</script>`);
  const swPage = (tag: string) => {
    server.route('site-a.test', `/swp/${tag}.css`, { type: 'text/css', body: 'body { color: rgb(1, 2, 3); }' });
    server.route('cdn.test', `/swp/${tag}.css`, { type: 'text/css', body: '#text { font-weight: 700; }' });
    return server.html(
      'site-a.test',
      `/swp/${tag}`,
      `<!DOCTYPE html><link rel="stylesheet" href="/swp/${tag}.css"><link rel="stylesheet" href="${server.url('cdn.test', `/swp/${tag}.css`)}">
       <p id="text">via worker</p>
       <img id="img1p" src="/hzt/hzasset.gif?t=${tag}-1p"><img src="${server.url('cdn.test', `/hzt/hzasset.gif?t=${tag}-3p`)}">
       <script src="/hzt/hzasset.js?name=${tag}1p"></script>
       <script>window.__inline = true; fetch('/hzt/hzempty?t=${tag}-inline');</script>`,
    );
  };
  const outcome = async (page: import('@playwright/test').Page, tag: string) => ({
    document: server.hit('site-a.test', `/swp/${tag}`),
    stylesheet: server.hit('site-a.test', `/swp/${tag}.css`),
    thirdPartyStylesheet: server.hit('cdn.test', `/swp/${tag}.css`),
    ...(await page.evaluate(
      (tag) => ({
        styled: getComputedStyle(document.body).color === 'rgb(1, 2, 3)',
        firstPartyImageShown: (document.getElementById('img1p') as HTMLImageElement).naturalWidth > 0,
        firstPartyScriptRan: (window as unknown as Record<string, unknown>)[`__ran_${tag}1p`] === true,
      }),
      tag,
    )),
    thirdPartyImage: server.hit('cdn.test', `/hzt/hzasset.gif?t=${tag}-3p`),
  });

  const page = await context.newPage();
  await page.goto(server.url('site-a.test', '/swp/install'));
  await page.evaluate(() => (window as unknown as { ready: Promise<unknown> }).ready);
  // Control: the worker controls the next page, and everything goes through it.
  await page.goto(swPage('off'));
  expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await expect
    .poll(() => outcome(page, 'off'))
    .toEqual({ document: true, stylesheet: true, thirdPartyStylesheet: true, styled: true, firstPartyImageShown: true, firstPartyScriptRan: true, thirdPartyImage: true });

  await setBlockade(sw, true);
  await page.goto(swPage('on'));
  expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  expect(await page.locator('#text').textContent()).toBe('via worker');
  await page.waitForTimeout(300);
  const on = await outcome(page, 'on');
  const reached = { firstPartyImage: server.hit('site-a.test', '/hzt/hzasset.gif?t=on-1p'), firstPartyScript: server.hit('site-a.test', '/hzt/hzasset.js?name=on1p') };
  const inlineRan = await page.evaluate(() => (window as unknown as Record<string, unknown>)['__inline'] === true);
  const inlineFetch = server.hit('site-a.test', '/hzt/hzempty?t=on-inline');
  observe('blockade-site-sw', { ...on, reachedServerAnyway: reached, inlineRan, inlineFetch });
  // Text and first-party styles come through; images and external scripts neither
  // show nor run. Rule 3 works on response headers, so those first-party requests
  // did reach the server.
  expect(on).toEqual({ document: true, stylesheet: true, thirdPartyStylesheet: false, styled: true, firstPartyImageShown: false, firstPartyScriptRan: false, thirdPartyImage: false });
  // The documented limit (DESIGN.md section 11): such a page never gets the CSP,
  // so its inline script runs and its first-party text request goes out.
  expect({ inlineRan, inlineFetch }).toEqual({ inlineRan: true, inlineFetch: true });
});

test('images and videos opened directly in a tab are blocked; text and JSON load', async ({ context, sw, server }) => {
  server.route('cdn.test', '/hzt/hzvideo.mp4', { type: 'video/mp4', body: Buffer.alloc(64) });
  server.route('cdn.test', '/hzt/hznotes.txt', { type: 'text/plain; charset=utf-8', body: 'plain notes' });
  server.route('cdn.test', '/hzt/hzdata.json', { type: 'application/json', body: '{"a":1}' });
  await setBlockade(sw, true);
  // One tab per file: a blocked navigation leaves an error page that would interrupt the next one.
  const open = async (p: string) => {
    const page = await context.newPage();
    const outcome = await gotoOutcome(page, server.url('cdn.test', p));
    await page.close();
    return outcome;
  };
  const result = {
    image: await open('/hzt/hzasset.gif?t=direct'),
    video: await open('/hzt/hzvideo.mp4'),
    text: await open('/hzt/hznotes.txt'),
    json: await open('/hzt/hzdata.json'),
  };
  observe('blockade-direct', result);
  expect(result).toEqual({ image: 'blocked', video: 'blocked', text: 'loaded', json: 'loaded' });
});

test('a page served from the HTTP cache is restricted too', async ({ context, sw, server }) => {
  const img = server.url('cdn.test', '/hzt/hzasset.gif?t=cached');
  const cached = server.html('site-a.test', '/cached', `<!DOCTYPE html><p id="text">cached</p><img id="i" src="${img}"><script>window.__inline = true;</script>`, { 'cache-control': 'max-age=600' });
  server.html('site-a.test', '/to-cached', `<!DOCTYPE html><a id="go" href="${cached}">go</a>`);
  const page = await context.newPage();
  await page.goto(cached);
  expect(await page.evaluate(() => (window as unknown as Record<string, unknown>)['__inline'] === true)).toBe(true);
  const documentHits = () => server.hitsFor('site-a.test', '/cached').length;
  expect(documentHits()).toBe(1);

  await setBlockade(sw, true);
  await page.goto(server.url('site-a.test', '/to-cached'));
  await Promise.all([page.waitForURL(cached), page.click('#go')]);
  const fromCache = documentHits() === 1;
  const inlineRan = await page.evaluate(() => (window as unknown as Record<string, unknown>)['__inline'] === true);
  const imageShown = await page.evaluate(() => (document.getElementById('i') as HTMLImageElement).naturalWidth > 0);
  observe('blockade-http-cache', { fromCache, inlineRan, imageShown });
  expect(fromCache).toBe(true);
  expect({ inlineRan, imageShown }).toEqual({ inlineRan: false, imageShown: false });
});

test('trusted sites load normally under Full Blockade, other sites stay text-only', async ({ context, sw, server }) => {
  const since = Date.now();
  await sw.evaluate(() => chrome.storage.local.set({ sites: { 'site-a.test': { network: false } } }));
  await waitForReconcile(sw, since);
  await setBlockade(sw, true);
  expect(await loadRichPage(context, server, 'site-a.test', 'trusted', true)).toEqual(EVERYTHING);
  expect(await loadRichPage(context, server, 'site-b.test', 'untrusted')).toEqual(TEXT_ONLY);
});

test('Full Blockade outranks list exceptions and the firewall band', async ({ context, sw, server }) => {
  const P = { LIST_EXCEPTION: 20, USER_IMPORTANT: 131, FIREWALL_MAX: 2999 };
  await setSessionRules(sw, [
    // A list's $document exception and a firewall-band one on the page...
    { id: 1, priority: P.LIST_EXCEPTION, action: { type: 'allowAllRequests' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['site-b.test'], resourceTypes: ['main_frame' as chrome.declarativeNetRequest.ResourceType] } },
    { id: 2, priority: P.FIREWALL_MAX, action: { type: 'allowAllRequests' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['site-b.test'], resourceTypes: ['main_frame' as chrome.declarativeNetRequest.ResourceType] } },
    // ...and plain allows for the subresources' host.
    { id: 3, priority: P.USER_IMPORTANT, action: { type: 'allow' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['cdn.test'] } },
    { id: 4, priority: P.FIREWALL_MAX, action: { type: 'allow' as chrome.declarativeNetRequest.RuleActionType }, condition: { requestDomains: ['cdn.test'] } },
  ]);
  await setBlockade(sw, true);
  expect(await loadRichPage(context, server, 'site-b.test', 'outranks')).toEqual(TEXT_ONLY);
});

test('the popup switch turns Full Blockade on and off, with badge colour and title', async ({ context, sw, server, extensionId }) => {
  expect(await badge(sw)).toEqual({ color: [0, 0, 0, 0], title: 'HormuzBlocker' });
  const page = await context.newPage();
  const url = server.html('site-a.test', '/popup-target', '<!DOCTYPE html><p>target</p>');
  await page.goto(url);
  const tabId = await tabIdOf(sw, url);
  const popup = await openExtensionPage(context, extensionId, `ui/popup/index.html?tabId=${tabId}`);
  const box = popup.getByTestId('blockade');
  await expect(box).not.toBeChecked();

  await box.click();
  await expect(box).toBeChecked();
  await expect(popup.getByTestId('blockade-help')).toContainText('On.');
  await expect(popup.getByTestId('reload')).toBeVisible();
  // The popup offers the reload only after the reconciler has put the rules in place.
  expect(await blockadeRules(sw)).toEqual([1, 2, 3, 4]);
  expect(await sw.evaluate(async () => ((await chrome.storage.local.get('settings'))['settings'] as { blockade?: boolean }).blockade)).toBe(true);
  expect(await badge(sw)).toEqual({ color: BLOCKADE_BADGE_COLOR, title: 'HormuzBlocker: Full Blockade (text only)' });

  const since2 = Date.now();
  await box.click();
  await expect(box).not.toBeChecked();
  await waitForReconcile(sw, since2);
  expect(await blockadeRules(sw)).toEqual([]);
  expect(await badge(sw)).toEqual({ color: [0, 0, 0, 0], title: 'HormuzBlocker' });
});

test('the dashboard shows a banner while Full Blockade is on, and can turn it off', async ({ context, sw, extensionId }) => {
  const dash = await openExtensionPage(context, extensionId, 'ui/dashboard/index.html#lists');
  await expect(dash.getByTestId('blockade-banner')).toHaveCount(0);
  await setBlockade(sw, true);
  await expect(dash.getByTestId('blockade-banner')).toBeVisible();
  await dash.getByTestId('blockade-banner').getByRole('button').click();
  await expect(dash.getByTestId('blockade-off-notice')).toContainText('Reload pages that are already open');
  await expect(dash.getByTestId('blockade-banner')).toHaveCount(0);
  expect(await blockadeRules(sw)).toEqual([]);
});

test('Full Blockade and its badge survive a browser restart', async ({ server }) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-restart-'));
  // One copy for both launches: an unpacked extension's id comes from its path.
  const ext = await copyExtension(DIST_TEST);
  try {
    let context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    let sw = await getServiceWorker(context);
    await waitForRulesets(sw);
    await waitForReconcile(sw);
    await setBlockade(sw, true);
    await context.close();

    context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    sw = await getServiceWorker(context);
    await waitForRulesets(sw);
    expect(await blockadeRules(sw)).toEqual([1, 2, 3, 4]);
    await expect.poll(async () => (await badge(sw)).color).toEqual(BLOCKADE_BADGE_COLOR);
    expect(await loadRichPage(context, server, 'site-b.test', 'restart')).toEqual(TEXT_ONLY);
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(ext, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});
