// M0 checks 9 and 12 (permission part): install warnings per permission, and
// whether userScripts and sidePanel can be optional (DESIGN.md section 15).
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test, expect, launchAdHoc, runWithUserGesture } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

const MANIFEST = path.resolve(import.meta.dirname, '..', '..', '..', 'manifest.json');

test('install warnings of the manifest and of each permission', async ({ sw }) => {
  const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
  const variants: Record<string, object> = { 'full manifest': manifest };
  const minimal = { manifest_version: 3, name: 'x', version: '1' };
  for (const p of ['declarativeNetRequest', 'declarativeNetRequestFeedback', 'scripting', 'activeTab', 'userScripts', 'sidePanel', 'webRequest', 'storage', 'unlimitedStorage', 'alarms']) {
    variants[`only ${p}`] = { ...minimal, permissions: [p] };
  }
  variants['host <all_urls> only'] = { ...minimal, host_permissions: ['<all_urls>'] };
  const warnings = await sw.evaluate(async (vs) => {
    const out: Record<string, string[]> = {};
    for (const [name, m] of Object.entries(vs)) out[name] = await chrome.management.getPermissionWarningsByManifest(JSON.stringify(m));
    return out;
  }, variants);
  observe('12a', warnings);
  // The host permission's warning covers everything else in the manifest.
  expect(warnings['full manifest']).toHaveLength(1);
  expect(warnings['host <all_urls> only']).toEqual(warnings['full manifest']);
  for (const p of ['scripting', 'activeTab', 'userScripts', 'sidePanel', 'webRequest', 'storage', 'unlimitedStorage', 'alarms']) {
    expect(warnings[`only ${p}`], p).toEqual([]);
  }
});

test('userScripts and sidePanel as optional permissions', async ({ server }) => {
  const { context, sw, extensionId, error } = await launchAdHoc(server, {
    'manifest.json': {
      manifest_version: 3,
      name: 'optional-probe',
      version: '1',
      background: { service_worker: 'sw.js' },
      optional_permissions: ['userScripts', 'sidePanel', 'webRequest'],
    },
    'sw.js': '',
    'page.html': '<!DOCTYPE html><title>p</title><body></body>',
  });
  expect(error).toBeUndefined();
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/page.html`);
  const results: Record<string, unknown> = {};
  for (const perm of ['userScripts', 'sidePanel']) {
    await page.evaluate((p) => {
      (window as unknown as Record<string, unknown>)['__hzOnGesture'] = () => chrome.permissions.request({ permissions: [p as chrome.runtime.ManifestPermission] });
    }, perm);
    page.once('dialog', (d) => void d.accept());
    const grant = await runWithUserGesture(page);
    await page.evaluate(() => document.getElementById('hz-gesture')?.remove());
    const apiInWorker = await sw!.evaluate((p) => typeof (chrome as unknown as Record<string, unknown>)[p], perm);
    results[perm] = { grant, apiInWorker };
  }
  await context.close();
  observe('12b', results);
  // Both can be optional and are granted without a prompt. userScripts stays
  // unavailable until the user also switches on "Allow User Scripts".
  expect(results).toEqual({
    userScripts: { grant: { ok: true, value: true }, apiInWorker: 'undefined' },
    sidePanel: { grant: { ok: true, value: true }, apiInWorker: 'object' },
  });
});
