// M4u, first step (DESIGN.md 21.3 [VERIFY]): can the service worker compile the
// full core lists with hormuz-wasm? Measures time, output and WASM memory.
// Skips itself when lists/cache is empty (as the Rust differential test does).

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, waitForReconcile } from '../support/fixtures.ts';

const CACHE = path.resolve(import.meta.dirname, '..', '..', '..', '..', 'lists', 'cache');

test('the service worker compiles the full core lists in WASM', async ({ sw }) => {
  test.skip(!existsSync(path.join(CACHE, 'easylist.txt')), 'lists/cache is empty: run npm run fetch-lists');
  await waitForReconcile(sw);
  const lists = await Promise.all(['ublock-filters', 'easylist', 'easyprivacy'].map(async (id) => ({ id, text: await readFile(path.join(CACHE, `${id}.txt`), 'utf8') })));
  const options = JSON.stringify({ idBase: 1_000_000, merge: true, trusted: true, maxRules: 28_000, maxRegex: 800 });
  const r = await sw.evaluate(
    ({ lists, options }) => (globalThis as unknown as { __hzProbe: { compileTimed(l: unknown, o: string): Promise<unknown> } }).__hzProbe.compileTimed(lists, options),
    { lists, options },
  );
  console.log('OBSERVATION wasm-compile-core', JSON.stringify(r));
  expect((r as { rules: number }).rules).toBeGreaterThan(15_000);
  expect((r as { ms: number }).ms).toBeLessThan(30_000);
});
