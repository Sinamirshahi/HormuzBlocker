// M3: cosmetic filtering from compiled lists (fixture: extension/test/fixtures/lists/test-content.txt).
import { test, expect, waitForReconcile, waitForRulesets, WorkerMonitor, type Page } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';

const PAGE = `<!DOCTYPE html><html><body>
  <div class="hz-ad" id="ad">ad</div>
  <div class="hz-ad2" id="ad2">ad2</div>
  <div class="hz-entity" id="entity">entity</div>
  <div class="hz-card" id="card"><span class="hz-sponsored">s</span></div>
  <div class="hz-sponsor" id="sponsor">Sponsored post</div>
  <div class="hz-sponsor" id="normal">Normal post</div>
  <div id="outer"><span class="hz-inner">inner</span></div>
  <div class="hz-post" id="post"><span class="hz-label">Ad</span></div>
  <div class="hz-post" id="post2"><span class="hz-label">Ads are bad</span></div>
  <div class="hz-remove" id="remove">remove me</div>
  <div class="hz-style" id="style">styled</div>
  <a class="hz-attr" id="attr" data-track="1" href="#">link</a>
  <div class="hz-control" id="control">visible</div>
  <div class="hz-mc" id="mc" style="color: rgb(9, 9, 9)">matches-css</div>
  <div class="hz-mc" id="mc2" style="color: rgb(8, 8, 8)">other colour</div>
  <div id="hz-xp">xpath</div>
  <div class="hz-mtl" id="mtl">this text is longer than twenty</div>
  <div class="hz-mtl" id="mtl2">short</div>
  <div class="hz-ma" id="ma" data-hz-ad="1">attr</div>
  <div class="hz-ma" id="ma2">no attr</div>
  <div class="hz-mp" id="mp">path matches</div>
  <div class="hz-mp2" id="mp2">path does not match</div>
  <script>setTimeout(() => { const d = document.createElement('div'); d.className = 'hz-late'; d.id = 'late'; d.textContent = 'late'; document.body.append(d); }, 300);</script>
</body></html>`;

async function load(page: Page, server: TestServer, host: string, path = '/cosmetic') {
  await page.goto(server.html(host, path, PAGE));
  await page.waitForTimeout(800); // procedural engine and the late element
}

const hidden = (page: Page, id: string) => page.evaluate((i) => { const e = document.getElementById(i); return !e ? 'removed' : getComputedStyle(e).display === 'none' ? 'hidden' : 'visible'; }, id);

test('specific, procedural and action filters apply on their site', async ({ context, sw, server }) => {
  await waitForRulesets(sw);
  const status = await waitForReconcile(sw);
  expect(status.ok).toBe(true);
  const page = await context.newPage();
  await load(page, server, 'site-a.test');
  const result = {
    ad: await hidden(page, 'ad'),
    ad2: await hidden(page, 'ad2'),
    card: await hidden(page, 'card'),
    sponsor: await hidden(page, 'sponsor'),
    normal: await hidden(page, 'normal'),
    outer: await hidden(page, 'outer'),
    post: await hidden(page, 'post'),
    post2: await hidden(page, 'post2'),
    remove: await hidden(page, 'remove'),
    late: await hidden(page, 'late'),
    control: await hidden(page, 'control'),
    style: await page.evaluate(() => getComputedStyle(document.getElementById('style')!).color),
    attr: await page.evaluate(() => document.getElementById('attr')!.hasAttribute('data-track')),
    operators: {
      mc: await hidden(page, 'mc'),
      mc2: await hidden(page, 'mc2'),
      xp: await hidden(page, 'hz-xp'),
      mtl: await hidden(page, 'mtl'),
      mtl2: await hidden(page, 'mtl2'),
      ma: await hidden(page, 'ma'),
      ma2: await hidden(page, 'ma2'),
      mp: await hidden(page, 'mp'),
      mp2: await hidden(page, 'mp2'),
    },
  };
  expect(result).toEqual({
    ad: 'hidden',
    ad2: 'hidden',
    card: 'hidden', // native :has()
    sponsor: 'hidden', // :has-text()
    normal: 'visible',
    outer: 'hidden', // :upward(1)
    post: 'hidden', // :has() with a procedural argument
    post2: 'visible',
    remove: 'removed',
    late: 'hidden', // added after load
    control: 'visible',
    style: 'rgb(1, 2, 3)',
    attr: false,
    operators: {
      mc: 'hidden', // :matches-css()
      mc2: 'visible',
      xp: 'hidden', // :xpath()
      mtl: 'hidden', // :min-text-length()
      mtl2: 'visible',
      ma: 'hidden', // :matches-attr()
      ma2: 'visible',
      mp: 'hidden', // :matches-path()
      mp2: 'visible',
    },
  });
});

test('exceptions, negated hosts, entities and the lists\' cosmetic switch', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  const page = await context.newPage();
  await load(page, server, 'sub.site-a.test');
  expect(await hidden(page, 'ad')).toBe('visible'); // sub.site-a.test#@#.hz-ad
  expect(await hidden(page, 'ad2')).toBe('visible'); // site-a.test,~sub.site-a.test##.hz-ad2
  await load(page, server, 'site-b.test');
  expect(await hidden(page, 'entity')).toBe('hidden'); // site-b.*##.hz-entity
  expect(await hidden(page, 'ad')).toBe('visible');
  await load(page, server, 'site-c.test');
  expect(await hidden(page, 'ad')).toBe('visible'); // @@||site-c.test^$specifichide
});

test('the stylesheet becomes user-origin, invisible to and unremovable by the page', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  const page = await context.newPage();
  await load(page, server, 'site-a.test');
  const r = await page.evaluate(() => {
    const ruleTexts = [...document.styleSheets, ...document.adoptedStyleSheets].flatMap((s) => {
      try {
        return [...s.cssRules].map((x) => x.cssText);
      } catch {
        return [];
      }
    });
    document.querySelectorAll('style, link[rel=stylesheet]').forEach((n) => n.remove());
    document.adoptedStyleSheets = [];
    return { pageSeesRule: ruleTexts.some((t) => t.includes('.hz-ad')), stillHidden: getComputedStyle(document.getElementById('ad')!).display === 'none' };
  });
  expect(r).toEqual({ pageSeesRule: false, stillHidden: true });
});

test('specific hiding is in place before first paint, also with the worker asleep', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const monitor = await WorkerMonitor.attach(context, extensionId);
  await monitor.stop();
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/paint', `<!DOCTYPE html><div class="hz-ad" id="ad">ad</div><script>window.hzAtParse = getComputedStyle(document.getElementById('ad')).display;</script>`));
  expect(await page.evaluate(() => (window as unknown as { hzAtParse: string }).hzAtParse)).toBe('none');
  await monitor.detach();
});

test('a trusted site gets no cosmetic filtering', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  const since = Date.now();
  await sw.evaluate(() => chrome.storage.local.set({ sites: { 'site-a.test': { network: false } } }));
  await waitForReconcile(sw, since);
  const page = await context.newPage();
  await load(page, server, 'site-a.test', '/trusted');
  expect(await hidden(page, 'ad')).toBe('visible');
  expect(await hidden(page, 'remove')).toBe('visible');
  await load(page, server, 'site-b.test', '/trusted');
  expect(await hidden(page, 'entity')).toBe('hidden');
});
