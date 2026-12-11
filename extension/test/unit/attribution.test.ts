// The logger's source-map lookup and tier-2 pairing (DESIGN.md section 9).
import { describe, expect, it } from 'vitest';
import { filterHost, filtersOfMap, MAP_SEP, ownerOf, pairMatches, parseMapLine, pickSources, plausibleFor } from '../../src/shared/attribution.ts';
import { DYNAMIC, SESSION, SYSTEM_RULES, bundledUpdateRange, subscriptionSlot } from '../../src/shared/ids.ts';
import { entryOf, errorOutcome, pageEntries, type JournalEntry } from '../../src/shared/journal.ts';
import { compileFirewall, compileFirewallWithSources } from '../../src/sw/firewall/compile.ts';
import { parseRules } from '../../src/sw/firewall/model.ts';

describe('ownerOf', () => {
  it('names the owner of every id range', () => {
    expect(ownerOf('core', 17)).toEqual({ kind: 'static', ruleset: 'core', ruleId: 17 });
    const dyn = (id: number) => ownerOf('_dynamic', id).kind;
    expect(dyn(SYSTEM_RULES.BLOCKADE.min)).toBe('blockade');
    expect(dyn(SYSTEM_RULES.LIST_FETCH.min)).toBe('list-fetch');
    expect(dyn(SYSTEM_RULES.STRICT.max)).toBe('strict');
    expect(dyn(SYSTEM_RULES.PRIVACY.min)).toBe('privacy');
    expect(dyn(DYNAMIC.SITE_SWITCHES.min)).toBe('site');
    expect(dyn(DYNAMIC.FIREWALL.max)).toBe('firewall');
    expect(dyn(DYNAMIC.USER_FILTERS.min + 5)).toBe('user');
    expect(ownerOf('_dynamic', subscriptionSlot(3).min + 7)).toEqual({ kind: 'subscription', slot: 3, ruleId: subscriptionSlot(3).min + 7 });
    expect(ownerOf('_dynamic', bundledUpdateRange(12).max)).toEqual({ kind: 'update', rulesetIndex: 12, ruleId: bundledUpdateRange(12).max });
    const ses = (id: number) => ownerOf('_session', id).kind;
    expect(ses(SESSION.TAB_OVERRIDES.min)).toBe('tab');
    expect(ses(SESSION.DOCTOR.min)).toBe('doctor');
    expect(ses(SESSION.STRICT_PROCEED.min)).toBe('proceed');
    expect(ses(99_999)).toBe('unknown');
  });
});

describe('source maps', () => {
  const merged = ['easylist\t10\t||a.example^', 'easylist\t11\t||b.example^', 'peter-lowe\t3\t||c.example^'].join(MAP_SEP);

  it('parses a merged rule and picks the filter for the request', () => {
    const s = parseMapLine(merged);
    expect(s.map((x) => x.line)).toEqual([10, 11, 3]);
    expect(pickSources(s, 'https://cdn.b.example/x.js')[0]).toEqual({ list: 'easylist', line: 11, text: '||b.example^' });
    expect(pickSources(s, 'https://c.example/')[0]!.list).toBe('peter-lowe');
    // No filter covers the host: the order is kept.
    expect(pickSources(s, 'https://other.example/')[0]!.line).toBe(10);
  });

  it('falls back to domain= for rules merged by page', () => {
    const s = parseMapLine(['l\t1\t/ads/*$domain=one.example', 'l\t2\t/ads/*$domain=two.example|~x.two.example'].join(MAP_SEP));
    expect(pickSources(s, 'https://cdn.example/ads/1.js', 'https://www.two.example/')[0]!.line).toBe(2);
  });

  it('finds the host a filter is anchored to', () => {
    expect(filterHost('||ads.example^$script')).toBe('ads.example');
    expect(filterHost('@@||ok.example/path')).toBe('ok.example');
    expect(filterHost('|https://x.example/a')).toBe('x.example');
    expect(filterHost('/banner/*')).toBeUndefined();
    expect(filterHost('||*.example^')).toBeUndefined();
  });

  it('builds the analyzer text without the disabled rules', () => {
    expect(filtersOfMap([merged, 'core\t5\t/x/', 'core\t6\t/y/'], new Set([2]))).toEqual(['||a.example^', '||b.example^', '||c.example^', '/y/']);
  });

  it('says whether a rule could have matched a URL', () => {
    const s = parseMapLine(merged);
    expect(plausibleFor(s, 'https://a.example/')).toBe(true);
    expect(plausibleFor(s, 'https://z.example/')).toBe(false);
    expect(plausibleFor(parseMapLine('l\t1\t/ads/'), 'https://z.example/')).toBe(true);
    expect(plausibleFor([], 'https://z.example/')).toBe(true);
  });
});

