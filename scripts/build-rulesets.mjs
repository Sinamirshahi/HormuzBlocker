#!/usr/bin/env node
// Compiles the cached filter lists into the extension's static rulesets.
//
//   npm run fetch-lists          (downloads into lists/cache/)
//   npm run build-rulesets       (this script)
//   npm run build-rulesets -- --distributable
//       leaves out lists whose licence does not allow redistribution
//
// Steps: build hormuz-cli, compile every ruleset in lists/catalog.json, check
// every regex with Chromium (scripts/validate-regex.mjs) and recompile without
// the rejected ones, apply the build guards (DESIGN.md sections 6 and 17),
// gzip the source maps and write rulesets/index.json.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { collectRegexes, validateRegexes } from './validate-regex.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE = path.join(ROOT, 'lists', 'cache');
const RESOURCES = path.join(ROOT, 'extension', 'src', 'war', 'resources.json');
const CORE_MAX_RULES = 28_000;
const DEFAULT_REGEX_MAX = 1_000;

// --check: validate the catalog and print the rulesets and lists a build would
// contain, without compiling anything. HZ_CATALOG names another catalog file (tests).
const { values } = parseArgs({ options: { distributable: { type: 'boolean', default: false }, check: { type: 'boolean', default: false }, out: { type: 'string' } } });
// --out: another folder than rulesets/ (the release script builds the distributable rulesets apart).
const OUT = values.out ? path.resolve(values.out) : path.join(ROOT, 'rulesets');
// Chromium's verdicts on regexes, kept between builds; a separate --out shares rulesets/'s.
const REJECTS = path.join(ROOT, 'rulesets', 'regex-rejects.json');

const catalog = JSON.parse(await readFile(process.env.HZ_CATALOG ?? path.join(ROOT, 'lists', 'catalog.json'), 'utf8'));
const listsById = new Map(catalog.lists.map((l) => [l.id, l]));
const fetchIndex = JSON.parse(await readFile(path.join(CACHE, 'index.json'), 'utf8').catch(() => '{}'));
const listFiles = JSON.parse(await readFile(path.join(CACHE, 'lists.json'), 'utf8').catch(() => '{}'));

// Guards for the catalog (DESIGN.md section 20): Chrome allows 100 declared
// rulesets; stay under 90 so test rulesets fit. Every list needs a licence.
if (catalog.rulesets.length > 90) fail(`the catalog declares ${catalog.rulesets.length} rulesets; at most 90 (DESIGN.md section 20)`);
for (const l of catalog.lists) if (!l.licence) fail(`list ${l.id} has no recorded licence (DESIGN.md section 16)`);

const rulesets = [];
for (const rs of catalog.rulesets) {
  const lists = rs.lists.map((id) => listsById.get(id)).filter((l) => !values.distributable || l.redistributable);
  if (lists.length === 0) continue;
  if (values.check) {
    rulesets.push({ ...rs, lists });
    continue;
  }
  for (const l of lists) {
    if (!existsSync(path.join(CACHE, `${l.id}.txt`))) fail(`lists/cache/${l.id}.txt missing; run: npm run fetch-lists`);
  }
  rulesets.push({ ...rs, lists });
}
if (values.check) {
  console.log(JSON.stringify({ rulesets: rulesets.map((r) => ({ id: r.id, lists: r.lists.map((l) => l.id) })) }));
  process.exit(0);
}

// Build the CLI.
execFileSync('cargo', ['build', '--release', '-p', 'hormuz-cli'], { cwd: ROOT, stdio: 'inherit' });
const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: ROOT, encoding: 'utf8' }));
const cli = path.join(meta.target_directory, 'release', process.platform === 'win32' ? 'hormuz-cli.exe' : 'hormuz-cli');

