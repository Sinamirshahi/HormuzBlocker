// Platform probe for list updates at runtime (DESIGN.md section 21).
//
// Loads a throwaway extension (written to a temp folder, not HormuzBlocker
// itself) with one small static ruleset into Playwright's Chromium and prints
// what the browser does. Results are recorded in docs/VERIFIED.md, "List
// updates"; the milestone turns the facts it relies on into end-to-end tests.
//
//   node scripts/m4/update-probe.mjs

import { chromium } from '@playwright/test';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const STATIC_RULES = [
  { id: 1, priority: 10, action: { type: 'block' }, condition: { requestDomains: ['a.test'] } },
  { id: 2, priority: 10, action: { type: 'block' }, condition: { requestDomains: ['b.test'] } },
  { id: 3, priority: 10, action: { type: 'block' }, condition: { requestDomains: ['list.test'] } },
];

const manifest = (version) => ({
  manifest_version: 3,
  name: 'hz-update-probe',
  version,
  permissions: ['declarativeNetRequest', 'declarativeNetRequestFeedback', 'storage', 'alarms'],
  host_permissions: ['<all_urls>'],
  background: { service_worker: 'sw.js' },
  declarative_net_request: { rule_resources: [{ id: 'rs1', enabled: true, path: 'rules.json' }] },
});

// The test server: /list.txt answers with an ETag and honours If-None-Match. No CORS headers.
let listHits = [];
const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/list.txt')) {
    listHits.push({ host: req.headers.host, inm: req.headers['if-none-match'] ?? null, cookie: req.headers.cookie ?? null });
    if (req.headers['if-none-match'] === '"v1"') {
      res.writeHead(304, { etag: '"v1"' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/plain', etag: '"v1"', 'cache-control': 'max-age=0' });
    return res.end('! Title: probe list\n||ads.example^\n');
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('ok');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const ext = await mkdtemp(path.join(os.tmpdir(), 'hz-upd-ext-'));
const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-upd-profile-'));
await writeFile(path.join(ext, 'manifest.json'), JSON.stringify(manifest('0.0.1')));
await writeFile(path.join(ext, 'rules.json'), JSON.stringify(STATIC_RULES));
await writeFile(path.join(ext, 'page.html'), '<!doctype html><title>probe page</title>');
await writeFile(path.join(ext, 'sw.js'), `
chrome.runtime.onInstalled.addListener(async (d) => {
  const log = (await chrome.storage.local.get('installed')).installed ?? [];
  await chrome.storage.local.set({ installed: [...log, d.reason] });
});
`);

const launch = () =>
  chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--host-resolver-rules=MAP *.test 127.0.0.1'],
  });
async function worker(ctx) {
  for (let i = 0; i < 150; i++) {
    const w = ctx.serviceWorkers().find((x) => x.url().startsWith('chrome-extension://'));
    if (w) return w;
    await ctx.waitForEvent('serviceworker', { timeout: 300 }).catch(() => undefined);
  }
  throw new Error('the probe extension did not start');
}
/** Playwright keeps one Worker handle across worker restarts; retry until the new instance answers. */
async function retry(fn) {
  for (let i = 0; i < 60; i++) {
    try {
      return await fn();
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error('the worker did not answer');
}
const say = (what, value) => console.log(`${what}\n    ${typeof value === 'string' ? value : JSON.stringify(value)}`);

/** Fetch from the extension's service worker; returns the status or the error. */
const swFetch = (w, url, init = {}) =>
  w.evaluate(async ({ url, init }) => {
    try {
      const r = await fetch(url, init);
      return `${r.status} ${(await r.text()).slice(0, 20).replace(/\n/g, ' ')}`;
    } catch (e) {
      return `failed: ${e.message}`;
    }
  }, { url, init });

let ctx = await launch();
let w = await worker(ctx);
const extId = new URL(w.url()).host;
const base = (h) => `http://${h}:${port}`;

console.log(`Browser: ${await w.evaluate(() => navigator.userAgent)}\n`);

// 1. Static rules and the extension's own requests.
say('1. Worker fetch of a host blocked by a static rule (list.test)', await swFetch(w, `${base('list.test')}/list.txt`));
await w.evaluate(async (extId) => {
  await chrome.declarativeNetRequest.updateDynamicRules({
    addRules: [{ id: 7, priority: 4500, action: { type: 'allow' }, condition: { initiatorDomains: [extId], requestDomains: ['list.test'], resourceTypes: ['xmlhttprequest'] } }],
  });
}, extId);
say('   with a dynamic allow { initiatorDomains: [<extension id>], requestDomains: [list.test] } at 4500', await swFetch(w, `${base('list.test')}/list.txt`));
say('   the same allow does not open list.test to a web page (page fetch)', await (async () => {
  const p = await ctx.newPage();
  await p.goto(`${base('site.test')}/`);
  const r = await p.evaluate(async (u) => fetch(u).then((x) => `${x.status}`, (e) => `failed: ${e.message}`), `${base('list.test')}/list.txt`);
  await p.close();
  return r;
})());

// 2. Conditional requests without CORS headers.
listHits = [];
say('2. Worker fetch, no CORS headers on the response, credentials omitted', await swFetch(w, `${base('list.test')}/list.txt`, { credentials: 'omit', cache: 'no-store' }));
say('   with If-None-Match "v1" and cache: no-store, status seen by the worker', await swFetch(w, `${base('list.test')}/list.txt`, { headers: { 'If-None-Match': '"v1"' }, cache: 'no-store', credentials: 'omit' }));
say('   requests the server saw (host, If-None-Match, Cookie)', listHits);

// 3. Disabling static rules.
await w.evaluate(() => chrome.declarativeNetRequest.updateStaticRules({ rulesetId: 'rs1', disableRuleIds: [1] }));
say('3. getDisabledRuleIds after disabling rule 1', await w.evaluate(() => chrome.declarativeNetRequest.getDisabledRuleIds({ rulesetId: 'rs1' })));
say('   a.test (rule 1, disabled) / b.test (rule 2)', [await swFetch(w, `${base('a.test')}/x`), await swFetch(w, `${base('b.test')}/x`)]);

// 4. Large dynamic rules.
say('4. Dynamic rules: 4 rules with 25,000 requestDomains each (100,000 in all)', await w.evaluate(async () => {
  const mk = (id, n) => ({ id, priority: 10, action: { type: 'block' }, condition: { requestDomains: Array.from({ length: 25_000 }, (_, i) => `d${n}-${i}.example`) } });
  const t = performance.now();
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [mk(100, 0), mk(101, 1), mk(102, 2), mk(103, 3)] });
    return `accepted in ${Math.round(performance.now() - t)} ms; dynamic rules now ${(await chrome.declarativeNetRequest.getDynamicRules()).length}`;
  } catch (e) {
    return `refused: ${e.message}`;
  }
}));
say('   one rule with 120,000 requestDomains', await w.evaluate(async () => {
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [{ id: 104, priority: 10, action: { type: 'block' }, condition: { requestDomains: Array.from({ length: 120_000 }, (_, i) => `e${i}.example`) } }] });
    return 'accepted';
  } catch (e) {
    return `refused: ${e.message}`;
  }
}));

