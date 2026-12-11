// M4b: the page tools (DESIGN.md sections 19.4 to 19.8).

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { copyExtension, DIST_TEST, expect, getServiceWorker, launchWithExtension, tabIdOf, test, waitForReconcile, waitForRulesets, WorkerMonitor, type Page, type Worker } from '../support/fixtures.ts';
import type { TestServer } from '../support/server.ts';
import { display } from '../m4/support.ts';
import { clickControl, extensionPage, inspect, isolated, startTool, toolSession, userFiltersText, waitForTool } from './support.ts';

/** Four similar cards in a feed; the target has its own id. The page swallows contextmenu. */
function feedPage(server: TestServer, host: string, pathname: string, extraHead = '', extraBody = ''): string {
  return server.html(
    host,
    pathname,
    `<!DOCTYPE html><html><head><style>body{margin:0;font:16px sans-serif} .card{height:60px;margin:6px;background:#eee}</style>
     <script>addEventListener('contextmenu', (e) => { e.stopImmediatePropagation(); e.preventDefault(); }, true);</script>${extraHead}</head>
     <body><section id="feed">
       <div class="card sponsored">one</div>
       <div class="card sponsored" id="promo-7">target</div>
       <div class="card sponsored">three</div>
       <div class="card sponsored">four</div>
     </section>
     <div id="generated" style="padding:10px"><div class="css-1dbjc4n r-1awozwy">generated</div></div>
     ${extraBody}</body></html>`,
  );
}

async function open(context: Parameters<typeof extensionPage>[0], sw: Worker, url: string): Promise<{ page: Page; tabId: number }> {
  const page = await context.newPage();
  await page.goto(url);
  return { page, tabId: await tabIdOf(sw, url) };
}

test('right-click selects the clicked element, also when the page swallows the event', async ({ context, sw, server, extensionId }) => {
  await waitForRulesets(sw);
  await waitForReconcile(sw);
  const { page, tabId } = await open(context, sw, feedPage(server, 'site-a.test', '/b1'));
  await page.click('#promo-7', { button: 'right' });
  const ext = await extensionPage(context, extensionId);
  expect(await startTool(ext, tabId, 'picker', { frameId: 0, frameUrl: page.url() })).toEqual({ ok: true });
  const i = await waitForTool(sw, tabId, 'picker');
  expect(i.state).toMatchObject({ mode: 'selected', selector: '#promo-7', count: 1 });
});

test('without the recorder, the menu hints find the image, the frame, or nothing (hover mode)', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  // A trusted site gets no content scripts, so no right-click recorder.
  await sw.evaluate(() => chrome.storage.local.set({ sites: { 'site-c.test': { network: false } } }));
  await waitForReconcile(sw, Date.now() - 50);
  const img = server.url('cdn.test', '/hzt/hzasset.gif?t=hint');
  const frame = server.html('cdn.test', '/hzt/hzframe-hint', '<!DOCTYPE html><p>frame</p>');
  const url = server.html('site-c.test', '/b2', `<!DOCTYPE html><div id="wrap"><img id="pic" src="${img}" width="80" height="40"></div><iframe id="fr" src="${frame}" width="200" height="80"></iframe>`);
  const { tabId } = await open(context, sw, url);
  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'picker', { frameId: 0, srcUrl: img, mediaType: 'image' });
  // The wrapper is wider than the image, so the image itself is the target.
  expect((await waitForTool(sw, tabId, 'picker')).state).toMatchObject({ mode: 'selected', selector: '#pic' });
  await startTool(ext, tabId, 'picker', { frameId: 7, frameUrl: frame });
  await expect.poll(async () => (await inspect(sw, tabId)).state?.selector).toBe('#fr');
  await startTool(ext, tabId, 'picker', { frameId: 0 });
  await expect.poll(async () => (await inspect(sw, tabId)).state?.mode).toBe('hover');
});

