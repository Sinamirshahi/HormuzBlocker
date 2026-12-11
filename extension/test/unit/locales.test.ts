// Chrome refuses to load an extension whose messages.json has a key outside
// [A-Za-z0-9_@] (found in M6: a hyphen stopped the whole extension loading).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const FILE = path.resolve(import.meta.dirname, '..', '..', 'src', '_locales', 'en', 'messages.json');

describe('messages.json', () => {
  const msgs = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, { message: string; placeholders?: Record<string, { content: string }> }>;
  it('has only keys Chrome accepts', () => {
    expect(Object.keys(msgs).filter((k) => !/^[A-Za-z0-9_@]+$/.test(k))).toEqual([]);
  });
  it('declares every named placeholder it uses', () => {
    const bad: string[] = [];
    for (const [k, m] of Object.entries(msgs)) {
      for (const [, name] of m.message.matchAll(/\$([A-Za-z0-9_@]+)\$/g)) {
        if (!Object.keys(m.placeholders ?? {}).some((p) => p.toLowerCase() === name!.toLowerCase())) bad.push(`${k}: $${name}$`);
      }
    }
    expect(bad).toEqual([]);
  });
});
