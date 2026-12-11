// The catalog guards of the ruleset build (DESIGN.md sections 16 and 20).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const catalog = JSON.parse(readFileSync(path.join(ROOT, 'lists', 'catalog.json'), 'utf8')) as {
  lists: { id: string; licence?: string; redistributable: boolean }[];
  rulesets: { id: string; lists: string[]; group?: string; languages?: string[] }[];
};

function check(cat: unknown, ...args: string[]) {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'hz-cat-')), 'catalog.json');
  writeFileSync(file, JSON.stringify(cat));
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-rulesets.mjs'), '--check', ...args], { env: { ...process.env, HZ_CATALOG: file }, encoding: 'utf8' });
}

describe('catalog', () => {
  it('records a licence for every list, and groups and languages for the imported rulesets', () => {
    for (const l of catalog.lists) expect(l.licence, l.id).toBeTruthy();
    for (const r of catalog.rulesets.filter((x) => x.group === 'regions')) expect(r.languages?.length, r.id).toBeGreaterThan(0);
    expect(catalog.rulesets.length).toBeLessThanOrEqual(90);
  });
  it('the build refuses more than 90 rulesets, and a list without a licence', () => {
    const many = { ...catalog, rulesets: Array.from({ length: 91 }, (_, i) => ({ ...catalog.rulesets[0]!, id: `r${i}` })) };
    expect(check(many).status).toBe(1);
    const noLicence = { ...catalog, lists: catalog.lists.map((l, i) => (i === 0 ? { ...l, licence: '' } : l)) };
    const r = check(noLicence);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no recorded licence');
  });
  it('a distributable build leaves out every list that may not be redistributed', () => {
    const r = check(catalog, '--distributable');
    expect(r.status).toBe(0);
    const built = new Set((JSON.parse(r.stdout) as { rulesets: { lists: string[] }[] }).rulesets.flatMap((x) => x.lists));
    for (const l of catalog.lists) if (!l.redistributable) expect(built.has(l.id), l.id).toBe(false);
    expect(built.has('easylist')).toBe(true);
  });
});
