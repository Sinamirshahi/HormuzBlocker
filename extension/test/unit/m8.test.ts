// M8: privacy switches, schedules, configuration as text, managed settings (DESIGN.md section 11).
import { describe, expect, it } from 'vitest';
import { diffPlan, exportConfig, merged, parseImport, type Current, type ImportPlan } from '../../src/shared/configText.ts';
import { SYSTEM_RULES } from '../../src/shared/ids.ts';
import { managedSettings, managedSites } from '../../src/shared/managed.ts';
import { inWindow, nextBoundary, scheduledProfile, type Schedule } from '../../src/shared/profiles.ts';
import { pausedRules } from '../../src/sw/pause.ts';
import { privacyRules, TRACKING_PARAMS } from '../../src/sw/privacy.ts';

describe('privacy rules', () => {
  it('are empty with every switch off, and stay in their id range', () => {
    expect(privacyRules(undefined)).toEqual([]);
    const all = privacyRules({ stripParams: true, gpc: true, blockPings: true });
    expect(all).toHaveLength(TRACKING_PARAMS.length * 2 + 2);
    expect(all.every((r) => r.id >= SYSTEM_RULES.PRIVACY.min && r.id <= SYSTEM_RULES.PRIVACY.max)).toBe(true);
  });

  it('strip rules require the parameter, so they never match their own output', () => {
    for (const r of privacyRules({ stripParams: true })) {
      const name = r.action.redirect!.transform!.queryTransform!.removeParams![0]!;
      expect([`?${name}=`, `&${name}=`]).toContain(r.condition.urlFilter);
      expect(r.condition.isUrlFilterCaseSensitive).toBe(true);
    }
  });

  it('GPC covers navigations; pings and CSP reports are blocked', () => {
    const [gpc] = privacyRules({ gpc: true });
    expect(gpc!.action.requestHeaders).toEqual([{ header: 'Sec-GPC', operation: 'set', value: '1' }]);
    expect(gpc!.condition.resourceTypes).toContain('main_frame');
    expect(privacyRules({ blockPings: true })[0]!.condition.resourceTypes).toEqual(['ping', 'csp_report']);
  });

  it('pausing a tab allows everything in it', () => {
    expect(pausedRules([9, 4, 9])).toMatchObject([
      { id: 1, priority: 9000, action: { type: 'allow' }, condition: { tabIds: [4] } },
      { id: 2, condition: { tabIds: [9] } },
    ]);
  });
});

describe('schedules', () => {
  const work: Schedule = { id: 'w', profile: 'focus', days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00' };
  const night: Schedule = { id: 'n', profile: 'night', days: [5], from: '22:00', to: '06:30' };
  const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi);

  it('knows whether a window is open, also past midnight', () => {
    // 2026-12-11 is a Friday.
    expect(inWindow(work, at(2026, 12, 11, 9))).toBe(true);
    expect(inWindow(work, at(2026, 12, 11, 17))).toBe(false);
    expect(inWindow(work, at(2026, 12, 12, 10))).toBe(false);
    expect(inWindow(night, at(2026, 12, 11, 23))).toBe(true);
    // Saturday 05:00 still belongs to Friday's night.
    expect(inWindow(night, at(2026, 12, 12, 5))).toBe(true);
    expect(inWindow(night, at(2026, 12, 13, 5))).toBe(false);
  });

  it('picks the open window\'s profile, else the one for outside', () => {
    const sch = { items: [work, night], otherwise: 'normal' };
    expect(scheduledProfile(sch, at(2026, 12, 11, 12))).toBe('focus');
    expect(scheduledProfile(sch, at(2026, 12, 11, 20))).toBe('normal');
    expect(scheduledProfile({ items: [work] }, at(2026, 12, 11, 20))).toBeUndefined();
  });

  it('finds the next boundary, with seconds', () => {
    expect(nextBoundary({ items: [work] }, at(2026, 12, 11, 12).getTime())).toBe(at(2026, 12, 11, 17).getTime());
    expect(nextBoundary({ items: [work] }, at(2026, 12, 11, 18).getTime())).toBe(at(2026, 12, 12, 9).getTime());
    const s: Schedule = { ...work, from: '12:00:30', to: '12:01:00' };
    expect(nextBoundary({ items: [s] }, at(2026, 12, 11, 12).getTime())).toBe(at(2026, 12, 11, 12).getTime() + 30_000);
    expect(nextBoundary({ items: [] }, Date.now())).toBeUndefined();
  });
});

