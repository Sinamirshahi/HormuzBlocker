#!/usr/bin/env node
// Builds the extension (decision D6: esbuild, hand-written manifest).
//
//   node extension/build.mjs                  production build  -> dist/
//   node extension/build.mjs --profile=test   test build        -> dist-test/
//
// Static rulesets come from rulesets/ (npm run build-rulesets). The test
// profile adds probes and fixtures used by the end-to-end suite
// (extension/test/fixtures). Nothing from it ships in the production build.

import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { registryToData } from './src/shared/scriptletGen.ts';
import { strictHosts } from './src/shared/strict.ts';
import { generateCosmetic } from './content.mjs';
import { generateScriptlets, loadRegistry } from './scriptlets.mjs';

const EXT = import.meta.dirname;
const ROOT = path.resolve(EXT, '..');
const FIXTURES = path.join(EXT, 'test', 'fixtures');
const WASM = path.join(EXT, 'generated', 'wasm');
const VENDOR_UBO = path.join(EXT, 'vendor', 'ubo');
const TEST_RULESETS_OUT = path.join(EXT, 'generated', 'test-rulesets');

/** Test-build rulesets. `rules` is the size declared in index.json. */
const TEST_RULESETS = [
  { id: 'test-smoke', file: 'smoke.json', enabled: true, title: 'Test: smoke', rules: 1, regexRules: 0 },
  // Declares more rules than any browser has left, to test refusal (the file holds 1 rule).
  { id: 'test-huge', file: 'huge.json', enabled: false, title: 'Test: oversized', rules: 400_000, regexRules: 0 },
  // Regional rulesets for the first run (section 20): one for German, one for French that is too big to fit.
  { id: 'test-region-de', file: 'region-de.json', enabled: false, title: 'Test: German', rules: 1, regexRules: 0, group: 'regions', languages: ['de'] },
  { id: 'test-region-fr', file: 'region-fr.json', enabled: false, title: 'Test: French (oversized)', rules: 400_000, regexRules: 0, group: 'regions', languages: ['fr'] },
];

const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: 'prod' },
    outdir: { type: 'string' },
    // The compiled rulesets to package (default rulesets/; the release script passes its distributable ones).
    rulesets: { type: 'string' },
  },
});
const profile = values.profile;
if (profile !== 'prod' && profile !== 'test') throw new Error(`unknown profile: ${profile}`);
const isTest = profile === 'test';
const RULESETS = path.resolve(ROOT, values.rulesets ?? 'rulesets');
const outdir = path.resolve(ROOT, values.outdir ?? (isTest ? 'dist-test' : 'dist'));

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

const common = {
  bundle: true,
  target: 'chrome145',
  charset: 'utf8',
  legalComments: 'inline',
  logLevel: 'warning',
  sourcemap: isTest ? 'inline' : false,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  define: { __HZ_PROFILE__: JSON.stringify(profile) },
  absWorkingDir: EXT,
};

// ES modules: the service worker and extension pages.
await esbuild.build({
  ...common,
  format: 'esm',
  outdir,
  entryPoints: {
    sw: isTest ? 'test/fixtures/sw-test-entry.ts' : 'src/sw/index.ts',
    'ui/popup/main': 'src/ui/popup/main.tsx',
    'ui/dashboard/main': 'src/ui/dashboard/main.tsx',
    'ui/strict/main': 'src/ui/strict/main.ts',
    'ui/logger/main': 'src/ui/logger/main.tsx',
    'ui/doctor/main': 'src/ui/doctor/main.tsx',
    // The Analyzer's Web Worker (module worker; DESIGN.md section 9).
    'ui/logger/analyzer': 'src/ui/logger/analyzer.ts',
  },
});

// Classic scripts: content scripts must not be modules.
await esbuild.build({
  ...common,
  format: 'iife',
  outdir,
  entryPoints: {
    'content/cosmetic': 'src/content/cosmetic.ts',
    'content/tools': 'src/content/tools/index.ts',
    'ui/logger/boot': 'src/ui/logger/boot.ts',
    'content/gpc': 'src/content/gpc.ts',
    ...(isTest ? { 'test/content-probe': 'test/fixtures/content-probe.ts' } : {}),
  },
});

