// Live check of list updates (DESIGN.md section 21) against the real list
// servers: loads a build into Playwright's Chromium with a fresh profile,
// presses "Update now" (through the same message the dashboard sends), and
// prints what was downloaded, compiled and applied, and how long it took.
//
//   node scripts/m4/check-list-update.mjs [dist]
//
// It downloads the bundled lists' files once (about 8 MB), as the extension
// itself would on its first check.

import { chromium } from '@playwright/test';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dir = path.resolve(process.argv[2] ?? 'dist');
const ext = await mkdtemp(path.join(os.tmpdir(), 'hz-live-ext-'));
await cp(dir, ext, { recursive: true, filter: (s) => !s.includes(`${path.sep}_metadata`) });
const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-live-profile-'));
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
try {
  let sw = context.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://'));
  sw ??= await context.waitForEvent('serviceworker', { timeout: 30_000 });
  const id = new URL(sw.url()).host;
  // Wait for the first reconciler run.
  for (let i = 0; i < 200; i++) {
    if (await sw.evaluate(async () => !!(await chrome.storage.local.get('reconciler')).reconciler)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const dash = await context.newPage();
  await dash.goto(`chrome-extension://${id}/ui/dashboard/index.html#lists`);
  const t0 = Date.now();
  const r = await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'lists.update', force: true }));
  const seconds = ((Date.now() - t0) / 1000).toFixed(1);
  const facts = await sw.evaluate(async () => {
    const meta = (await chrome.storage.local.get('lists.fetch'))['lists.fetch'] ?? {};
    const status = (await chrome.storage.local.get('lists.status'))['lists.status'] ?? {};
    const rules = (await chrome.declarativeNetRequest.getDynamicRules()).filter((x) => x.id >= 1_000_000);
    const disabled = {};
    for (const rs of chrome.runtime.getManifest().declarative_net_request?.rule_resources ?? []) {
      disabled[rs.id] = (await chrome.declarativeNetRequest.getDisabledRuleIds({ rulesetId: rs.id })).length;
    }
    return {
      files: Object.keys(meta).length,
      bytes: Object.values(meta).reduce((n, m) => n + (m.bytes ?? 0), 0),
      failed: Object.entries(meta).filter(([, m]) => m.error).map(([u, m]) => `${u}: ${m.error}`),
      status,
      addedRules: rules.length,
      disabled,
      alarm: await chrome.alarms.get('hz-lists'),
    };
  });
  console.log(JSON.stringify({ seconds, summary: r?.summary, ...facts }, null, 2));
} finally {
  await context.close();
  await rm(ext, { recursive: true, force: true }).catch(() => undefined);
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
}
