// M0 check 10: user-origin CSS through the worker's insertCSS handler
// (DESIGN.md section 8). How long from document_start until the stylesheet is
// in place, with the worker awake and asleep, compared with first paint.
import { test, expect, WorkerMonitor, type Page } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

const RUNS = 5;

async function measure(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => document.documentElement.dataset['hzCssDone'] !== undefined, null, { timeout: 10_000 });
  return page.evaluate(() => {
    const d = document.documentElement.dataset;
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null;
    return {
      ok: d['hzCssOk'] === 'true',
      applied: d['hzCssApplied'] === 'true',
      cssMs: Number(d['hzCssDone']) - Number(d['hzCssStart']),
      cssAt: Number(d['hzCssDone']),
      fcpAt: fcp,
    };
  });
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

test('insertCSS via the worker: awake vs asleep', async ({ context, sw, server, extensionId }) => {
  await sw.evaluate(() =>
    chrome.scripting.registerContentScripts([
      { id: 'probe', js: ['test/content-probe.js'], matches: ['http://site-a.test/*'], runAt: 'document_start', allFrames: true },
    ]),
  );
  const url = server.html('site-a.test', '/css', '<!DOCTYPE html><html><body><h1>Article</h1><p>Text</p></body></html>');
  const monitor = await WorkerMonitor.attach(context, extensionId);
  const page = await context.newPage();

  const awake = [];
  for (let i = 0; i < RUNS; i++) awake.push(await measure(page, url));
  const asleep = [];
  for (let i = 0; i < RUNS; i++) {
    await monitor.stop();
    asleep.push(await measure(page, url));
  }
  await monitor.detach();

  const summary = (runs: Awaited<ReturnType<typeof measure>>[]) => ({
    allApplied: runs.every((r) => r.ok && r.applied),
    medianCssMs: Math.round(median(runs.map((r) => r.cssMs))),
    maxCssMs: Math.round(Math.max(...runs.map((r) => r.cssMs))),
    cssBeforeFirstPaint: runs.filter((r) => r.fcpAt !== null && r.cssAt <= r.fcpAt).length + `/${runs.length}`,
    medianFcpAt: Math.round(median(runs.map((r) => r.fcpAt ?? NaN))),
  });
  const result = { awake: summary(awake), asleep: summary(asleep) };
  observe('10', result);
  expect(result.awake.allApplied).toBe(true);
  expect(result.asleep.allApplied).toBe(true);
});

// The provisional path DESIGN.md section 8 adopts: CSS applied synchronously by
// the content script, so first paint never waits for the worker.
test('provisional CSS from the isolated world via adoptedStyleSheets', async ({ context, sw, server }) => {
  await sw.evaluate(() =>
    chrome.scripting.registerContentScripts([
      { id: 'probe', js: ['test/content-probe.js'], matches: ['http://site-a.test/*'], runAt: 'document_start', allFrames: true },
    ]),
  );
  const page = await context.newPage();
  await page.goto(server.html('site-a.test', '/local-css', '<!DOCTYPE html><html><body><p>Text</p></body></html>'));
  await page.waitForFunction(() => document.documentElement.dataset['hzCssDone'] !== undefined);
  const result = await page.evaluate(() => {
    const d = document.documentElement.dataset;
    const el = document.querySelector('hz-probe-local')!;
    return {
      appliedSynchronously: d['hzLocalApplied'] === 'true',
      localMs: Number(d['hzLocalMs']),
      stillApplied: getComputedStyle(el).display === 'none',
      // Seen from the page's main world:
      pageSeesAdoptedSheets: document.adoptedStyleSheets.length,
      pageSeesUserSheetInStyleSheets: [...document.styleSheets].some((s) => {
        try {
          return [...s.cssRules].some((r) => r.cssText.includes('hz-probe {'));
        } catch {
          return false;
        }
      }),
    };
  });
  observe('10b', result);
  expect(result.appliedSynchronously).toBe(true);
  expect(result.stillApplied).toBe(true);
  // The user-origin sheet is invisible to the page.
  expect(result.pageSeesUserSheetInStyleSheets).toBe(false);
});
