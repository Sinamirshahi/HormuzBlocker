// Platform probe for the user-filter and page-tool design (DESIGN.md section 19).
//
// Loads a throwaway extension (written to a temp folder, not HormuzBlocker
// itself) into Playwright's Chromium and prints what the browser does. The
// results are recorded in docs/VERIFIED.md, "Page tools". M4 and M4b turn the
// facts they rely on into end-to-end tests; this script is the first evidence
// and a quick way to re-check after a browser update.
//
//   node scripts/m4/platform-probe.mjs

import { chromium } from '@playwright/test';
import http from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MANIFEST = {
  manifest_version: 3,
  name: 'hz-platform-probe',
  version: '0.0.1',
  permissions: ['storage', 'scripting', 'contextMenus', 'activeTab'],
  host_permissions: ['<all_urls>'],
  background: { service_worker: 'sw.js' },
  content_scripts: [{ matches: ['http://*/*'], js: ['cs.js'], run_at: 'document_start', all_frames: true }],
  commands: { 'tool-picker': { description: 'Pick' } },
};

const SW = `chrome.runtime.onMessage.addListener((m, s, r) => { r({ mark: typeof self.__mark }); });`;

// Registered content script: isolated world, document_start.
const CS = `
self.hzShared = 'registered';
window.addEventListener('contextmenu', (ev) => {
  const p = ev.composedPath();
  self.hzCtx = { ref: new WeakRef(p[0]), target: ev.target.id, path0: p[0].id, trusted: ev.isTrusted };
}, true);
(async () => {
  const out = {};
  let t = performance.now();
  try { await chrome.storage.local.get(['a', 'b', 'c']); out.localRead = 'ok'; } catch (e) { out.localRead = 'refused'; }
  try { await chrome.storage.local.set({ fromCs: 1 }); out.localWrite = 'ok'; } catch (e) { out.localWrite = 'refused'; }
  t = performance.now();
  try { out.session = JSON.stringify(await chrome.storage.session.get(['cs:ready', 'cs:a', 'cs:b'])); } catch (e) { out.session = 'refused'; }
  out.sessionMs = Math.round((performance.now() - t) * 10) / 10;
  self.hzStorage = out;
})();
`;

const PAGE = `<!doctype html><html><head><title>probe</title>
<script>
  // Swallows contextmenu in the capture phase, as a hostile page would.
  window.addEventListener('contextmenu', (e) => { e.stopImmediatePropagation(); e.preventDefault(); }, true);
</script>
<style>body{margin:0} #cover{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,255,.1)}</style></head>
<body><div id="cover"></div>
<div id="t" style="width:200px;height:100px;margin-top:300px">target</div>
<div id="openhost" style="width:200px;height:60px"></div>
<div id="closedhost" style="width:200px;height:60px"></div>
<dialog id="dlg"><p>modal</p></dialog>
<script>
  document.getElementById('cover').style.pointerEvents = 'none';
  document.getElementById('openhost').attachShadow({ mode: 'open' }).innerHTML = '<p id="inner-open" style="margin:0;height:60px">x</p>';
  document.getElementById('closedhost').attachShadow({ mode: 'closed' }).innerHTML = '<p id="inner-closed" style="margin:0;height:60px">x</p>';
</script></body></html>`;

const CSP = "default-src 'none'; style-src 'none'; script-src 'none'; require-trusted-types-for 'script'";

