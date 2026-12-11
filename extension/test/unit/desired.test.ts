import { describe, expect, it } from 'vitest';
import { checkStaticBudget } from '../../src/shared/budgets.ts';
import { dynamicOwner, inRange, subscriptionSlot, SYSTEM_RULES } from '../../src/shared/ids.ts';
import { BLOCKADE, FIREWALL_MAX, LIST, TAB_OVERRIDE, TRUSTED_SITE, USER_OFFSET } from '../../src/shared/priorities.ts';
import { normalizeSiteKey, parentDomains } from '../../src/shared/hostname.ts';
import { actionPresentation, BLOCKADE_BADGE_COLOR, blockadeRules, desiredRulesets, hashOf, siteSwitchRules, stableJson } from '../../src/sw/desired.ts';

describe('siteSwitchRules', () => {
  it('is empty when blocking is on everywhere', () => {
    expect(siteSwitchRules({})).toEqual([]);
    expect(siteSwitchRules({ 'a.example': { network: true } })).toEqual([]);
  });

  it('builds the trusted-site pair for sites switched off', () => {
    const rules = siteSwitchRules({ 'b.example': { network: false }, 'a.example': { network: false } });
    expect(rules).toEqual([
      { id: 1000, priority: 5000, action: { type: 'allowAllRequests' }, condition: { requestDomains: ['a.example', 'b.example'], resourceTypes: ['main_frame'] } },
      { id: 1001, priority: 5000, action: { type: 'allow' }, condition: { topDomains: ['a.example', 'b.example'] } },
    ]);
  });

  it('drops subdomains of trusted sites and excludes subdomains switched back on', () => {
    const rules = siteSwitchRules({
      'example.com': { network: false },
      'www.example.com': { network: false },
      'shop.example.com': { network: true },
      'other.org': { network: true },
    });
    expect(rules[0]!.condition).toEqual({ requestDomains: ['example.com'], excludedRequestDomains: ['shop.example.com'], resourceTypes: ['main_frame'] });
    expect(rules[1]!.condition).toEqual({ topDomains: ['example.com'], excludedTopDomains: ['shop.example.com'] });
  });
});

describe('blockadeRules (Full Blockade)', () => {
  it('is empty unless the setting is on', () => {
    expect(blockadeRules({ schemaVersion: 1 }, 'extid')).toEqual([]);
    expect(blockadeRules({ schemaVersion: 1, blockade: false }, 'extid')).toEqual([]);
  });

  it('blocks all but text: documents, stylesheets and first-party fetch of text, and restricts documents to stylesheets', () => {
    expect(blockadeRules({ schemaVersion: 1, blockade: true }, 'extid')).toEqual([
      {
        id: 1,
        priority: 4000,
        action: { type: 'block' },
        condition: { excludedResourceTypes: ['main_frame', 'stylesheet', 'xmlhttprequest'], excludedInitiatorDomains: ['extid'] },
      },
      {
        id: 2,
        priority: 4000,
        action: { type: 'block' },
        condition: { resourceTypes: ['xmlhttprequest'], domainType: 'thirdParty', excludedInitiatorDomains: ['extid'] },
      },
      {
        id: 3,
        priority: 4000,
        action: { type: 'block' },
        condition: {
          resourceTypes: ['main_frame', 'xmlhttprequest'],
          responseHeaders: [
            {
              header: 'content-type',
              values: ['image/*', 'video/*', 'audio/*', 'font/*', 'application/font*', 'application/x-font*', '*javascript*', '*ecmascript*', 'application/wasm*'],
            },
          ],
          excludedInitiatorDomains: ['extid'],
        },
      },
      {
        id: 4,
        priority: 4000,
        action: {
          type: 'modifyHeaders',
          responseHeaders: [
            {
              header: 'content-security-policy',
              operation: 'append',
              value: "default-src 'none'; script-src 'none'; style-src * data: blob: 'unsafe-inline'; img-src data:; font-src data:",
            },
          ],
        },
        condition: { resourceTypes: ['main_frame'] },
      },
    ]);
  });

  it('uses ids of its own part of the system range', () => {
    for (const r of blockadeRules({ schemaVersion: 1, blockade: true }, 'extid')) {
      expect(dynamicOwner(r.id)).toBe('SYSTEM');
      expect(inRange(r.id, SYSTEM_RULES.BLOCKADE)).toBe(true);
    }
  });

  it('outranks every filter and the firewall, and yields to trusted sites and tab overrides', () => {
    const highestFilter = LIST.IMPORTANT_REDIRECT + USER_OFFSET;
    expect(BLOCKADE).toBeGreaterThan(highestFilter);
    expect(BLOCKADE).toBeGreaterThan(FIREWALL_MAX);
    expect(BLOCKADE).toBeLessThan(TRUSTED_SITE);
    expect(BLOCKADE).toBeLessThan(TAB_OVERRIDE);
  });

  it('colours the badge only while on', () => {
    expect(actionPresentation({ schemaVersion: 1, blockade: true })).toEqual({ badgeColor: BLOCKADE_BADGE_COLOR, blockadeTitle: true });
    expect(actionPresentation({ schemaVersion: 1 })).toEqual({ badgeColor: [0, 0, 0, 0], blockadeTitle: false });
  });
});

