#!/usr/bin/env node
// Loads the release archive in every installed Chromium-based browser and
// checks that it works there: the worker starts, the core list is enabled,
// and an ad request is blocked (M8; results in docs/VERIFIED.md).
//
//   node scripts/m8/check-release.mjs [release/hormuzblocker-<version>.zip]
//   HZ_BROWSER=/path/to/chrome node scripts/m8/check-release.mjs   (also check that build, e.g. Chrome for Testing 145)
//
// Each browser gets its own unzipped copy (browsers write into an unpacked
// extension's folder) and a fresh profile. Branded Google Chrome ignores
// --load-extension (VERIFIED.md, check 12): there the archive is loaded by
// hand ("Load unpacked" on chrome://extensions).

import { chromium } from '@playwright/test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { unzip } from '../zip.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const archive = process.argv[2] ?? path.join(ROOT, 'release', (await readdir(path.join(ROOT, 'release'))).filter((f) => /^hormuzblocker-.*\.zip$/.test(f)).sort().at(-1) ?? '');
if (!existsSync(archive)) throw new Error('check-release: no archive; run npm run release');
const files = unzip(await readFile(archive));

const BROWSERS = [
  { name: 'Playwright Chromium', channel: 'chromium' },
  { name: 'Google Chrome', executablePath: process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/google-chrome-stable' },
  { name: 'Microsoft Edge', executablePath: process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : '/usr/bin/microsoft-edge-stable' },
  { name: 'Brave', executablePath: process.platform === 'win32' ? 'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe' : '/usr/bin/brave-browser' },
  ...(process.env.HZ_BROWSER ? [{ name: `HZ_BROWSER (${process.env.HZ_BROWSER})`, executablePath: process.env.HZ_BROWSER }] : []),
];

// One server for the page and for an ad host the core list blocks.
const hits = [];
const server = http.createServer((req, res) => {
  hits.push(`${req.headers.host?.replace(/:\d+$/, '')}${req.url}`);
  if (req.url === '/page') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!DOCTYPE html><img src="http://pagead2.googlesyndication.com:${port}/pagead/show_ads.js"><img src="http://cdn.test:${port}/ok.gif">`);
  } else {
    res.writeHead(200, { 'content-type': 'image/gif' });
    res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const results = [];
for (const b of BROWSERS) {
  if (b.executablePath && !existsSync(b.executablePath)) {
    results.push({ browser: b.name, result: 'not installed' });
    continue;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hz-release-'));
  const ext = path.join(dir, 'ext');
  for (const [name, data] of files) {
    await mkdir(path.dirname(path.join(ext, name)), { recursive: true });
    await writeFile(path.join(ext, name), data);
  }
  const profile = path.join(dir, 'profile');
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      ...(b.channel ? { channel: b.channel } : { executablePath: b.executablePath }),
      headless: true,
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--host-resolver-rules=MAP *.test 127.0.0.1, MAP pagead2.googlesyndication.com 127.0.0.1`],
    });
    const version = context.browser()?.version() ?? (await (await context.newPage()).evaluate(() => navigator.userAgent));
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 15_000 }).catch(() => undefined));
    if (!sw) {
      results.push({ browser: b.name, version, result: 'extension not loaded (no service worker)' });
      continue;
    }
    // Wait for the install-time reconciler run.
    let status;
    for (let i = 0; i < 200 && !status; i++) {
      status = await sw.evaluate(async () => (await chrome.storage.local.get('reconciler'))['reconciler']);
      if (!status) await new Promise((r) => setTimeout(r, 100));
    }
    const enabled = await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets());
    const page = await context.newPage();
    hits.length = 0;
    await page.goto(`http://site.test:${port}/page`);
    await page.waitForTimeout(800);
    const adBlocked = !hits.some((h) => h.startsWith('pagead2.googlesyndication.com'));
    const okLoaded = hits.some((h) => h.startsWith('cdn.test'));
    const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
    results.push({
      browser: b.name,
      version,
      result: adBlocked && okLoaded && enabled.includes('core') && status?.ok ? 'ok' : 'FAILED',
      extension: `${manifest.name} ${manifest.version}`,
      enabled: enabled.length,
      reconciler: status?.ok ? 'ok' : (status?.error ?? 'no run'),
      adBlocked,
      okLoaded,
    });
  } catch (err) {
    results.push({ browser: b.name, result: `error: ${String(err?.message ?? err).split('\n')[0]}` });
  } finally {
    await context?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
}
server.close();
console.log(`check-release: ${path.relative(ROOT, archive)} (${files.length} files)`);
for (const r of results) console.log(JSON.stringify(r));
