// M0 check 9: the userScripts API (DESIGN.md section 8, decision D8).
import { test, expect, type BrowserContext } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

/** Switches on "Allow User Scripts" on the extension's details page. */
export async function allowUserScripts(context: BrowserContext, extensionId: string): Promise<void> {
  const page = await context.newPage();
  await page.goto(`chrome://extensions/?id=${extensionId}`);
  await page.locator('extensions-toggle-row#allow-user-scripts cr-toggle').click();
  await page.waitForTimeout(300);
  await page.close();
}

test('userScripts: toggle, MAIN world at document_start', async ({ context, sw, server, extensionId }) => {
  const before = await sw.evaluate(() => typeof chrome.userScripts);
  await allowUserScripts(context, extensionId);
  const afterLive = await sw.evaluate(() => typeof chrome.userScripts);
  const hasExecute = await sw.evaluate(() => typeof chrome.userScripts?.execute === 'function');

  await sw.evaluate(() =>
    chrome.userScripts.register([
      {
        id: 'probe',
        matches: ['http://site-a.test/*'],
        js: [{ code: 'window.__hzUS = performance.now();' }],
        world: 'MAIN' as chrome.userScripts.ExecutionWorld,
        runAt: 'document_start' as chrome.extensionTypes.RunAt,
        allFrames: true,
      },
    ]),
  );
  const page = await context.newPage();
  await page.goto(
    server.html(
      'site-a.test',
      '/us',
      `<!DOCTYPE html><html><head><script>window.__seenByFirstScript = typeof window.__hzUS;</script></head><body>x</body></html>`,
    ),
  );
  const seen = await page.evaluate(() => (window as unknown as { __seenByFirstScript: string }).__seenByFirstScript);
  observe('9a', { before, afterLive, hasExecute, seenByFirstInlineScript: seen });
  expect(before).toBe('undefined');
  expect(afterLive).toBe('object');
  expect(hasExecute).toBe(true);
  expect(seen).toBe('number');
});