test('candidates: only this one, all like it, the size slider, and generated names', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const { page, tabId } = await open(context, sw, feedPage(server, 'site-a.test', '/b3'));
  await page.click('#promo-7', { button: 'right' });
  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'picker', { frameId: 0 });
  const s = (await waitForTool(sw, tabId, 'picker')).state!;
  // div.card.sponsored and .card match the same four elements: merged, the shorter text kept.
  expect(s.candidates!.map((c) => [c.kind, c.selector, c.count])).toEqual([
    ['one', '#promo-7', 1],
    ['like', '.card', 4],
  ]);

  // The slider: one step up makes the feed the target.
  await clickControl(page, sw, tabId, 'size');
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await inspect(sw, tabId)).state?.index).toBe(1);
  expect((await inspect(sw, tabId)).state?.selector).toBe('#feed');

  // An element with only generated class names: a position rule and the warning.
  await page.click('#generated > div', { button: 'right' });
  await startTool(ext, tabId, 'picker', { frameId: 0 });
  await expect.poll(async () => (await inspect(sw, tabId)).state?.generated).toBe(true);
  const g = (await inspect(sw, tabId)).state!;
  expect(g.selector).toBe('#generated > div');
  expect(g.warnings!.some((w) => w.includes('generates'))).toBe(true);
});

test('Hide: gone at once, saved under the dated comment, hidden after a reload; Undo takes it back', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const url = feedPage(server, 'site-a.test', '/b4', '', `<script>requestAnimationFrame(() => { window.hzFirstFrame = getComputedStyle(document.getElementById('promo-7')).display; });</script>`);
  const { page, tabId } = await open(context, sw, url);
  await page.click('#promo-7', { button: 'right' });
  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'picker', { frameId: 0 });
  await waitForTool(sw, tabId, 'picker');
  const saved = Date.now();
  await clickControl(page, sw, tabId, 'hide');
  await expect.poll(() => display(page, 'promo-7')).toBe('hidden');
  await waitForReconcile(sw, saved);
  expect(await display(page, 'feed')).toBe('visible');
  const today = new Date().toISOString().slice(0, 10);
  const origin = new URL(url).origin;
  expect(await userFiltersText(sw)).toBe(`! ${today} ${origin}\nsite-a.test###promo-7\n`);

  // After a reload the rule comes from storage.session, read in a few milliseconds:
  // usually before the first frame, but not always under load (VERIFIED.md, M4b).
  await page.reload();
  await expect.poll(() => display(page, 'promo-7')).toBe('hidden');
  test.info().annotations.push({ type: 'first frame', description: String(await page.evaluate(() => (window as unknown as { hzFirstFrame?: string }).hzFirstFrame)) });

  // Undo, from the notice after saving.
  await page.click('#feed', { button: 'right', position: { x: 5, y: 5 } });
  await page.click('.card >> nth=0', { button: 'right' });
  await startTool(ext, tabId, 'picker', { frameId: 0 });
  await waitForTool(sw, tabId, 'picker');
  await clickControl(page, sw, tabId, 'cand-1');
  await clickControl(page, sw, tabId, 'hide');
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('.card')].filter((e) => getComputedStyle(e).display !== 'none').length)).toBe(0);
  await clickControl(page, sw, tabId, 'undo');
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('.card')].filter((e) => getComputedStyle(e).display !== 'none').length)).toBe(3);
  expect(await userFiltersText(sw)).toBe(`! ${today} ${origin}\nsite-a.test###promo-7\n`);
});

test('"Also stop it from loading" saves a network rule limited to the site, and the image is no longer requested', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const img = server.url('cdn.test', '/hzt/hzasset.gif?t=stop');
  const url = server.html('site-a.test', '/b5', `<!DOCTYPE html><div class="banner-slot" id="slot" style="display:inline-flex"><img src="${img}" width="300" height="100"></div>`);
  const { page, tabId } = await open(context, sw, url);
  await page.click('#slot img', { button: 'right' });
  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'picker', { frameId: 0 });
  const s = (await waitForTool(sw, tabId, 'picker')).state!;
  expect(s.selector).toBe('#slot');
  expect(s.network![0]).toBe(`||cdn.test:${new URL(img).port}/hzt/hzasset.gif$image,domain=site-a.test`);
  await clickControl(page, sw, tabId, 'stop-loading');
  await clickControl(page, sw, tabId, 'hide');
  await expect.poll(() => display(page, 'slot')).toBe('hidden');
  expect((await userFiltersText(sw)).split('\n').slice(1, 3)).toEqual(['site-a.test###slot', s.network![0]]);
  await waitForReconcile(sw, Date.now() - 2_000);
  await expect.poll(() => sw.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 100_000 && r.id <= 199_999).length)).toBe(1);
  const before = server.hitsFor('cdn.test', '/hzt/hzasset.gif?t=stop').length;
  await page.reload();
  await page.waitForTimeout(300);
  expect(server.hitsFor('cdn.test', '/hzt/hzasset.gif?t=stop').length).toBe(before);
});

