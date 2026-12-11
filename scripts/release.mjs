#!/usr/bin/env node
// Builds the release archive: release/hormuzblocker-<version>.zip, the
// production build with the distributable rulesets, ready to load in Chrome,
// Edge and Brave (unpacked from the zip) or to upload to a store.
//
//   npm run release                 distributable: without lists that may not be passed on (Peter Lowe's)
//   npm run release -- --personal   with every list, for your own use only (…-personal.zip)
//
// The rulesets and the build go to release/.work/, so the personal build in
// rulesets/ and dist/ is left alone. Needs lists/cache/ (npm run fetch-lists).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { zip } from './zip.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORK = path.join(ROOT, 'release', '.work');
const { values } = parseArgs({ options: { personal: { type: 'boolean', default: false } } });

const run = (args) => execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });

await rm(WORK, { recursive: true, force: true });
await mkdir(WORK, { recursive: true });
const rulesets = values.personal ? path.join(ROOT, 'rulesets') : path.join(WORK, 'rulesets');
run(['scripts/build-wasm.mjs']);
if (!values.personal) run(['scripts/build-rulesets.mjs', '--distributable', '--out', rulesets]);
const dist = path.join(WORK, 'dist');
run(['extension/build.mjs', '--outdir', dist, '--rulesets', rulesets]);

const index = JSON.parse(await readFile(path.join(dist, 'rulesets', 'index.json'), 'utf8'));
if (!values.personal && index.distributable !== true) throw new Error('release: the rulesets are not the distributable set');
const manifest = JSON.parse(await readFile(path.join(dist, 'manifest.json'), 'utf8'));

const files = [];
for (const entry of await readdir(dist, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const full = path.join(entry.parentPath, entry.name);
  const rel = path.relative(dist, full).split(path.sep).join('/');
  if (rel.startsWith('_metadata/')) continue;
  files.push([rel, await readFile(full)]);
}
const archive = zip(files);
const name = `hormuzblocker-${manifest.version}${values.personal ? '-personal' : ''}.zip`;
const out = path.join(ROOT, 'release', name);
await writeFile(out, archive);
const sha = createHash('sha256').update(archive).digest('hex');
await writeFile(`${out}.sha256`, `${sha}  ${name}\n`);
console.log(`release: ${path.relative(ROOT, out)} (${files.length} files, ${(archive.length / 1024 / 1024).toFixed(1)} MiB, ${index.rulesets.length} rulesets${values.personal ? ', personal' : ', distributable'})`);
console.log(`release: sha256 ${sha}`);
