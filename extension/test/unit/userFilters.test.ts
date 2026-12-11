import { describe, expect, it } from 'vitest';
import { validEntry, runtimeFrom } from '../../src/content/runtime.ts';
import { runtimeCosmetic, sessionRecords, type HideFilter } from '../../src/shared/runtimeCosmetic.ts';
import { appendLines, lineAt, removeLines, setOff, toolComment } from '../../src/shared/userFilters.ts';
import { statusOf } from '../../src/sw/userfilters.ts';

describe('user filter text edits', () => {
  const text = '! my filters\n||ads.example^\nsite.example##.promo\n';

  it('appends under a tool comment, writing the comment only when it changes', () => {
    const c = toolComment(new Date('2026-12-11T10:00:00Z'), 'https://site.example');
    expect(c).toBe('! 2026-12-11 https://site.example');
    const once = appendLines(text, ['site.example##.a'], c);
    expect(once).toBe(`${text}${c}\nsite.example##.a\n`);
    const twice = appendLines(once, ['site.example##.b'], c);
    expect(twice).toBe(`${text}${c}\nsite.example##.a\nsite.example##.b\n`);
    expect(appendLines('', ['||x.example^'])).toBe('||x.example^\n');
  });

  it('switches lines off and on, and removes lines', () => {
    const off = setOff(text, [3], true);
    expect(lineAt(off, 3)).toBe('!~ site.example##.promo');
    expect(setOff(off, [3], false)).toBe(text);
    expect(setOff(text, [1], true)).toBe(text); // a comment stays as it is
    expect(removeLines(text, [2])).toBe('! my filters\nsite.example##.promo\n');
    expect(removeLines('a\n', [1])).toBe('');
  });
});

describe('runtime cosmetic data', () => {
  const f = (include: string[], selector: string, extra: Partial<HideFilter> = {}): HideFilter => ({ hosts: { include }, exception: false, selector, procedural: false, ...extra });

  it('puts filters under their hosts, exclusions under n, exceptions under x, generics under *', () => {
    const parts = runtimeCosmetic(
      [
        f(['site.example'], '.a', { hosts: { include: ['site.example'], exclude: ['sub.site.example'] } }),
        f(['site.*'], '.e'),
        f([], '.everywhere'),
        f(['other.example'], '.list-filter', { exception: true }),
        f(['site.example'], 'div:has-text(Ad)', { procedural: true }),
        f(['site.example'], '.s', { action: { type: 'style', declarations: 'opacity: 0' } }),
      ],
      [{ kind: 'elemhide', hosts: ['off.example'] }, { kind: 'generichide', hosts: ['nogeneric.example'] }],
    );
    expect(parts['site.example']).toEqual({ s: ['.a', { s: 'div:has-text(Ad)', p: 1 }, { s: '.s', a: { type: 'style', declarations: 'opacity: 0' } }] });
    expect(parts['sub.site.example']).toEqual({ n: ['.a'] });
    expect(parts['site.*']).toEqual({ s: ['.e'] });
    expect(parts['*']).toEqual({ s: ['.everywhere'] });
    expect(parts['other.example']).toEqual({ x: ['.list-filter'] });
    expect(parts['off.example']).toEqual({ off: ['all'] });
    expect(parts['nogeneric.example']).toEqual({ off: ['generic'] });
    expect(Object.keys(sessionRecords(parts))).toContain('cs:site.example');
  });

  it('the content script applies exactly what applies to its document', () => {
    const records = sessionRecords(
      runtimeCosmetic(
        [
          { hosts: { include: ['site.example'], exclude: ['sub.site.example'] }, exception: false, selector: '.a', procedural: false },
          { hosts: { include: ['site.example'] }, exception: true, selector: '.from-list', procedural: false },
          { hosts: {}, exception: false, selector: '.g', procedural: false },
        ],
        [],
      ),
    );
    const onSite = runtimeFrom(records, ['www.site.example', 'site.example', 'example']);
    expect(onSite.specific).toEqual(['.a']);
    expect(onSite.generic).toEqual(['.g']);
    expect([...onSite.except]).toEqual([JSON.stringify('.from-list')]);
    const onSub = runtimeFrom(records, ['sub.site.example', 'site.example', 'example']);
    expect(onSub.specific).toEqual([]);
  });

  it('refuses entries that could break out of a CSS rule or fetch something', () => {
    expect(validEntry('.ad')).toBe('.ad');
    expect(validEntry('a{}body{background:red}')).toBeUndefined();
    expect(validEntry('.a/*')).toBeUndefined();
    expect(validEntry({ s: '.a', a: { type: 'style', declarations: 'background: url(https://x.example/t.gif)' } })).toBeUndefined();
    expect(validEntry({ s: '.a', a: { type: 'style', declarations: 'background: u\\72l(x)' } })).toBeUndefined();
    expect(validEntry({ s: '.a', a: { type: 'style', declarations: 'opacity: 0' } })).toEqual({ s: '.a', a: { type: 'style', declarations: 'opacity: 0' } });
    expect(validEntry({ s: '.a', p: 1 })).toEqual({ s: '.a', p: 1 });
    expect(validEntry({ s: '.a', extra: 1 })).toBeUndefined();
    expect(validEntry({ s: '.a', a: { type: 'evil' } })).toBeUndefined();
    expect(validEntry(42)).toBeUndefined();
    expect(runtimeFrom({ 'cs:site.example': { s: ['.ok', 'x{}y'], off: ['all', 'bogus'] } }, ['site.example'])).toEqual({
      specific: ['.ok'],
      generic: [],
      except: new Set(),
      off: new Set(['all']),
      deltas: new Map(),
    });
  });
});

describe('user filter status', () => {
  it('counts lines, lists problems and indexes scopes', () => {
    const s = statusOf('h', 't', {
      dnr: [{ id: 100000, priority: 110, action: { type: 'block' }, condition: { regexFilter: 'x' } } as chrome.declarativeNetRequest.Rule],
      lines: [
        { n: 1, kind: 'network', state: 'ok', scope: [] },
        { n: 2, kind: 'cosmetic', state: 'ok', scope: ['site.example', 'other.*'] },
        { n: 3, kind: 'cosmetic', state: 'off', scope: ['site.example'] },
        { n: 4, kind: 'network', state: 'dropped', reason: 'option-unsupported:popup', scope: [] },
        { n: 5, kind: 'scriptlet', state: 'pending', reason: 'needs-user-scripts', scope: ['site.example'] },
      ],
    });
    expect(s.counts).toMatchObject({ lines: 5, network: 2, cosmetic: 1, scriptlet: 1, off: 1, dropped: 1, pending: 1, rules: 1, regex: 1 });
    expect(s.problems.map((p) => p.n)).toEqual([4, 5]);
    expect(s.scopes).toEqual({ '*': [1, 4], 'site.example': [2, 3, 5], 'other.*': [2] });
  });
});
