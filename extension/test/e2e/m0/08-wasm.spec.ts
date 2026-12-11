// M0 check 8: the WASM module instantiates in the service worker and in an
// extension page under the CSP of DESIGN.md section 15.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test, expect, launchAdHoc, openExtensionPage } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

const WASM_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'generated', 'wasm');
type Probe = { __hzProbe: { loadWasm(): Promise<number>; analyze(f: string, u: string, s: string, t: string): unknown } };

test('WASM runs in the service worker', async ({ sw }) => {
  const loadMs = await sw.evaluate(() => (globalThis as unknown as Probe).__hzProbe.loadWasm());
  const verdict = await sw.evaluate(() =>
    (globalThis as unknown as Probe).__hzProbe.analyze('||ads.example^', 'https://ads.example/x.js', 'https://site.example/', 'script'),
  );
  observe('8a', { loadMs: Math.round(loadMs), verdict });
  expect(verdict).toEqual({ blocked: true, filter: '||ads.example^', important: false });
});

test('WASM runs in an extension page', async ({ context, extensionId }) => {
  const page = await openExtensionPage(context, extensionId);
  const verdict = await page.evaluate(async () => {
    const mod = await import(chrome.runtime.getURL('wasm/hormuz_wasm.js'));
    await mod.default({ module_or_path: chrome.runtime.getURL('wasm/hormuz_wasm_bg.wasm') });
    return mod.Analyzer.fromFilters('||ads.example^').check('https://ads.example/x.js', 'https://site.example/', 'script');
  });
  observe('8b', { verdict });
  expect(verdict).toEqual({ blocked: true, filter: '||ads.example^', important: false });
});

test('WASM without an explicit CSP (MV3 default)', async ({ server }) => {
  const { context, sw, extensionId, error } = await launchAdHoc(server, {
    'manifest.json': { manifest_version: 3, name: 'csp-default', version: '1', background: { service_worker: 'sw.js' } },
    'sw.js': '',
    'page.html': '<!DOCTYPE html><title>p</title>',
    'hormuz_wasm_bg.wasm': await readFile(path.join(WASM_DIR, 'hormuz_wasm_bg.wasm')),
  });
  expect(error).toBeUndefined();
  void sw;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/page.html`);
  const result = await page.evaluate(async () => {
    try {
      const bytes = await (await fetch('hormuz_wasm_bg.wasm')).arrayBuffer();
      await WebAssembly.compile(bytes);
      return 'compiled';
    } catch (err) {
      return String((err as Error).message);
    }
  });
  await context.close();
  observe('8c', { defaultCspResult: result });
  // The MV3 default CSP does not allow WebAssembly: 'wasm-unsafe-eval' must be declared.
  expect(result).toContain('Content Security Policy');
});