test('zapper and "Just this once": removed until reload, nothing stored, Ctrl+Z, and a scroll lock undone', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const url = feedPage(
    server,
    'site-a.test',
    '/b6',
    '<style>html{overflow:hidden} #cover{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:100} .tall{height:3000px}</style>',
    '<div id="cover">Subscribe!</div><div class="tall"></div>',
  );
  const { page, tabId } = await open(context, sw, url);
  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'zapper');
  await waitForTool(sw, tabId, 'zapper');
  await page.bringToFront();
  await page.mouse.move(200, 300);
  await page.mouse.click(200, 300);
  await expect.poll(() => page.evaluate(() => !!document.getElementById('cover'))).toBe(false);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).toBe('auto');
  await page.mouse.move(100, 80);
  await page.mouse.click(100, 80);
  await expect.poll(async () => (await inspect(sw, tabId)).state?.zapped).toBe(2);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await inspect(sw, tabId)).state?.zapped).toBe(1);
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await inspect(sw, tabId)).tool).toBeUndefined();
  expect(await userFiltersText(sw)).toBe('');
  await page.reload();
  expect(await page.evaluate(() => !!document.getElementById('cover'))).toBe(true);
  await page.evaluate(() => document.getElementById('cover')!.remove());

  // "Just this once" from the picker removes the selected element only.
  await page.click('#promo-7', { button: 'right' });
  await startTool(ext, tabId, 'picker', { frameId: 0 });
  await waitForTool(sw, tabId, 'picker');
  await clickControl(page, sw, tabId, 'once');
  await expect.poll(() => display(page, 'promo-7')).toBe('removed');
  expect(await page.evaluate(() => document.querySelectorAll('.card').length)).toBe(3);
  expect(await userFiltersText(sw)).toBe('');
});

test('hz:tool.save is refused unless the line is a plain rule for this site, sent by this tool session from the top frame', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const frame = server.html('site-a.test', '/b7-frame', '<!DOCTYPE html><p>frame</p>');
  const url = feedPage(server, 'site-a.test', '/b7', '', `<iframe src="${frame}"></iframe>`);
  const { page, tabId } = await open(context, sw, url);
  const save = (nonce: string, lines: string[], frameId = 0) =>
    isolated(sw, tabId, (a: { nonce: string; lines: string[] }) => chrome.runtime.sendMessage({ type: 'hz:tool.save', ...a }), { nonce, lines }, frameId) as Promise<{ ok: boolean; reason?: string }>;

  expect((await save('x', ['site-a.test##.card'])).ok).toBe(false); // no session

  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'picker');
  await waitForTool(sw, tabId, 'picker');
  const nonce = (await toolSession(sw, tabId))!.nonce;
  expect(await save('wrong', ['site-a.test##.card'])).toMatchObject({ ok: false, reason: 'no-session' });
  const frameId = await sw.evaluate(async (t) => (await chrome.webNavigation?.getAllFrames({ tabId: t }))?.find((f) => f.frameId !== 0)?.frameId, tabId).catch(() => undefined);
  if (frameId !== undefined) expect((await save(nonce, ['site-a.test##.card'], frameId)).ok).toBe(false);
  for (const [line, reason] of [
    ['site-b.test##.card', 'not-for-this-site'],
    ['##.card', 'not-for-this-site'],
    ['site-a.test##.card:style(color: red)', 'not-a-hiding-rule'],
    ['site-a.test#@#.card', 'not-a-hiding-rule'],
    ['site-a.test##+js(set-constant, x, 1)', 'not-valid:needs-user-scripts'],
    ['@@||cdn.test^$domain=site-a.test', 'not-a-block-rule'],
    ['||cdn.test^', 'not-for-this-site'],
    ['||cdn.test^$domain=site-a.test|site-b.test', 'not-for-this-site'],
  ] as const) {
    expect(await save(nonce, [line]), line).toMatchObject({ ok: false, reason });
  }
  expect(await userFiltersText(sw)).toBe('');

  // A click the page makes on the overlay host reaches nothing inside it.
  const attr = (await inspect(sw, tabId)).attr!;
  await page.evaluate((a) => {
    const host = document.querySelector(`[${a}]`) as HTMLElement;
    host.click();
    host.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, clientX: innerWidth - 60, clientY: innerHeight - 30 }));
  }, attr);
  await page.keyboard.press('Escape');
  expect(await userFiltersText(sw)).toBe('');

  // A valid line from the session is accepted.
  await startTool(ext, tabId, 'picker');
  await waitForTool(sw, tabId, 'picker');
  const n2 = (await toolSession(sw, tabId))!.nonce;
  expect(await save(n2, ['site-a.test##.card', '||cdn.test^$image,domain=site-a.test'])).toEqual({ ok: true });
});

