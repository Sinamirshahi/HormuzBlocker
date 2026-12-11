// How much the core lists change over time (DESIGN.md section 21.1, VERIFIED.md
// "List updates"), and what following uBO's !#include lines adds.
//
// Downloads versions of uBlock filters, EasyList and EasyPrivacy of different
// ages from uBO's mirror on GitHub (uBlockOrigin/uAssetsCDN), compiles each with
// the current hormuz-cli (npm run build-rulesets builds it), and compares it
// with the newest. Rules are compared as JSON without the id, cosmetic and
// scriptlet filters without their source. Work files go to a temp folder.
//
//   node scripts/m4/measure-drift.mjs              ages 1,3,7,14,30,60,90 days
//   node scripts/m4/measure-drift.mjs --ages 1,7   only these
//
// Uses about ten unauthenticated GitHub API calls (limit: 60 per hour).

import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: ROOT, encoding: 'utf8' }));
const CLI = path.join(meta.target_directory, 'release', process.platform === 'win32' ? 'hormuz-cli.exe' : 'hormuz-cli');
if (!existsSync(CLI)) throw new Error(`${CLI} missing: run npm run build-rulesets first`);
const HERE = path.join(os.tmpdir(), 'hz-drift');
const { values } = parseArgs({ options: { ages: { type: 'string', default: '1,3,7,14,30,60,90' } } });
const SNAP = path.join(HERE, 'snap');
await mkdir(SNAP, { recursive: true });

const UBO_PARTS = ['filters', 'badware', 'privacy', 'unbreak', 'quick-fixes'];

async function api(p) {
  const res = await fetch(`https://api.github.com/${p}`, { headers: { accept: 'application/vnd.github+json' } });
  if (!res.ok) throw new Error(`GitHub API ${p}: ${res.status}`);
  return res.json();
}

async function rawAt(sha, p) {
  const file = path.join(SNAP, sha.slice(0, 10), p.replaceAll('/', '_'));
  if (existsSync(file)) return readFile(file, 'utf8');
  await mkdir(path.dirname(file), { recursive: true });
  const url = `https://raw.githubusercontent.com/uBlockOrigin/uAssetsCDN/${sha}/${p}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const text = await res.text();
  await writeFile(file, text);
  return text;
}

/** Resolves `!#include name` relative to the part's folder (one level, as needed here). */
async function withIncludes(text, load) {
  const out = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const m = /^!#include\s+(\S+)\s*$/.exec(line);
    if (m) {
      out.push(`! included: ${m[1]}`);
      out.push((await load(m[1])).replace(/\r\n/g, '\n').trimEnd());
    } else out.push(line);
  }
  return out.join('\n');
}

async function assembleAt(sha, follow) {
  const ubo = [];
  for (const part of UBO_PARTS) {
    const t = await rawAt(sha, `filters/${part}.txt`);
    ubo.push(follow ? await withIncludes(t, (n) => rawAt(sha, `filters/${n}`)) : t);
  }
  return {
    'ublock-filters': ubo.join('\n'),
    easylist: await rawAt(sha, 'thirdparties/easylist.txt'),
    easyprivacy: await rawAt(sha, 'thirdparties/easyprivacy.txt'),
  };
}

async function compile(tag, lists) {
  const dir = path.join(HERE, 'out', tag);
  const listDir = path.join(dir, 'lists');
  await mkdir(listDir, { recursive: true });
  const spec = {
    outDir: dir,
    resources: path.join(ROOT, 'extension/src/war/resources.json'),
    rejectedRegex: path.join(ROOT, 'rulesets/regex-rejects.json'),
    rulesets: [
      {
        id: 'core',
        lists: await Promise.all(
          Object.entries(lists).map(async ([id, text]) => {
            const p = path.join(listDir, `${id}.txt`);
            await writeFile(p, text);
            return { id, path: p };
          }),
        ),
        maxRules: null,
        maxRegex: null,
        trusted: true,
      },
    ],
  };
  await writeFile(path.join(dir, 'spec.json'), JSON.stringify(spec));
  execFileSync(CLI, ['build', path.join(dir, 'spec.json')], { stdio: 'pipe' });
  const dnr = JSON.parse(await readFile(path.join(dir, 'dnr/core.json'), 'utf8'));
  const content = JSON.parse(await readFile(path.join(dir, 'content/core.json'), 'utf8'));
  const summary = JSON.parse(await readFile(path.join(dir, 'summary.json'), 'utf8'))[0];
  return { dnr, content, summary };
}

