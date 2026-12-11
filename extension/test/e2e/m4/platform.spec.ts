// M4: the platform facts the user's filters rest on (DESIGN.md section 2,
// "page tools" rows; VERIFIED.md "Page tools"), kept as tests so a browser
// update that changes them fails the suite. Runs against the real extension.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { copyExtension, DIST_TEST, expect, getServiceWorker, launchWithExtension, tabIdOf, test, waitForReconcile, waitForRulesets } from '../support/fixtures.ts';
import { inContentScript } from './support.ts';

test('content scripts cannot use storage.local, can read storage.session, and the levels survive a restart', async ({ server }) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-m4-levels-'));
  const ext = await copyExtension(DIST_TEST);
  const probe = async (context: Awaited<ReturnType<typeof launchWithExtension>>) => {
    const page = await context.newPage();
    const url = server.html('site-a.test', '/levels', '<!DOCTYPE html><p>levels</p>');
    await page.goto(url);
    const sw = await getServiceWorker(context);
    return inContentScript(sw, await tabIdOf(sw, url), async () => {
      const out: Record<string, string> = {};
      try {
        await chrome.storage.local.get('settings');
        out['localRead'] = 'ok';
      } catch {
        out['localRead'] = 'refused';
      }
      try {
        await chrome.storage.local.set({ settings: { schemaVersion: 1, blockade: true } });
        out['localWrite'] = 'ok';
      } catch {
        out['localWrite'] = 'refused';
      }
      try {
        await chrome.storage.session.get('cs:ready');
        out['sessionRead'] = 'ok';
      } catch {
        out['sessionRead'] = 'refused';
      }
      return out;
    });
  };
  try {
    let context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    let sw = await getServiceWorker(context);
    await waitForRulesets(sw);
    await waitForReconcile(sw);
    expect(await probe(context)).toEqual({ localRead: 'refused', localWrite: 'refused', sessionRead: 'ok' });
    await context.close();

    context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    sw = await getServiceWorker(context);
    expect(await probe(context)).toEqual({ localRead: 'refused', localWrite: 'refused', sessionRead: 'ok' });
    expect(await sw.evaluate(async () => ((await chrome.storage.local.get('settings'))['settings'] as { blockade?: boolean } | undefined)?.blockade === true)).toBe(false);
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(ext, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

test('a content script reads storage.session within a few milliseconds of document_start', async ({ context, sw, server }) => {
  await waitForReconcile(sw);
  const page = await context.newPage();
  const url = server.html('site-a.test', '/timing', '<!DOCTYPE html><p>timing</p>');
  await page.goto(url);
  const tabId = await tabIdOf(sw, url);
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    await page.goto(`${url}?i=${i}`);
    times.push(
      await inContentScript(sw, tabId, async () => {
        const t0 = performance.now();
        await chrome.storage.session.get(['cs:ready', 'cs:*', 'cs:site-a.test']);
        return performance.now() - t0;
      }),
    );
  }
  test.info().annotations.push({ type: 'storage.session.get ms', description: times.map((t) => t.toFixed(1)).join(', ') });
  expect(Math.min(...times)).toBeLessThan(50);
});

test("a content script's navigator.locks is the page's, not the extension's", async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const holder = await context.newPage();
  await holder.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await holder.evaluate(() => {
    void navigator.locks.request('hz-config', () => new Promise(() => undefined));
  });
  expect(await sw.evaluate(() => navigator.locks.request('hz-config', { ifAvailable: true }, (l) => (l ? 'granted' : 'busy')))).toBe('busy');
  const page = await context.newPage();
  const url = server.html('site-a.test', '/locks', '<!DOCTYPE html><p>locks</p>');
  await page.goto(url);
  expect(await inContentScript(sw, await tabIdOf(sw, url), () => navigator.locks.request('hz-config', { ifAvailable: true }, (l) => (l ? 'granted' : 'busy')))).toBe('granted');
});
