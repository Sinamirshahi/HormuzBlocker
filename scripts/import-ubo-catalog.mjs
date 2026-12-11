#!/usr/bin/env node
// Adds the regional and annoyance lists uBlock Origin offers to
// lists/catalog.json (DESIGN.md section 20), from uBO's assets.json at the
// commit scripts/vendor-ubo.mjs pinned, so they are data with a recorded
// origin. Every list's licence is read from its own header and recorded; a
// list that states none is left out and named in the catalog's $comment.
// Only licences known to allow redistribution are marked redistributable.
//
//   node scripts/import-ubo-catalog.mjs
//
// Rewrites the "regions" and "annoyances" entries; the others stay as they are.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CATALOG = path.join(ROOT, 'lists', 'catalog.json');
const vendor = JSON.parse(await readFile(path.join(ROOT, 'extension', 'vendor', 'ubo', 'VENDOR.json'), 'utf8'));
const assetsUrl = `https://raw.githubusercontent.com/gorhill/uBlock/${vendor.commit}/assets/assets.json`;
const assets = await (await fetch(assetsUrl)).json();

/** Licences we can name, from what list headers say. */
const LICENCES = [
  [/unlicense/i, 'Unlicense', true],
  [/AdguardTeam\/AdguardFilters/i, 'GPL-3.0', true],
  [/uBlockOrigin\/uAssets/i, 'GPL-3.0', true],
  [/easylist\.to\/pages\/licence/i, 'GPL-3.0-or-later OR CC-BY-SA-3.0', true],
  [/by-nc-sa/i, 'CC-BY-NC-SA-4.0', false],
  [/CC[- ]?BY[- ]?SA[^0-9]*4\.0|by-sa\/4\.0/i, 'CC-BY-SA-4.0', true],
  [/by-sa\/3\.0/i, 'CC-BY-SA-3.0', true],
  [/CC[- ]?BY[^-A-Z]*4\.0|licenses\/by\/4\.0/i, 'CC-BY-4.0', true],
  [/CC0/i, 'CC0-1.0', true],
  [/GPL ?v?3/i, 'GPL-3.0', true],
];

function licenceOf(text) {
  const head = text.split('\n').slice(0, 80).join('\n');
  const stated = (head.match(/^[!#]\s*Licen[cs]e\s*:\s*(.+)$/im) ?? [])[1]?.trim();
  if (!stated) return undefined;
  for (const [re, spdx, redistributable] of LICENCES) if (re.test(stated)) return { licence: spdx, redistributable, stated };
  // Stated but not one we can name: personal builds only, until someone checks it.
  return { licence: `as stated: ${stated}`, redistributable: false, stated };
}

const title = (t) => t.replace(/^[^:]*:\s*/, '').trim() || t;
const https = (e) => [].concat(e.contentURL ?? []).filter((u) => u.startsWith('https://'));

/** One ruleset per regional list; annoyances as two rulesets: cookie notices, and the rest. */
const COOKIE_LISTS = ['ublock-cookies-easylist'];
const OTHER_ANNOYANCES = ['easylist-newsletters', 'easylist-notifications', 'easylist-annoyances', 'easylist-chat'];

const lists = [];
const rulesets = [];
const left = [];

async function listEntry(id, e) {
  for (const url of https(e)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) continue;
      const lic = licenceOf(await res.text());
      if (!lic) return { missing: true };
      return {
        id: `ubo-${id.toLowerCase()}`,
        title: title(e.title),
        licence: lic.licence,
        redistributable: lic.redistributable,
        attribution: `${title(e.title)}${e.supportURL ? ` (${e.supportURL})` : ''}`,
        homepage: e.supportURL ?? url,
        urls: [url],
        source: `uBlock Origin assets.json ${vendor.commit.slice(0, 12)}: ${id}`,
      };
    } catch {
      /* try the next URL */
    }
  }
  return { unreachable: true };
}

for (const [id, e] of Object.entries(assets).sort(([a], [b]) => a.localeCompare(b))) {
  if (e.group !== 'regions' || e.content !== 'filters') continue;
  const entry = await listEntry(id, e);
  if (!entry.id) {
    left.push(`${id} (${entry.missing ? 'no licence stated' : 'unreachable'})`);
    continue;
  }
  lists.push(entry);
  rulesets.push({
    id: `region-${id.toLowerCase()}`,
    title: entry.title,
    description: `Ads on sites in ${String(e.lang ?? '').split(' ').join(', ')}.`,
    lists: [entry.id],
    defaultEnabled: false,
    group: 'regions',
    languages: String(e.lang ?? '').split(/\s+/).filter(Boolean),
  });
}

for (const [rsId, ids, rsTitle, description, role] of [
  ['annoyances-cookies', COOKIE_LISTS, 'Cookie notices', 'Hides cookie consent banners and pop-ups.', 'cookies'],
  ['annoyances-other', OTHER_ANNOYANCES, 'Other annoyances', 'Newsletter pop-ups, notification prompts, chat widgets and other clutter.', undefined],
]) {
  const members = [];
  for (const id of ids) {
    const entry = await listEntry(id, assets[id]);
    if (!entry.id) {
      left.push(`${id} (${entry.missing ? 'no licence stated' : 'unreachable'})`);
      continue;
    }
    lists.push(entry);
    members.push(entry.id);
  }
  if (members.length) rulesets.push({ id: rsId, title: rsTitle, description, lists: members, defaultEnabled: false, group: 'annoyances', ...(role ? { role } : {}) });
}

const catalog = JSON.parse(await readFile(CATALOG, 'utf8'));
const imported = new Set(lists.map((l) => l.id));
catalog.lists = [...catalog.lists.filter((l) => !l.id.startsWith('ubo-') || imported.has(l.id)).filter((l) => !imported.has(l.id)), ...lists];
catalog.rulesets = [...catalog.rulesets.filter((r) => r.group !== 'regions' && r.group !== 'annoyances'), ...rulesets];
for (const r of catalog.rulesets) r.group ??= r.id === 'adguard-url-tracking' ? 'privacy' : 'default';
catalog.$importedFrom = { assets: assetsUrl, at: new Date().toISOString().slice(0, 10), leftOut: left };
await writeFile(CATALOG, JSON.stringify(catalog, null, 2) + '\n');
console.log(`import-ubo-catalog: ${rulesets.length} rulesets, ${lists.length} lists; left out: ${left.join(', ') || 'none'}`);