test('the overlay: above the highest z-index, inside an open modal dialog, immune to page CSS; removing it twice quits', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const url = feedPage(
    server,
    'site-a.test',
    '/b8',
    '<style>#top{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,255,.1)}</style>',
    '<div id="top"></div><dialog id="dlg"><p>modal</p></dialog>',
  );
  const { page, tabId } = await open(context, sw, url);
  const ext = await extensionPage(context, extensionId);
  await page.click('#promo-7', { button: 'right', force: true });
  await startTool(ext, tabId, 'zapper');
  await waitForTool(sw, tabId, 'zapper');
  // The zapper's Done button sits over the page's own top element and takes the click.
  await clickControl(page, sw, tabId, 'done');
  await expect.poll(async () => (await inspect(sw, tabId)).tool).toBeUndefined();

  // A modal dialog makes everything outside it inert: the overlay goes inside.
  await page.evaluate(() => (document.getElementById('dlg') as HTMLDialogElement).showModal());
  await startTool(ext, tabId, 'zapper');
  await waitForTool(sw, tabId, 'zapper');
  await clickControl(page, sw, tabId, 'done');
  await expect.poll(async () => (await inspect(sw, tabId)).tool).toBeUndefined();
  await page.evaluate(() => (document.getElementById('dlg') as HTMLDialogElement).close());

  // Page CSS cannot hide or move it.
  // Everything below the root, the overlay host included (hiding the root itself blanks the whole page).
  await page.addStyleTag({ content: 'html > *, [popover] { display: none !important; visibility: hidden !important; inset: auto !important; width: 1px !important; }' });
  await startTool(ext, tabId, 'zapper');
  const attr = (await waitForTool(sw, tabId, 'zapper')).attr!;
  expect(await page.evaluate((a) => { const r = document.querySelector(`[${a}]`)!.getBoundingClientRect(); return [getComputedStyle(document.querySelector(`[${a}]`)!).display, r.width === innerWidth]; }, attr)).toEqual(['block', true]);
  await clickControl(page, sw, tabId, 'done');
  await expect.poll(async () => (await inspect(sw, tabId)).tool).toBeUndefined();

  // The page removes the overlay: it comes back once; the second time the tool quits.
  await startTool(ext, tabId, 'zapper');
  const a2 = (await waitForTool(sw, tabId, 'zapper')).attr!;
  await page.evaluate((a) => document.querySelector(`[${a}]`)!.remove(), a2);
  await expect.poll(() => page.evaluate((a) => !!document.querySelector(`[${a}]`), a2)).toBe(true);
  await page.evaluate((a) => document.querySelector(`[${a}]`)!.remove(), a2);
  await expect.poll(async () => (await inspect(sw, tabId)).tool).toBeUndefined();
  await expect.poll(() => toolSession(sw, tabId)).toBeUndefined();
});

test('on a trusted site Hide is disabled and zapping works', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const since = Date.now();
  await sw.evaluate(() => chrome.storage.local.set({ sites: { 'site-c.test': { network: false } } }));
  await waitForReconcile(sw, since);
  const { page, tabId } = await open(context, sw, feedPage(server, 'site-c.test', '/b9'));
  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'picker');
  await waitForTool(sw, tabId, 'picker');
  const box = await page.locator('#promo-7').boundingBox();
  await page.bringToFront();
  await page.mouse.move(box!.x + 20, box!.y + 20);
  await page.mouse.click(box!.x + 20, box!.y + 20);
  await expect.poll(async () => (await inspect(sw, tabId)).state?.mode).toBe('selected');
  expect((await inspect(sw, tabId)).state?.canHide).toBe(false);
  await page.keyboard.press('Escape');
  await startTool(ext, tabId, 'zapper');
  await waitForTool(sw, tabId, 'zapper');
  await page.mouse.move(box!.x + 20, box!.y + 20);
  await page.mouse.click(box!.x + 20, box!.y + 20);
  await expect.poll(() => display(page, 'promo-7')).toBe('removed');
});

