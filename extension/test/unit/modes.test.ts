import { describe, expect, it } from 'vitest';
import { entryForMode, modeOf, switchesFor } from '../../src/shared/modes.ts';
import { strictHosts } from '../../src/shared/strict.ts';
import { layerScope } from '../../src/sw/desired.ts';

const S = (o: Record<string, unknown> = {}) => ({ schemaVersion: 1, ...o });

describe('modes and switches (DESIGN.md section 8)', () => {
  it('inherits from parent domains, then the default mode', () => {
    const sites = { 'example.com': { cosmetic: false }, 'off.example': { network: false } };
    expect(switchesFor(sites, S(), 'www.example.com')).toEqual({ network: true, cosmetic: false, generic: false, scriptlets: true });
    expect(switchesFor(sites, S({ mode: 'complete' }), 'other.example')).toEqual({ network: true, cosmetic: true, generic: true, scriptlets: true });
    expect(modeOf(switchesFor(sites, S(), 'a.off.example'))).toBe('off');
    expect(modeOf(switchesFor(sites, S(), 'www.example.com'))).toBeUndefined();
  });
  it('stores nothing for the default mode', () => {
    expect(entryForMode(S(), 'standard')).toBeNull();
    expect(entryForMode(S({ mode: 'complete' }), 'standard')).toEqual({ cosmetic: true, generic: false, scriptlets: true });
    expect(entryForMode(S(), 'off')).toEqual({ network: false });
  });
  it('scopes a layer: excluded where off when on by default, only where on when off by default', () => {
    const sites = { 'a.example': { generic: true }, 'b.example': { cosmetic: false }, 't.example': { network: false } };
    expect(layerScope(sites, S(), 'generic')).toEqual({ matches: ['*://*.a.example/*'], exclude: ['*://*.t.example/*'] });
    expect(layerScope(sites, S(), 'cosmetic')).toEqual({ exclude: ['*://*.b.example/*', '*://*.t.example/*'] });
  });
});

describe('strictHosts', () => {
  it('takes plain whole-host blocks only', () => {
    const rules = [
      { id: 1, priority: 10, action: { type: 'block' }, condition: { requestDomains: ['b.example', 'a.example'] } },
      { id: 2, priority: 10, action: { type: 'block' }, condition: { requestDomains: ['c.example'], resourceTypes: ['script'] } },
      { id: 3, priority: 20, action: { type: 'allow' }, condition: { requestDomains: ['d.example'] } },
      { id: 4, priority: 110, action: { type: 'block' }, condition: { requestDomains: ['e.example'] } },
    ] as chrome.declarativeNetRequest.Rule[];
    expect(strictHosts(rules)).toEqual(['a.example', 'b.example', 'e.example']);
  });
});