const server = http.createServer((req, res) => {
  const headers = { 'content-type': 'text/html' };
  if (req.url === '/csp') headers['content-security-policy'] = CSP;
  res.writeHead(200, headers);
  res.end(req.url === '/csp' ? '<!doctype html><title>csp</title><p id="t">x</p>' : PAGE);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://site-a.test:${server.address().port}`;

const ext = await mkdtemp(path.join(os.tmpdir(), 'hz-probe-ext-'));
const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-probe-profile-'));
await mkdir(ext, { recursive: true });
await writeFile(path.join(ext, 'manifest.json'), JSON.stringify(MANIFEST));
await writeFile(path.join(ext, 'sw.js'), SW);
await writeFile(path.join(ext, 'cs.js'), CS);
await writeFile(path.join(ext, 'page.html'), '<!doctype html><title>extension page</title>');

const launch = () =>
  chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${ext}`,
      `--load-extension=${ext}`,
      '--host-resolver-rules=MAP *.test 127.0.0.1',
      `--unsafely-treat-insecure-origin-as-secure=${origin}`,
    ],
  });

async function worker(ctx) {
  for (let i = 0; i < 100; i++) {
    const w = ctx.serviceWorkers().find((x) => x.url().startsWith('chrome-extension://'));
    if (w) return w;
    await ctx.waitForEvent('serviceworker', { timeout: 300 }).catch(() => undefined);
  }
  throw new Error('the probe extension did not start');
}

const say = (what, value) => console.log(`${what}\n    ${typeof value === 'string' ? value : JSON.stringify(value)}`);

/** Runs `fn` in the isolated world of the tab's top frame, as scripting.executeScript does. */
function isolated(w, tabId) {
  return (fn, args = []) =>
    w.evaluate(
      async ({ tabId, src, args }) => {
        const func = new Function(`return (${src})`)();
        const r = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func, args });
        return r[0].result;
      },
      { tabId, src: fn.toString(), args },
    );
}
const activeTab = (w) => w.evaluate(async () => (await chrome.tabs.query({ active: true }))[0].id);

let ctx = await launch();
let w = await worker(ctx);
const extOrigin = `chrome-extension://${new URL(w.url()).host}`;
let page = await ctx.newPage();
await page.goto(`${origin}/`);
let iso = isolated(w, await activeTab(w));

console.log(`Browser: ${await w.evaluate(() => navigator.userAgent)}\n`);

say('1. executeScript (isolated world) sees a global set by the registered content script', await iso(() => self.hzShared ?? 'no'));
say('2. Storage as a content script sees it, by default', await iso(() => self.hzStorage));

await page.click('#t', { button: 'right' });
say('3. contextmenu on a plain element, on a page that swallows the event', await iso(() => ({ target: self.hzCtx.target, path0: self.hzCtx.path0, trusted: self.hzCtx.trusted, alive: self.hzCtx.ref.deref()?.id })));
await page.click('#openhost', { button: 'right' });
say('   inside an open shadow root', await iso(() => ({ target: self.hzCtx.target, path0: self.hzCtx.path0 })));
await page.click('#closedhost', { button: 'right' });
say('   inside a closed shadow root', await iso(() => ({ target: self.hzCtx.target, path0: self.hzCtx.path0 })));
say('4. chrome.dom.openOrClosedShadowRoot in a content script', await iso(() => chrome.dom.openOrClosedShadowRoot(document.getElementById('closedhost')).querySelector('p').id));

// Overlay: a host with a closed shadow root and one button in the top-left corner.
const overlay = (where) =>
  iso((where) => {
    document.querySelectorAll('[data-probe-overlay]').forEach((e) => e.remove());
    const host = document.createElement('div');
    host.setAttribute('data-probe-overlay', '');
    host.style.cssText = 'position:fixed;inset:0;margin:0;padding:0;border:0;width:100vw;height:100vh;background:transparent';
    const root = host.attachShadow({ mode: 'closed' });
    const b = document.createElement('button');
    b.style.cssText = 'position:fixed;left:0;top:0;width:60px;height:40px';
    root.append(b);
    self.hzClicks = 0;
    b.addEventListener('click', () => { self.hzClicks++; });
    (where === 'dialog' ? document.getElementById('dlg') : document.documentElement).append(host);
    host.popover = 'manual';
    host.showPopover();
    return host.matches(':popover-open');
  }, [where]);
const clicks = () => iso(() => self.hzClicks);

await page.evaluate(() => { document.getElementById('cover').style.pointerEvents = 'auto'; });
await overlay('root');
await page.mouse.click(20, 20);
say('5. Popover overlay over a page element with z-index 2147483647: clicks received', await clicks());
say('   page reads the closed shadow root', await page.evaluate(() => (document.querySelector('[data-probe-overlay]').shadowRoot === null ? 'null' : 'exposed')));
await page.evaluate(() => { const h = document.querySelector('[data-probe-overlay]'); h.click(); h.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, clientX: 20, clientY: 20 })); });
say('   clicks received after the page synthesised two on the host (still 1 = none got in)', await clicks());

await page.evaluate(() => document.getElementById('dlg').showModal());
await overlay('root');
await page.mouse.click(20, 20);
say('6. Page has a modal dialog open; overlay outside it: clicks received', await clicks());
await overlay('dialog');
await page.mouse.click(20, 20);
say('   overlay inside the dialog: clicks received', await clicks());
await page.evaluate(() => document.getElementById('dlg').close());
await iso(() => document.querySelectorAll('[data-probe-overlay]').forEach((e) => e.remove()));

