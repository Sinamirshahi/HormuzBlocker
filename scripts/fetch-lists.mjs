#!/usr/bin/env node
// Downloads the filter lists named in lists/catalog.json into lists/cache/.
//
//   node scripts/fetch-lists.mjs                 all lists
//   node scripts/fetch-lists.mjs easylist ...    only these ids
//   node scripts/fetch-lists.mjs --force         ignore cached ETags
//
// A list with several URLs is stored as one file, parts in catalog order, each
// preceded by a "! hormuz-source: <url>" comment line. lists/cache/index.json
// records ETags, fetch time, size and SHA-256 per URL. List text is data: it is
// never executed.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE = path.join(ROOT, 'lists', 'cache');
const MAX_BYTES = 32 * 1024 * 1024;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { force: { type: 'boolean', default: false } },
});

const catalog = JSON.parse(await readFile(path.join(ROOT, 'lists', 'catalog.json'), 'utf8'));
const wanted = positionals.length ? new Set(positionals) : null;
const lists = catalog.lists.filter((l) => !wanted || wanted.has(l.id));
if (wanted) {
  for (const id of wanted) if (!lists.some((l) => l.id === id)) throw new Error(`unknown list id: ${id}`);
}

await mkdir(CACHE, { recursive: true });
const indexPath = path.join(CACHE, 'index.json');
const index = JSON.parse(await readFile(indexPath, 'utf8').catch(() => '{}'));

async function fetchPart(url) {
  const prev = index[url];
  const headers = {};
  if (prev?.etag && !values.force) headers['If-None-Match'] = prev.etag;
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (res.status === 304) {
    return { text: await readFile(path.join(CACHE, prev.file), 'utf8'), meta: prev, fresh: false };
  }
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error(`${url}: larger than ${MAX_BYTES} bytes`);
  const file = `parts/${createHash('sha256').update(url).digest('hex').slice(0, 16)}.txt`;
  await mkdir(path.join(CACHE, 'parts'), { recursive: true });
  await writeFile(path.join(CACHE, file), buf);
  return {
    text: buf.toString('utf8'),
    meta: {
      file,
      etag: res.headers.get('etag') ?? undefined,
      fetchedAt: new Date().toISOString(),
      bytes: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
    },
    fresh: true,
  };
}

let failed = false;
for (const list of lists) {
  try {
    const parts = [];
    for (const url of list.urls) {
      const part = await fetchPart(url);
      index[url] = part.meta;
      parts.push(`! hormuz-source: ${url}\n${part.text.replace(/\r\n/g, '\n').trimEnd()}\n`);
      console.log(`${part.fresh ? 'fetched ' : 'cached  '} ${list.id}  ${url}`);
    }
    await writeFile(path.join(CACHE, `${list.id}.txt`), parts.join(''));
  } catch (err) {
    failed = true;
    console.error(`failed   ${list.id}: ${err.message}`);
  }
}

await writeFile(indexPath, JSON.stringify(index, null, 2) + '\n');
process.exit(failed ? 1 : 0);
