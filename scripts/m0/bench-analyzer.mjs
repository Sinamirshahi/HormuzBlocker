#!/usr/bin/env node
// M0 check 7: the adblock-rust Analyzer, compiled to WASM, measured in Node.
//
//   npm run build:wasm && npm run fetch-lists
//   node scripts/m0/bench-analyzer.mjs [list ids...]   (default: easylist)
//
// Prints module size, engine build time, snapshot size, snapshot load time and
// time per check. Results go into docs/VERIFIED.md.

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const WASM_DIR = path.join(ROOT, 'extension', 'generated', 'wasm');
const ids = process.argv.slice(2).length ? process.argv.slice(2) : ['easylist'];

const glue = await import(new URL(`file:///${path.join(WASM_DIR, 'hormuz_wasm.js').replace(/\\/g, '/')}`).href);
const wasmPath = path.join(WASM_DIR, 'hormuz_wasm_bg.wasm');
const wasmBytes = await readFile(wasmPath);

let t = performance.now();
glue.initSync({ module: wasmBytes });
const initMs = performance.now() - t;

const text = (await Promise.all(ids.map((id) => readFile(path.join(ROOT, 'lists', 'cache', `${id}.txt`), 'utf8')))).join('\n');
const lines = text.split('\n').filter((l) => l && !l.startsWith('!')).length;

t = performance.now();
const analyzer = glue.Analyzer.fromFilters(text);
const buildMs = performance.now() - t;

const requests = [
  ['https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js', 'https://news.example/', 'script'],
  ['https://www.google-analytics.com/analytics.js', 'https://news.example/', 'script'],
  ['https://securepubads.g.doubleclick.net/tag/js/gpt.js', 'https://news.example/', 'script'],
  ['https://news.example/static/app.js', 'https://news.example/', 'script'],
  ['https://cdn.jsdelivr.net/npm/react@19/umd/react.production.min.js', 'https://news.example/', 'script'],
  ['https://news.example/img/ads/banner-728x90.png', 'https://news.example/', 'image'],
  ['https://fonts.gstatic.com/s/roboto/v30/x.woff2', 'https://news.example/', 'font'],
];

const verdicts = requests.map(([u, s, ty]) => ({ url: u, ...analyzer.check(u, s, ty) }));

const N = 20000;
t = performance.now();
for (let i = 0; i < N; i++) {
  const [u, s, ty] = requests[i % requests.length];
  analyzer.check(u, s, ty);
}
const checkUs = ((performance.now() - t) / N) * 1000;

t = performance.now();
const snapshot = analyzer.toBytes();
const snapMs = performance.now() - t;

t = performance.now();
const restored = glue.Analyzer.fromBytes(snapshot);
const loadMs = performance.now() - t;
const restoredVerdict = restored.check(...requests[0]);

const report = {
  lists: ids,
  filterLines: lines,
  wasmBytes: (await stat(wasmPath)).size,
  initMs: +initMs.toFixed(1),
  buildEngineMs: +buildMs.toFixed(0),
  checkMicroseconds: +checkUs.toFixed(1),
  snapshotBytes: snapshot.length,
  snapshotMs: +snapMs.toFixed(0),
  snapshotLoadMs: +loadMs.toFixed(0),
  filterTextAfterSnapshot: restoredVerdict.filter ?? null,
  node: process.version,
  verdicts,
};
console.log(JSON.stringify(report, null, 2));