test('the right-click item exists after install, a worker restart and a browser restart, and follows the setting', async ({ server }) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-m4b-menu-'));
  const ext = await copyExtension(DIST_TEST);
  const menuExists = (sw: Worker) => sw.evaluate(() => new Promise<boolean>((r) => chrome.contextMenus.update('hz-pick', {}, () => r(!chrome.runtime.lastError))));
  try {
    let context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    let sw = await getServiceWorker(context);
    await waitForReconcile(sw);
    expect(await menuExists(sw)).toBe(true);
    expect((await sw.evaluate(() => chrome.commands.getAll())).filter((c) => c.name?.startsWith('tool-')).map((c) => [c.name, c.shortcut]).sort()).toEqual([
      ['tool-picker', ''],
      ['tool-reveal', ''],
      ['tool-zapper', ''],
    ]);

    const extensionId = new URL(sw.url()).host;
    const monitor = await WorkerMonitor.attach(context, extensionId);
    await monitor.stop();
    const dash = await context.newPage();
    await dash.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html#filters`);
    await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'reconcile' }));
    expect(await menuExists(sw)).toBe(true);

    await dash.getByTestId('setting-context-menu').uncheck();
    await expect.poll(() => menuExists(sw)).toBe(false);
    await dash.getByTestId('setting-context-menu').check();
    await expect.poll(() => menuExists(sw)).toBe(true);
    await monitor.detach();
    await context.close();

    const since = Date.now();
    context = await launchWithExtension(ext, server, { userDataDir: profile, noCopy: true });
    sw = await getServiceWorker(context);
    await waitForReconcile(sw, since);
    expect(await menuExists(sw)).toBe(true);
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    await rm(ext, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

test('pages without tools: startTool refuses, and the popup disables its buttons with the reason', async ({ context, sw, extensionId }) => {
  await waitForReconcile(sw);
  const ext = await extensionPage(context, extensionId);
  // Chrome hides the address of tabs the extension has no host access to; create the tab to know its id.
  const tabId = await ext.evaluate(async () => (await chrome.tabs.create({ url: 'about:blank', active: false })).id!);
  expect(await startTool(ext, tabId, 'picker')).toEqual({ ok: false, reason: 'unsupported-page' });
  const extTab = await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(chrome.runtime.getURL('ui/dashboard/')))!.id!);
  expect(await startTool(ext, extTab, 'zapper')).toEqual({ ok: false, reason: 'unsupported-page' });
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html?tabId=${tabId}`);
  await expect(popup.getByTestId('tool-picker')).toBeDisabled();
  await expect(popup.getByTestId('tool-zapper')).toBeDisabled();
  await expect(popup.getByTestId('tools-unavailable')).toBeVisible();
});

test('the popup starts the picker; quitting leaves nothing behind, and closing the tab removes its session', async ({ context, sw, server, extensionId }) => {
  await waitForReconcile(sw);
  const url = feedPage(server, 'site-a.test', '/b10');
  const { page, tabId } = await open(context, sw, url);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html?tabId=${tabId}`);
  await popup.getByTestId('tool-picker').click();
  await waitForTool(sw, tabId, 'picker');
  expect(await toolSession(sw, tabId)).toBeTruthy();
  await page.bringToFront();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await inspect(sw, tabId)).tool).toBeUndefined();
  await expect.poll(() => toolSession(sw, tabId)).toBeUndefined();
  expect(await page.evaluate(() => [document.documentElement.querySelectorAll('[popover]').length, document.adoptedStyleSheets.filter((s) => [...s.cssRules].some((r) => r.cssText.includes('promo'))).length])).toEqual([0, 0]);

  const ext = await extensionPage(context, extensionId);
  await startTool(ext, tabId, 'zapper');
  await waitForTool(sw, tabId, 'zapper');
  expect(await toolSession(sw, tabId)).toBeTruthy();
  await page.close();
  await expect.poll(() => toolSession(sw, tabId)).toBeUndefined();
});
