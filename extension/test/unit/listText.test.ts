import { describe, expect, it } from 'vitest';
import { expiresMs, includeTarget, joinParts, resolveIncludes } from '../../src/shared/listText.ts';

const BASE = 'https://lists.example/filters/filters.txt';

function loader(files: Record<string, string>) {
  const asked: string[] = [];
  return {
    asked,
    load: async (url: string) => {
      asked.push(url);
      const t = files[url];
      if (t === undefined) throw new Error(`404 ${url}`);
      return t;
    },
  };
}

describe('includeTarget', () => {
  it('follows a file in the same directory or below', () => {
    expect(includeTarget('filters-2024.txt', BASE)).toEqual({ url: 'https://lists.example/filters/filters-2024.txt' });
    expect(includeTarget('sub/more.txt', BASE)).toEqual({ url: 'https://lists.example/filters/sub/more.txt' });
  });
  it('refuses another directory, another origin and absolute URLs elsewhere', () => {
    expect(includeTarget('../other/x.txt', BASE)).toEqual({ reason: 'include-outside-directory' });
    expect(includeTarget('/x.txt', BASE)).toEqual({ reason: 'include-outside-directory' });
    expect(includeTarget('https://evil.example/filters/x.txt', BASE)).toEqual({ reason: 'include-other-origin' });
    expect(includeTarget('http://lists.example/filters/x.txt', BASE)).toEqual({ reason: 'include-other-origin' });
  });
});

describe('resolveIncludes', () => {
  it('replaces the directive by the file, between markers, and keeps !#if around it', async () => {
    const { load, asked } = loader({
      'https://lists.example/filters/a.txt': '||a.example^\r\n##.a\r\n\r\n',
      'https://lists.example/filters/m.txt': '||mobile.example^',
    });
    const text = '! Title: x\n||top.example^\n!#include a.txt\n!#if env_mobile\n!#include m.txt\n!#endif\n';
    const r = await resolveIncludes(text, BASE, load);
    expect(asked).toEqual(['https://lists.example/filters/a.txt', 'https://lists.example/filters/m.txt']);
    expect(r.included).toEqual(asked);
    expect(r.skipped).toEqual([]);
    expect(r.text).toBe(
      [
        '! Title: x',
        '||top.example^',
        '! hormuz-include: https://lists.example/filters/a.txt',
        '||a.example^',
        '##.a',
        '! hormuz-include-end',
        '!#if env_mobile',
        '! hormuz-include: https://lists.example/filters/m.txt',
        '||mobile.example^',
        '! hormuz-include-end',
        '!#endif',
        '',
      ].join('\n'),
    );
  });

  it('does not follow an include inside an included file, and reports it', async () => {
    const { load, asked } = loader({ 'https://lists.example/filters/a.txt': '!#include b.txt\n||a.example^' });
    const r = await resolveIncludes('!#include a.txt', BASE, load);
    expect(asked).toEqual(['https://lists.example/filters/a.txt']);
    expect(r.text).toContain('!#include b.txt');
    expect(r.skipped).toEqual([{ line: '!#include b.txt', in: 'https://lists.example/filters/a.txt', reason: 'include-nested' }]);
  });

  it('leaves a refused include in place and reports it', async () => {
    const { load, asked } = loader({});
    const r = await resolveIncludes('!#include https://evil.example/x.txt\n||ok.example^', BASE, load);
    expect(asked).toEqual([]);
    expect(r.text).toBe('!#include https://evil.example/x.txt\n||ok.example^');
    expect(r.skipped[0]?.reason).toBe('include-other-origin');
  });

  it('fails when an included file cannot be loaded', async () => {
    const { load } = loader({});
    await expect(resolveIncludes('!#include gone.txt', BASE, load)).rejects.toThrow('404');
  });
});

describe('joinParts', () => {
  it('writes the source line before each part, as fetch-lists always did', () => {
    expect(joinParts([{ url: 'u1', text: 'a\r\nb\n\n' }, { url: 'u2', text: 'c' }])).toBe('! hormuz-source: u1\na\nb\n! hormuz-source: u2\nc\n');
  });
});

describe('expiresMs', () => {
  it('reads days and hours, with or without a comment', () => {
    expect(expiresMs('[Adblock Plus 2.0]\n! Title: EasyList\n! Expires: 6 days (update frequency)\n')).toBe(6 * 86_400_000);
    expect(expiresMs('! Title: uBO quick fixes\n! Expires: 8 hours\n')).toBe(8 * 3_600_000);
    expect(expiresMs('! Expires: 1 day')).toBe(86_400_000);
    expect(expiresMs('! Expires: 4')).toBe(4 * 86_400_000);
  });
  it('is undefined without a header line', () => {
    expect(expiresMs('||a.example^\n! Expires is mentioned here\n')).toBeUndefined();
    expect(expiresMs('! Expires: 0 days')).toBeUndefined();
  });
});