// Web Locks
const ep = await ctx.newPage();
await ep.goto(`${extOrigin}/page.html`);
await ep.evaluate(() => { window.held = navigator.locks.request('hz-config', () => new Promise(() => undefined)); });
say('7. Lock "hz-config" is held by an extension page. The service worker asks for it', await w.evaluate(() => navigator.locks.request('hz-config', { ifAvailable: true }, (l) => (l ? 'granted' : 'busy (shared lock manager)'))));
say('   a content script on a secure page asks for it', await iso(() => navigator.locks.request('hz-config', { ifAvailable: true }, (l) => (l ? "granted (the page's lock manager, not the extension's)" : 'busy'))));

// Content-Security-Policy
const cspPage = await ctx.newPage();
await cspPage.goto(`${origin}/csp`);
say(`8. On a page with "${CSP}", a content script styles its own elements`, await isolated(w, await activeTab(w))(() => {
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'closed' });
  const mk = () => root.appendChild(document.createElement('div'));
  const a = mk(); a.className = 'a';
  const sheet = new CSSStyleSheet(); sheet.replaceSync('.a{width:123px}'); root.adoptedStyleSheets = [sheet];
  const b = mk(); b.className = 'b';
  const st = document.createElement('style'); st.textContent = '.b{width:77px}'; root.append(st);
  const c = mk(); c.setAttribute('style', 'width:55px');
  document.documentElement.append(host);
  let inner; try { const e = document.createElement('div'); e.innerHTML = '<b>x</b>'; inner = 'ok'; } catch (e) { inner = 'refused'; }
  return { adoptedSheet: getComputedStyle(a).width, styleElement: getComputedStyle(b).width, styleAttribute: getComputedStyle(c).width, innerHTML: inner };
}));
await cspPage.close();
await page.bringToFront();

// Context menu
const create = (p) => p.evaluate(() => new Promise((res) => chrome.contextMenus.create({ id: 'hz-pick', title: 'Block element…', contexts: ['page'] }, () => res(chrome.runtime.lastError?.message ?? 'created'))));
say('9. contextMenus.create', await create(ep));
say('   create again, same id', await create(ep));
await w.evaluate(() => { self.__mark = 1; });
const cdp = await ctx.newCDPSession(ep);
await cdp.send('ServiceWorker.enable');
await cdp.send('ServiceWorker.stopAllWorkers');
await new Promise((r) => setTimeout(r, 800));
say('   worker stopped and started again (mark "undefined" = a new instance)', await ep.evaluate(() => chrome.runtime.sendMessage({})));
say('   create again after the worker restart', await create(ep));
const update = (id) => ep.evaluate((id) => new Promise((res) => chrome.contextMenus.update(id, { title: 'x' }, () => res(chrome.runtime.lastError?.message ?? 'ok'))), id);
say('   contextMenus.update on the existing id', await update('hz-pick'));
say('   contextMenus.update on a missing id', await update('nope'));
say('   commands.getAll', await ep.evaluate(() => chrome.commands.getAll()));

// Storage access levels
w = await worker(ctx);
say('10. storage.session.QUOTA_BYTES, typeof storage.local.getKeys', await w.evaluate(() => [chrome.storage.session.QUOTA_BYTES, typeof chrome.storage.local.getKeys]));
await w.evaluate(async () => {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
  await chrome.storage.session.set({ 'cs:ready': { hash: 'h' }, 'cs:a': { s: ['.x'] } });
});
const times = [];
let seen;
for (let i = 0; i < 6; i++) {
  await page.reload();
  await page.waitForTimeout(150);
  seen = await iso(() => self.hzStorage);
  times.push(seen.sessionMs);
}
say('11. After local = TRUSTED_CONTEXTS and session = TRUSTED_AND_UNTRUSTED_CONTEXTS, a content script sees', seen);
say('    storage.session.get, ms from document_start, six loads', times);

await ctx.close();
ctx = await launch();
page = await ctx.newPage();
await page.goto(`${origin}/`);
await page.waitForTimeout(500);
w = await worker(ctx);
iso = isolated(w, await activeTab(w));
say('12. After a browser restart, before the extension has set anything again, a content script sees', await iso(() => self.hzStorage));
const ep2 = await ctx.newPage();
await ep2.goto(`${extOrigin}/page.html`);
say('    contextMenus.create with the id from before the restart ("created" = the item was gone)', await create(ep2));

await ctx.close();
server.close();
await rm(ext, { recursive: true, force: true }).catch(() => undefined);
await rm(profile, { recursive: true, force: true }).catch(() => undefined);