describe('configuration as text', () => {
  const cur: Current = {
    settings: { schemaVersion: 1, mode: 'complete', privacy: { gpc: true } },
    sites: { 'trusted.example': { network: false } },
    firewall: [{ scope: '*', dest: 'ads.example', type: '*', action: 'block' }],
    userFilters: '||a.example^\n',
    subscriptions: [{ url: 'https://lists.example/l.txt', slot: 3, enabled: true, trusted: false, added: 1 }],
    profiles: [{ id: 'p1', name: 'Focus', mode: 'basic', firewall: ['* * 3p-script block'] }],
    schedules: { items: [{ id: 's1', profile: 'p1', days: [1], from: '09:00', to: '17:00' }], otherwise: 'p1' },
  };

  it('round-trips: export, then import, changes nothing', () => {
    const text = JSON.stringify(exportConfig(cur, '0.1.0'));
    const plan = parseImport(text) as ImportPlan;
    expect(plan.skipped).toEqual([]);
    expect(diffPlan(cur, plan)).toEqual([]);
    const next = merged(cur, plan);
    expect(next.settings).toEqual(cur.settings);
    expect(next.firewall).toEqual(cur.firewall);
    expect(next.subscriptions.map((s) => s.url)).toEqual(['https://lists.example/l.txt']);
  });

  it('checks what it reads, and says what it left out', () => {
    const plan = parseImport(
      JSON.stringify({
        format: 'hormuzblocker-config',
        version: 1,
        settings: { mode: 'loud', blockade: 'yes', evil: 1, privacy: { gpc: true, x: 1 } },
        sites: { 'ok.example': { network: false, junk: 2 }, 'bad host': {} },
        firewall: ['* ads.example * block', 'nonsense'],
        userFilters: 3,
        subscriptions: [{ url: 'javascript:alert(1)' }, { url: 'https://l.example/a.txt', trusted: true }],
        profiles: [{ id: 'x' }],
        schedules: { items: [{ id: 's', profile: 'missing', days: [1], from: '9', to: '10:00' }] },
      }),
    ) as ImportPlan;
    expect(plan.settings).toEqual({ schemaVersion: 1, privacy: { gpc: true } });
    expect(plan.sites).toEqual({ 'ok.example': { network: false } });
    expect(plan.firewall).toHaveLength(1);
    expect(plan.userFilters).toBe('');
    expect(plan.subscriptions).toMatchObject([{ url: 'https://l.example/a.txt', slot: 0, trusted: true }]);
    expect(plan.profiles).toEqual([]);
    expect(plan.schedules).toEqual({ items: [] });
    expect(plan.skipped.map((s) => s.what)).toEqual(expect.arrayContaining(['settings.evil', 'sites.bad host', 'nonsense', 'subscription', 'profile', 'schedule']));
    expect(parseImport('{"format":"hormuzblocker-config","version":99}')).toEqual({ error: 'newer-version' });
    expect(parseImport('not json')).toEqual({ error: 'not-json' });
    expect(parseImport('{"a":1}')).toEqual({ error: 'not-a-config' });
  });

  it('reads a uBO backup: My filters added, My rules over the same cells, trusted sites', () => {
    const ubo = {
      timeStamp: 1,
      version: '1.60.0',
      userFilters: 'example.com##.ad\n||tracker.example^',
      dynamicFilteringString: 'no-large-media: behind-the-scene false\n* ads.example * allow\nexample.com * 3p-frame block\nbehind-the-scene * * noop',
      whitelist: ['chrome-extension-scheme', 'trusted.example', 'new.example'],
    };
    const plan = parseImport(JSON.stringify(ubo)) as ImportPlan;
    expect(plan.source).toBe('ubo');
    const next = merged(cur, plan);
    expect(next.userFilters).toBe('||a.example^\n! Imported from a uBlock Origin backup\nexample.com##.ad\n||tracker.example^\n');
    expect(next.firewall).toEqual([
      { scope: '*', dest: 'ads.example', type: '*', action: 'allow' },
      { scope: 'example.com', dest: '*', type: '3p-frame', action: 'block' },
    ]);
    expect(next.sites['new.example']).toEqual({ network: false });
    expect(plan.skipped.map((s) => s.what)).toEqual(expect.arrayContaining(['chrome-extension-scheme']));
    expect(diffPlan(cur, plan).map((c) => c.section)).toEqual(['sites', 'firewall', 'userFilters']);
  });
});

describe('managed settings', () => {
  it('lays the administrator\'s values over the user\'s', () => {
    expect(managedSettings({ schemaVersion: 1, enabledRulesets: ['a'], privacy: { gpc: false, blockPings: true } }, { enabledRulesets: ['core'], privacy: { gpc: true } })).toEqual({
      schemaVersion: 1,
      enabledRulesets: ['core'],
      privacy: { gpc: true, blockPings: true },
    });
    expect(managedSites({ 'a.example': { cosmetic: false } }, { trustedSites: ['A.example', 'bad host'] })).toEqual({ 'a.example': { cosmetic: false, network: false } });
    expect(managedSettings({ schemaVersion: 1 }, {})).toEqual({ schemaVersion: 1 });
  });
});
