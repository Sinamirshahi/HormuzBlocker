// M6: the Analyzer's snapshot cache (DESIGN.md section 9). A timing test, so
// it runs in its own Playwright project after every other test, alone
// (playwright.config.ts): with another browser busy beside it, both opens
// carry the same extra delay and the ratio means less.

import { expect, test, waitForReconcile, waitForRulesets } from '../support/fixtures.ts';

test('the Analyzer snapshot is cached: the second open is at least five times faster', async ({ context, sw, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const open = async (fresh: boolean) => {
    const logger = await context.newPage();
    await logger.goto(`chrome-extension://${extensionId}/ui/logger/index.html`);
    if (fresh) {
      // Drop the snapshot (once the last one is written) and open again, so this open builds the engine.
      await expect(logger.getByTestId('analyzer-status')).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
      await logger.waitForTimeout(500);
      await logger.evaluate(
        () =>
          new Promise<void>((resolve) => {
            const r = indexedDB.open('hormuz');
            r.onsuccess = () => {
              const tx = r.result.transaction('analyzerCache', 'readwrite');
              tx.objectStore('analyzerCache').clear();
              tx.oncomplete = () => resolve();
            };
          }),
      );
      await logger.reload();
    }
    const status = logger.getByTestId('analyzer-status');
    await expect(status).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
    // From the logger's first script (boot.js) to the Analyzer's first possible answer: what the cache
    // changes. Navigation and parsing before it are the same for both opens; readyMs counts them too.
    const readyMs = Number(await status.getAttribute('data-ready-ms'));
    const r = { cached: await status.getAttribute('data-cached'), readyMs, ms: readyMs - Number(await status.getAttribute('data-start-ms')), phases: await status.getAttribute('data-phases') };
    // Let the snapshot be written before the page goes.
    await logger.waitForTimeout(fresh ? 500 : 0);
    await logger.close();
    return r;
  };
  // Three of each; the medians, so a busy machine does not decide it.
  const firsts = [];
  const seconds = [];
  for (let i = 0; i < 3; i++) {
    firsts.push(await open(true));
    seconds.push(await open(false));
  }
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[1]!;
  console.log(
    `[m6] analyzer ready, ms from the logger's first script: built ${firsts.map((x) => x.ms)}, cached ${seconds.map((x) => x.ms)}; from navigation: built ${firsts.map((x) => x.readyMs)}, cached ${seconds.map((x) => x.readyMs)}`,
  );
  expect(firsts.every((x) => x.cached === 'false')).toBe(true);
  expect(seconds.every((x) => x.cached === 'true')).toBe(true);
  expect(median(firsts.map((x) => x.ms)) / median(seconds.map((x) => x.ms))).toBeGreaterThanOrEqual(5);
});