describe('desiredRulesets', () => {
  const declared = [
    { id: 'core', enabled: true },
    { id: 'extra', enabled: false },
  ];
  it('uses the manifest defaults until the user chooses', () => {
    expect(desiredRulesets({ schemaVersion: 1 }, declared)).toEqual(['core']);
  });
  it('uses the user choice, ignoring unknown ids', () => {
    expect(desiredRulesets({ schemaVersion: 1, enabledRulesets: ['extra', 'gone'] }, declared)).toEqual(['extra']);
    expect(desiredRulesets({ schemaVersion: 1, enabledRulesets: [] }, declared)).toEqual([]);
  });
});

describe('checkStaticBudget', () => {
  it('refuses rulesets that do not fit the available rules', () => {
    const r = checkStaticBudget([{ id: 'big', rules: 400_000, regexRules: 0 }], [], 329_000);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('big');
  });
  it('counts only rulesets not yet enabled against the available rules', () => {
    expect(checkStaticBudget([{ id: 'core', rules: 18_000, regexRules: 100 }], ['core'], 0).ok).toBe(true);
  });
  it('refuses more than 1,000 regex rules in total', () => {
    const r = checkStaticBudget(
      [
        { id: 'a', rules: 10, regexRules: 600 },
        { id: 'b', rules: 10, regexRules: 600 },
      ],
      ['a'],
      1_000_000,
    );
    expect(r.ok).toBe(false);
  });
});

describe('ids and hostnames', () => {
  it('maps ids to owners', () => {
    expect(dynamicOwner(5)).toBe('SYSTEM');
    expect(dynamicOwner(1000)).toBe('SITE_SWITCHES');
    expect(dynamicOwner(150_000)).toBe('USER_FILTERS');
    expect(subscriptionSlot(1)).toEqual({ min: 250_000, max: 299_999 });
    expect(dynamicOwner(subscriptionSlot(15).max)).toBe('SUBSCRIPTIONS');
  });
  it('normalises site input', () => {
    expect(normalizeSiteKey('https://WWW.Example.com/path')).toBe('www.example.com');
    expect(normalizeSiteKey('example.com')).toBe('example.com');
    expect(normalizeSiteKey('not a site')).toBeNull();
    expect(parentDomains('a.b.example.com')).toEqual(['b.example.com', 'example.com', 'com']);
  });
  it('hashes stably regardless of key order', () => {
    expect(stableJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(hashOf({ b: 1, a: 2 })).toBe(hashOf({ a: 2, b: 1 }));
  });
});