describe('pairMatches (tier 2)', () => {
  const req = (key: string, t: number, outcome = 'blocked', tabId = 1) => ({ key, tabId, t, url: `https://${key}.example/`, outcome });

  it('pairs by tab and nearest time, preferring rules that fit', () => {
    const matches = [
      { ruleset: 'core', ruleId: 1, tabId: 1, timeStamp: 1_000 },
      { ruleset: 'core', ruleId: 2, tabId: 1, timeStamp: 1_010 },
      { ruleset: 'core', ruleId: 3, tabId: 2, timeStamp: 1_000 },
    ];
    const requests = [req('a', 1_001), req('b', 1_009), req('c', 1_000, 'blocked', 3)];
    // Rule 2 is for b only (say its filter is ||b.example^).
    const fits = (m: { ruleId: number }, r: { key: string }) => (m.ruleId === 2 ? (r.key === 'b' ? 0 : -1) : 1);
    const p = pairMatches(matches, requests, fits);
    expect(p.get('a')?.ruleId).toBe(1);
    expect(p.get('b')?.ruleId).toBe(2);
    expect(p.has('c')).toBe(false);
  });

  it('leaves requests that already have an answer, and ignores old matches', () => {
    const p = pairMatches([{ ruleset: 'core', ruleId: 1, tabId: 1, timeStamp: 1_000 }], [req('a', 1_000), req('b', 9_000)], () => 0, new Set(['a']));
    expect(p.size).toBe(0);
  });
});

describe('compileFirewallWithSources', () => {
  it('names the firewall rules behind every DNR rule, and matches compileFirewall', () => {
    const { rules } = parseRules('* ads.example * block\nsite.example * 3p-script block\nsite.example ads.example * noop\n* * inline-script block');
    const out = compileFirewallWithSources(rules);
    expect(out.rules).toEqual(compileFirewall(rules));
    expect(out.sources).toHaveLength(out.rules.length);
    const blockAds = out.rules.findIndex((r) => r.condition.requestDomains?.includes('ads.example') && r.action.type === 'block');
    expect(out.sources[blockAds]).toEqual(['* ads.example * block']);
    const csp = out.rules.findIndex((r) => r.action.type === 'modifyHeaders');
    expect(out.sources[csp]).toEqual(['* * inline-script block']);
    for (const s of out.sources) expect(s.length).toBeGreaterThan(0);
  });
});

describe('journal helpers', () => {
  const ORIGIN = 'chrome-extension://abc';
  it('makes entries from webRequest details, without the extension\'s own requests', () => {
    expect(entryOf({ url: 'https://a.example/x.js', type: 'script', method: 'GET', tabId: 4, initiator: 'https://site.example', timeStamp: 5 }, 'blocked', ORIGIN)).toEqual({
      t: 5,
      url: 'https://a.example/x.js',
      page: 'https://site.example',
      type: 'script',
      method: 'GET',
      tabId: 4,
      outcome: 'blocked',
    });
    expect(entryOf({ url: 'https://site.example/', type: 'main_frame', tabId: 4, timeStamp: 1 }, 'allowed', ORIGIN)?.page).toBe('https://site.example/');
    expect(entryOf({ url: 'https://lists.example/l.txt', type: 'xmlhttprequest', tabId: -1, initiator: ORIGIN, timeStamp: 1 }, 'allowed', ORIGIN)).toBeUndefined();
    expect(entryOf({ url: 'data:text/plain,x', type: 'other', tabId: 1, timeStamp: 1 }, 'allowed', ORIGIN)).toBeUndefined();
    expect(errorOutcome('net::ERR_BLOCKED_BY_CLIENT')).toBe('blocked');
    expect(errorOutcome('net::ERR_NAME_NOT_RESOLVED')).toBe('failed');
  });

  it('finds the requests of the page now open in a tab', () => {
    const e = (t: number, type: string, tabId = 1): JournalEntry => ({ t, url: `https://h${t}.example/`, page: '', type, tabId, outcome: 'allowed' });
    const all = [e(1, 'main_frame'), e(2, 'image'), e(3, 'main_frame'), e(4, 'script'), e(5, 'image', 2)];
    expect(pageEntries(all, 1).map((x) => x.t)).toEqual([3, 4]);
    expect(pageEntries(all, 2).map((x) => x.t)).toEqual([5]);
  });
});