const canon = (r) => {
  const { id, ...rest } = r;
  return JSON.stringify(rest);
};
const isRegex = (r) => r.condition?.regexFilter !== undefined;
const isUnsafe = (r) => r.action.type === 'redirect' || r.action.type === 'modifyHeaders';
const hideKey = (h) => JSON.stringify({ ...h, src: undefined });
const scrKey = (s) => JSON.stringify({ ...s, src: undefined });

function diff(a, b) {
  const A = new Map(a.dnr.map((r) => [canon(r), r]));
  const B = new Map(b.dnr.map((r) => [canon(r), r]));
  const removed = [...A.keys()].filter((k) => !B.has(k));
  const added = [...B.keys()].filter((k) => !A.has(k)).map((k) => B.get(k));
  const domainsInAdded = added.reduce((n, r) => n + (r.condition.requestDomains?.length ?? 0) + (r.condition.initiatorDomains?.length ?? 0), 0);
  const bigAdded = added.filter((r) => (r.condition.requestDomains?.length ?? 0) > 1000).length;
  const hA = new Set(a.content.hide.map(hideKey));
  const hB = new Set(b.content.hide.map(hideKey));
  const sA = new Set(a.content.scriptlets.map(scrKey));
  const sB = new Set(b.content.scriptlets.map(scrKey));
  const scrChanged = [...sA].filter((k) => !sB.has(k)).concat([...sB].filter((k) => !sA.has(k)));
  const hosts = new Set();
  let generic = 0;
  for (const k of scrChanged) {
    const s = JSON.parse(k);
    const inc = s.hosts?.include ?? s.filter?.hosts?.include ?? [];
    if (!inc.length) generic++;
    for (const h of inc) hosts.add(h);
  }
  return {
    rulesA: a.dnr.length,
    rulesB: b.dnr.length,
    dnrRemoved: removed.length,
    dnrAdded: added.length,
    addedRegex: added.filter(isRegex).length,
    addedUnsafe: added.filter(isUnsafe).length,
    addedBigMergedRules: bigAdded,
    domainsInAdded,
    hideRemoved: [...hA].filter((k) => !hB.has(k)).length,
    hideAdded: [...hB].filter((k) => !hA.has(k)).length,
    scriptletRemoved: [...sA].filter((k) => !sB.has(k)).length,
    scriptletAdded: [...sB].filter((k) => !sA.has(k)).length,
    scriptletHostsChanged: hosts.size,
    scriptletGenericChanged: generic,
  };
}

// ---- commits by age
const commits = await api('repos/uBlockOrigin/uAssetsCDN/commits?per_page=1');
async function commitBefore(iso) {
  const list = await api(`repos/uBlockOrigin/uAssetsCDN/commits?per_page=1&until=${iso}`);
  return { sha: list[0].sha, date: list[0].commit.committer.date };
}
const head = { sha: commits[0].sha, date: commits[0].commit.committer.date };
const ages = values.ages.split(',').map(Number);
const points = [];
for (const d of ages) {
  const t = new Date(Date.parse(head.date) - d * 86400_000).toISOString().replace(/\.\d+Z$/, 'Z');
  points.push({ days: d, ...(await commitBefore(t)) });
}

const result = { head, includes: null, drift: [] };

// 1. includes, at head
const headPlain = await compile('head-plain', await assembleAt(head.sha, false));
const headFull = await compile('head-full', await assembleAt(head.sha, true));
result.includes = {
  plain: { rules: headPlain.dnr.length, regex: headPlain.dnr.filter(isRegex).length, unsafe: headPlain.dnr.filter(isUnsafe).length, network: headPlain.summary.networkFilters, hide: headPlain.content.hide.length, scriptlets: headPlain.content.scriptlets.length },
  full: { rules: headFull.dnr.length, regex: headFull.dnr.filter(isRegex).length, unsafe: headFull.dnr.filter(isUnsafe).length, network: headFull.summary.networkFilters, hide: headFull.content.hide.length, scriptlets: headFull.content.scriptlets.length },
};
console.log(JSON.stringify(result.includes, null, 1));

// 2. drift, with includes followed
for (const p of points) {
  const old = await compile(`d${p.days}`, await assembleAt(p.sha, true));
  const d = { days: p.days, oldCommit: p.date, ...diff(old, headFull) };
  result.drift.push(d);
  console.log(JSON.stringify(d));
}
await writeFile(path.join(HERE, 'result.json'), JSON.stringify(result, null, 2));
console.log(`work files and result.json in ${HERE}`);