await rm(path.join(OUT, 'dnr'), { recursive: true, force: true });
await rm(path.join(OUT, 'map'), { recursive: true, force: true });
await rm(path.join(OUT, 'report'), { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

const spec = {
  outDir: OUT,
  resources: RESOURCES,
  rejectedRegex: REJECTS,
  rulesets: rulesets.map((rs) => ({
    id: rs.id,
    lists: rs.lists.map((l) => ({ id: l.id, path: path.join(CACHE, `${l.id}.txt`) })),
    maxRules: rs.maxRules ?? null,
    maxRegex: rs.maxRegex ?? null,
    trusted: true,
  })),
};
const specPath = path.join(OUT, 'spec.json');
await writeFile(specPath, JSON.stringify(spec, null, 2));

const compileAll = () => execFileSync(cli, ['build', specPath], { cwd: ROOT, stdio: 'inherit' });
compileAll();

// Chromium's verdict on every regex; recompile if it rejects any new ones.
const dnrFiles = rulesets.map((rs) => path.join(OUT, 'dnr', `${rs.id}.json`));
const known = JSON.parse(await readFile(REJECTS, 'utf8').catch(() => '{}'));
const rejected = await validateRegexes(await collectRegexes(dnrFiles));
if (Object.keys(rejected).length > 0) {
  console.log(`build-rulesets: Chromium rejected ${Object.keys(rejected).length} regex(es); recompiling without them`);
  await mkdir(path.dirname(REJECTS), { recursive: true });
  await writeFile(REJECTS, JSON.stringify({ ...known, ...rejected }, null, 2) + '\n');
  compileAll();
  const again = await validateRegexes(await collectRegexes(dnrFiles));
  if (Object.keys(again).length > 0) fail(`regexes still rejected after recompiling: ${Object.keys(again).join(', ')}`);
}

// Guards.
const summary = JSON.parse(await readFile(path.join(OUT, 'summary.json'), 'utf8'));
const byId = new Map(summary.map((s) => [s.id, s]));
const core = byId.get('core');
if (core && core.rules > CORE_MAX_RULES) fail(`core has ${core.rules} rules; the limit is ${CORE_MAX_RULES} (DESIGN.md section 6)`);
const defaultRegex = rulesets.filter((rs) => rs.defaultEnabled).reduce((n, rs) => n + (byId.get(rs.id)?.regexRules ?? 0), 0);
if (defaultRegex >= DEFAULT_REGEX_MAX) fail(`default-enabled rulesets hold ${defaultRegex} regex rules; they must stay under ${DEFAULT_REGEX_MAX}`);

// Gzipped source maps (read by the logger with DecompressionStream).
for (const f of await readdir(path.join(OUT, 'map'))) {
  if (!f.endsWith('.txt')) continue;
  const p = path.join(OUT, 'map', f);
  await writeFile(`${p}.gz`, gzipSync(await readFile(p), { level: 9 }));
  await rm(p);
}

const ubo = JSON.parse(await readFile(RESOURCES, 'utf8'));
const index = {
  generatedAt: new Date().toISOString(),
  distributable: values.distributable,
  redirectResources: { source: ubo.source, commit: ubo.commit },
  rulesets: rulesets.map((rs) => {
    const s = byId.get(rs.id);
    return {
      id: rs.id,
      title: rs.title,
      description: rs.description,
      defaultEnabled: !!rs.defaultEnabled,
      group: rs.group ?? 'default',
      ...(rs.languages?.length ? { languages: rs.languages } : {}),
      ...(rs.role ? { role: rs.role } : {}),
      rules: s.rules,
      regexRules: s.regexRules,
      unsafeRules: s.unsafeRules,
      networkFilters: s.networkFilters,
      dropped: s.dropped,
      pending: s.pending,
      // The compile options, so the extension's list updater (DESIGN.md 21.3)
      // compiles an update exactly as this build compiled the bundled version.
      options: { maxRules: rs.maxRules ?? null, maxRegex: rs.maxRegex ?? null, trusted: true, merge: true },
      lists: rs.lists.map((l) => ({
        id: l.id,
        title: l.title,
        homepage: l.homepage,
        licence: l.licence,
        attribution: l.attribution,
        urls: l.urls,
        fetchedAt: l.urls.map((u) => fetchIndex[u]?.fetchedAt).filter(Boolean).sort()[0] ?? null,
        // Every file the list was assembled from (parts and includes), as compiled in.
        files: listFiles[l.id]?.files ?? l.urls.map((u) => ({ url: u, sha256: fetchIndex[u]?.sha256 ?? null, bytes: fetchIndex[u]?.bytes ?? null, fetchedAt: fetchIndex[u]?.fetchedAt ?? null })),
      })),
    };
  }),
};
await writeFile(path.join(OUT, 'index.json'), JSON.stringify(index, null, 2) + '\n');
console.log(`build-rulesets: ${index.rulesets.length} rulesets, ${defaultRegex} regex rules in default-enabled rulesets -> ${path.relative(ROOT, path.join(OUT, 'index.json'))}`);

function fail(msg) {
  console.error(`build-rulesets: ${msg}`);
  process.exit(1);
}