// 5. Alarms.
await w.evaluate(() => chrome.alarms.create('hz-lists', { when: Date.now() + 3_600_000 }));
say('5. alarms.get right after create', await w.evaluate(async () => !!(await chrome.alarms.get('hz-lists'))));

// Browser restart.
await ctx.close();
ctx = await launch();
w = await worker(ctx);
say('6. After a browser restart: disabled static rules', await w.evaluate(() => chrome.declarativeNetRequest.getDisabledRuleIds({ rulesetId: 'rs1' })));
say('   alarm still there', await w.evaluate(async () => !!(await chrome.alarms.get('hz-lists'))));
say('   dynamic rules', await w.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id)));

// Extension reload, as after a rebuild of an unpacked build. In this harness
// (--load-extension) the extension does not come back after runtime.reload(),
// so what an update does to disabled static rules is not observable here.
say('   onInstalled reasons so far (a restart of a --load-extension browser counts as "install")', await w.evaluate(async () => (await chrome.storage.local.get('installed')).installed));
await w.evaluate(() => chrome.runtime.reload()).catch(() => undefined);
await new Promise((r) => setTimeout(r, 2000));
const ep = await ctx.newPage();
say('7. After runtime.reload(), opening an extension page', await ep.goto(`chrome-extension://${extId}/page.html`).then(() => 'loaded', (e) => `failed: ${e.message.split('\n')[0]}`));
await ctx.close();
server.close();
await rm(ext, { recursive: true, force: true }).catch(() => undefined);
await rm(profile, { recursive: true, force: true }).catch(() => undefined);
