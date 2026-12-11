#!/usr/bin/env node
// Asks Chromium which regexFilter values it accepts (DESIGN.md section 5).
//
// A static rule whose regex Chromium rejects stops the whole extension from
// loading; one over the memory limit is silently skipped (docs/VERIFIED.md
// check 11). This runs chrome.declarativeNetRequest.isRegexSupported() for
// every regex in Playwright's Chromium, through a throwaway extension.
//
//   node scripts/validate-regex.mjs rulesets/dnr/core.json ...
//
// Prints a JSON object { regex: reason } of rejected regexes. Also usable as
// a module: validateRegexes([{ regex, isCaseSensitive }]).

import { chromium } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function validateRegexes(items) {
  if (items.length === 0) return {};
  const ext = await mkdtemp(path.join(os.tmpdir(), 'hz-regex-ext-'));
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-regex-profile-'));
  await writeFile(
    path.join(ext, 'manifest.json'),
    JSON.stringify({ manifest_version: 3, name: 'regex-check', version: '1', permissions: ['declarativeNetRequest'], background: { service_worker: 'sw.js' } }),
  );
  await writeFile(path.join(ext, 'sw.js'), '');
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  try {
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    return await sw.evaluate(async (list) => {
      const rejected = {};
      for (const { regex, isCaseSensitive } of list) {
        const r = await chrome.declarativeNetRequest.isRegexSupported({ regex, isCaseSensitive });
        if (!r.isSupported) rejected[regex] = r.reason ?? 'unsupported';
      }
      return rejected;
    }, items);
  } finally {
    await context.close();
    await rm(ext, { recursive: true, force: true });
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

/** Every regexFilter in the given rule files. */
export async function collectRegexes(files) {
  const seen = new Map();
  for (const f of files) {
    for (const rule of JSON.parse(await readFile(f, 'utf8'))) {
      const re = rule.condition?.regexFilter;
      if (re) seen.set(re, { regex: re, isCaseSensitive: rule.condition.isUrlFilterCaseSensitive === true });
    }
  }
  return [...seen.values()];
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  const rejected = await validateRegexes(await collectRegexes(files));
  console.log(JSON.stringify(rejected, null, 2));
}
