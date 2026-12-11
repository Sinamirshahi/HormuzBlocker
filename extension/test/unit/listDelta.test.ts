import { describe, expect, it } from 'vitest';
import { cosmeticDelta, keyStates, networkDelta, scriptletsChanged } from '../../src/shared/listDelta.ts';
import type { HideFilter } from '../../src/shared/runtimeCosmetic.ts';

type Rule = chrome.declarativeNetRequest.Rule;
const rule = (id: number, domains: string[], priority = 10): Rule => ({ id, priority, action: { type: 'block' }, condition: { requestDomains: domains } }) as Rule;

describe('networkDelta', () => {
  it('disables what the update dropped and adds what it brought, with new ids', () => {
    const baseline = [rule(1, ['a.example']), rule(2, ['b.example', 'c.example']), rule(3, ['d.example'], 20)];
    const update = [rule(1, ['a.example']), rule(2, ['b.example', 'c.example', 'e.example']), rule(5, ['d.example'], 20), rule(6, ['f.example'])];
    const d = networkDelta(baseline, update, 1_000_000);
    expect(d.disable).toEqual([2]);
    expect(d.add).toEqual([
      { ...rule(2, ['b.example', 'c.example', 'e.example']), id: 1_000_000 },
      { ...rule(6, ['f.example']), id: 1_000_001 },
    ]);
    // Where each added rule was in the update, for its source map.
    expect(d.addIndex).toEqual([1, 3]);
  });
  it('is empty when nothing changed, whatever the ids', () => {
    expect(networkDelta([rule(1, ['a.example'])], [rule(9, ['a.example'])], 5)).toEqual({ disable: [], add: [], addIndex: [] });
  });
});

const hide = (include: string[], selector: string, extra: Partial<HideFilter> = {}): HideFilter => ({ hosts: { include }, exception: false, selector, procedural: false, ...extra });

describe('cosmeticDelta', () => {
  it('mirrors the packaged buckets: exceptions win, generics are left out', () => {
    const s = keyStates([hide(['a.example'], '.x'), hide(['a.example'], '.x', { exception: true }), hide([], '.generic'), hide(['b.example'], '.y', { hosts: { include: ['b.example'], exclude: ['sub.b.example'] } })]);
    expect([...s.get('a.example')!]).toEqual([[JSON.stringify('.x'), -1]]);
    expect([...s.get('sub.b.example')!]).toEqual([[JSON.stringify('.y'), -1]]);
    expect(s.has('*')).toBe(false);
  });

  it('records added and removed filters, exceptions and switches per key', () => {
    const before = { hide: [hide(['a.example'], '.old'), hide(['a.example'], '.keep'), hide(['b.example'], '.exc', { exception: true })], cosmeticOff: [{ kind: 'elemhide', hosts: ['off.example'] }] };
    const after = {
      hide: [hide(['a.example'], '.keep'), hide(['a.example'], '.new'), hide(['c.example'], '.p', { procedural: true }), hide(['b.example'], '.now-hidden')],
      cosmeticOff: [{ kind: 'specifichide', hosts: ['spec.example'] }],
    };
    expect(cosmeticDelta(before, after)).toEqual({
      'a.example': { rs: ['.old'], s: ['.new'] },
      'b.example': { rx: ['.exc'], s: ['.now-hidden'] },
      'c.example': { s: [{ s: '.p', p: 1 }] },
      'spec.example': { off: ['specific'] },
      'off.example': { roff: ['all'] },
    });
  });

  it('is empty for identical data', () => {
    const c = { hide: [hide(['a.example'], '.x')], cosmeticOff: [] };
    expect(cosmeticDelta(c, { hide: [hide(['a.example'], '.x')] })).toEqual({});
  });
});

describe('scriptletsChanged', () => {
  const s = (args: string[], include = ['a.example']) => ({ hosts: { include }, exception: false, args });
  it('ignores order and sources', () => {
    expect(scriptletsChanged([s(['set', 'a', '1']), s(['set', 'b', '2'])], [{ ...s(['set', 'b', '2']), src: 'x:1' } as never, s(['set', 'a', '1'])])).toBe(false);
    expect(scriptletsChanged([s(['set', 'a', '1'])], [s(['set', 'a', '2'])])).toBe(true);
    expect(scriptletsChanged([s(['set', 'a', '1'])], [s(['set', 'a', '1'], ['b.example'])])).toBe(true);
  });
});