// Static files.
await copyFiltered(path.join(EXT, 'src', 'ui'), path.join(outdir, 'ui'), (f) => /\.(html|css|svg|png)$/.test(f));
await cp(path.join(EXT, 'src', '_locales'), path.join(outdir, '_locales'), { recursive: true });
// What an administrator may set through policy (storage.managed, DESIGN.md section 11).
await cp(path.join(EXT, 'managed_schema.json'), path.join(outdir, 'managed_schema.json'));
await cp(path.join(EXT, 'src', 'icons'), path.join(outdir, 'icons'), { recursive: true });
if (existsSync(path.join(EXT, 'src', 'war'))) {
  await cp(path.join(EXT, 'src', 'war'), path.join(outdir, 'war'), { recursive: true, filter: (src) => !src.endsWith('resources.json') });
}

// Rulesets.
const manifest = JSON.parse(await readFile(path.join(EXT, 'manifest.json'), 'utf8'));
const index = existsSync(path.join(RULESETS, 'index.json')) ? JSON.parse(await readFile(path.join(RULESETS, 'index.json'), 'utf8')) : { rulesets: [] };
if (index.rulesets.length === 0) console.warn('build: no rulesets (run npm run fetch-lists && npm run build-rulesets); the extension will block nothing');
const ruleResources = [];
for (const rs of index.rulesets) {
  await cp(path.join(RULESETS, 'dnr', `${rs.id}.json`), path.join(outdir, 'rulesets', 'dnr', `${rs.id}.json`));
  const map = path.join(RULESETS, 'map', `${rs.id}.txt.gz`);
  if (existsSync(map)) await cp(map, path.join(outdir, 'rulesets', 'map', `${rs.id}.txt.gz`));
  ruleResources.push({ id: rs.id, enabled: !!rs.defaultEnabled, path: `rulesets/dnr/${rs.id}.json` });
}

// Content data per ruleset (cosmetic and scriptlet filters).
const contentSources = [];
for (const rs of index.rulesets) {
  const file = path.join(RULESETS, 'content', `${rs.id}.json`);
  if (existsSync(file)) contentSources.push({ id: rs.id, content: JSON.parse(await readFile(file, 'utf8')) });
}

if (isTest) {
  manifest.name = 'HormuzBlocker (test build)';
  // management: getPermissionWarningsByManifest, used by the permission checks.
  manifest.permissions.push('management');
  for (const t of TEST_RULESETS) {
    await cp(path.join(FIXTURES, 'rulesets', t.file), path.join(outdir, 'rulesets', 'test', t.file));
    ruleResources.push({ id: t.id, enabled: t.enabled, path: `rulesets/test/${t.file}` });
    index.rulesets.push({ id: t.id, title: t.title, defaultEnabled: t.enabled, rules: t.rules, regexRules: t.regexRules, lists: [], ...(t.group ? { group: t.group } : {}), ...(t.languages ? { languages: t.languages } : {}) });
  }
  // The cookie-notice fixture, compiled like a bundled list (the welcome panel's question, section 20).
  const cookies = compileFixture('test-cookies');
  await cp(path.join(TEST_RULESETS_OUT, 'dnr', 'test-cookies.json'), path.join(outdir, 'rulesets', 'test', 'test-cookies.json'));
  ruleResources.push({ id: 'test-cookies', enabled: false, path: 'rulesets/test/test-cookies.json' });
  index.rulesets.push({ id: 'test-cookies', title: 'Test: cookie notices', defaultEnabled: false, rules: cookies.rules, regexRules: cookies.regexRules, lists: [], group: 'annoyances', role: 'cookies' });
  contentSources.push({ id: 'test-cookies', content: JSON.parse(await readFile(path.join(TEST_RULESETS_OUT, 'content', 'test-cookies.json'), 'utf8')) });
  // The cosmetic and scriptlet fixture list, compiled like a bundled list.
  const fixture = compileFixture('test-content');
  await cp(path.join(TEST_RULESETS_OUT, 'dnr', 'test-content.json'), path.join(outdir, 'rulesets', 'test', 'test-content.json'));
  ruleResources.push({ id: 'test-content', enabled: true, path: 'rulesets/test/test-content.json' });
  // Its source map, as build-rulesets writes it for the real lists (the logger, section 9).
  await mkdir(path.join(outdir, 'rulesets', 'map'), { recursive: true });
  await writeFile(path.join(outdir, 'rulesets', 'map', 'test-content.txt.gz'), gzipSync(await readFile(path.join(TEST_RULESETS_OUT, 'map', 'test-content.txt'))));
  index.rulesets.push({ id: 'test-content', title: 'Test: content', defaultEnabled: true, rules: fixture.rules, regexRules: fixture.regexRules, lists: [] });
  contentSources.push({ id: 'test-content', content: JSON.parse(await readFile(path.join(TEST_RULESETS_OUT, 'content', 'test-content.json'), 'utf8')) });
  // The fixture list as if it had been downloaded, so the list-update tests
  // (section 21) can serve newer versions of it from the test server.
  const fixtureText = await readFile(path.join(FIXTURES, 'lists', 'test-content.txt'));
  const fixtureUrl = 'https://lists.example/test-content.txt';
  Object.assign(index.rulesets.at(-1), {
    networkFilters: fixture.networkFilters,
    options: { maxRules: null, maxRegex: null, trusted: true, merge: true },
    lists: [
      {
        id: 'test-content',
        title: 'Test: content',
        urls: [fixtureUrl],
        files: [{ url: fixtureUrl, sha256: createHash('sha256').update(fixtureText).digest('hex'), bytes: fixtureText.length, fetchedAt: new Date().toISOString() }],
      },
    ],
  });
  await cp(path.join(FIXTURES, 'war'), path.join(outdir, 'war'), { recursive: true });
}

// The filter compiler (hormuz-wasm), loaded only for compile jobs and by the
// My filters editor (DESIGN.md sections 12 and 19.2), with the redirect
// resources it needs for redirect= filters. build.json names the compiler, so
// units compiled by an older build are compiled again.
if (!existsSync(path.join(WASM, 'hormuz_wasm_bg.wasm'))) throw new Error('build: extension/generated/wasm is missing; run npm run build:wasm');
await cp(WASM, path.join(outdir, 'wasm'), { recursive: true });
await mkdir(path.join(outdir, 'rulesets'), { recursive: true });
await cp(path.join(EXT, 'src', 'war', 'resources.json'), path.join(outdir, 'rulesets', 'resources.json'));
const compilerHash = createHash('sha256').update(await readFile(path.join(WASM, 'hormuz_wasm_bg.wasm'))).digest('hex').slice(0, 16);
await writeFile(path.join(outdir, 'build.json'), JSON.stringify({ compiler: compilerHash, rulesets: index.generatedAt ?? null }) + '\n');

// Scriptlets and cosmetic filters -> content scripts (registered by the reconciler).
const registry = await loadRegistry(VENDOR_UBO, path.join(EXT, 'src', 'war'));
const scriptlets = generateScriptlets(registry, contentSources);
const cosmetic = generateCosmetic(contentSources);
// Strict blocking (section 8): per ruleset, the hosts its plain host-blocking
// rules cover (block, no condition but requestDomains), for the warning-page
// rule the reconciler builds.
await mkdir(path.join(outdir, 'rulesets', 'strict'), { recursive: true });
for (const r of ruleResources) {
  const rules = JSON.parse(await readFile(path.join(outdir, r.path), 'utf8'));
  await writeFile(path.join(outdir, 'rulesets', 'strict', `${r.id}.json`), JSON.stringify(strictHosts(rules)));
}

// For list updates (section 21): the scriptlet registry as data, so the worker
// can build user scripts from an updated list, and every ruleset's cosmetic
// and scriptlet filters with their sources, the baseline an update is
// compared with (and the source map reveal reads, 19.9).
await mkdir(path.join(outdir, 'scriptlets'), { recursive: true });
await writeFile(path.join(outdir, 'scriptlets', 'registry.json'), JSON.stringify(registryToData(registry, registry.aliases)));
await mkdir(path.join(outdir, 'content', 'source'), { recursive: true });
let sourceBytes = 0;
for (const { id, content } of contentSources) {
  const gz = gzipSync(JSON.stringify(content), { level: 9 });
  sourceBytes += gz.length;
  await writeFile(path.join(outdir, 'content', 'source', `${id}.json.gz`), gz);
}
console.log(`build: cosmetic source map ${(sourceBytes / 1024).toFixed(0)} KiB (content/source/, read by reveal and list updates)`);
for (const [file, code] of [...scriptlets.files, ...cosmetic.files]) {
  await mkdir(path.dirname(path.join(outdir, file)), { recursive: true });
  await writeFile(path.join(outdir, file), code);
}
await writeFile(
  path.join(outdir, 'content', 'index.json'),
  JSON.stringify({ scriptlets: { worlds: scriptlets.index.worlds, rulesets: scriptlets.index.rulesets }, cosmetic: { runtime: 'content/cosmetic.js', rulesets: cosmetic.index.rulesets } }) + '\n',
);
for (const rs of index.rulesets) {
  const c = cosmetic.index.rulesets[rs.id];
  if (c) Object.assign(rs, { cosmeticFilters: c.specific, genericCosmeticFilters: c.generic });
  rs.scriptletFilters = contentSources.find((s) => s.id === rs.id)?.content.scriptlets.filter((x) => !x.exception).length ?? 0;
}
if (scriptlets.dropped.length) {
  const reasons = {};
  for (const d of scriptlets.dropped) reasons[d.reason] = (reasons[d.reason] ?? 0) + 1;
  console.warn(`build: ${scriptlets.dropped.length} scriptlet filters not packaged:`, reasons);
}

/** Compiles extension/test/fixtures/lists/<id>.txt with hormuz-cli into the test ruleset <id>. */
function compileFixture(id) {
  execFileSync('cargo', ['build', '--release', '-q', '-p', 'hormuz-cli'], { cwd: ROOT, stdio: 'inherit' });
  const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: ROOT, encoding: 'utf8' }));
  const cli = path.join(meta.target_directory, 'release', process.platform === 'win32' ? 'hormuz-cli.exe' : 'hormuz-cli');
  const spec = {
    outDir: TEST_RULESETS_OUT,
    resources: path.join(EXT, 'src', 'war', 'resources.json'),
    rulesets: [{ id, lists: [{ id, path: path.join(FIXTURES, 'lists', `${id}.txt`) }], trusted: true }],
  };
  mkdirSync(TEST_RULESETS_OUT, { recursive: true });
  const specPath = path.join(TEST_RULESETS_OUT, `spec-${id}.json`);
  writeFileSync(specPath, JSON.stringify(spec));
  execFileSync(cli, ['build', specPath], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
  const summary = JSON.parse(readFileSync(path.join(TEST_RULESETS_OUT, 'summary.json'), 'utf8'));
  return { rules: summary[0].rules, regexRules: summary[0].regexRules, networkFilters: summary[0].networkFilters };
}

await mkdir(path.join(outdir, 'rulesets'), { recursive: true });
await writeFile(path.join(outdir, 'rulesets', 'index.json'), JSON.stringify(index, null, 2) + '\n');
if (ruleResources.length) manifest.declarative_net_request.rule_resources = ruleResources;
else delete manifest.declarative_net_request;

await writeFile(path.join(outdir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`build: ${profile} -> ${path.relative(ROOT, outdir)} (${ruleResources.length} rulesets)`);

async function copyFiltered(from, to, keep) {
  for (const entry of await readdir(from, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !keep(entry.name)) continue;
    const src = path.join(entry.parentPath, entry.name);
    const dst = path.join(to, path.relative(from, src));
    await mkdir(path.dirname(dst), { recursive: true });
    await cp(src, dst);
  }
}
