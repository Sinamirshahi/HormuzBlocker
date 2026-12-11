// The Breakage Doctor's bisection and probes (DESIGN.md section 10).
import { describe, expect, it } from 'vitest';
import { answer, doctorCosmetic, doctorSessionRules, doctorSites, entryText, exceptionFor, patternMatches, running, startState, type DoctorState, type Suspect } from '../../src/shared/doctor.ts';
import { SESSION } from '../../src/shared/ids.ts';

const rule = (i: number): Suspect => ({ kind: 'rule', ruleset: 'core', ruleId: i, action: 'block', condition: { requestDomains: [`b${i}.example`] } });

/** Runs the Doctor against a page that breaks exactly when one of `culprits` is in force. */
function simulate(n: number, culprits: number[], selfBroken = false): { state: DoctorState; reloads: number } {
  let s = startState(7, 'https://site.example/page', Array.from({ length: n }, (_, i) => rule(i)));
  let reloads = 0;
  while (running(s)) {
    reloads++;
    const off = s.phase === 'all-off' ? new Set(s.candidates) : new Set(s.probe);
    const works = !selfBroken && culprits.every((c) => off.has(c));
    s = answer(s, works);
    if (reloads > 50) throw new Error('no end');
  }
  return { state: s, reloads };
}

describe('bisection', () => {
  it('finds the one culprit among n in at most 1 + ceil(log2 n) + 1 reloads, for every position', () => {
    for (let n = 1; n <= 64; n++) {
      for (let c = 0; c < n; c++) {
        const { state, reloads } = simulate(n, [c]);
        expect(state.phase).toBe('found');
        expect(state.culprit).toBe(c);
        expect(reloads).toBeLessThanOrEqual(1 + Math.ceil(Math.log2(n)) + 1);
      }
    }
  });

  it('needs at most 7 reloads for 30 suspects (the acceptance case), and for 32', () => {
    for (const n of [30, 32]) for (let c = 0; c < n; c++) expect(simulate(n, [c]).reloads).toBeLessThanOrEqual(7);
  });

  it('says it is not the blocker after step 1', () => {
    const { state, reloads } = simulate(30, [3], true);
    expect(state.phase).toBe('not-us');
    expect(reloads).toBe(1);
  });

  it('ends unclear when two rules break the page together, or nothing was collected', () => {
    expect(simulate(16, [2, 13]).state.phase).toBe('unclear');
    const s = answer(startState(1, 'https://a.example/', []), true);
    expect(s.phase).toBe('unclear');
  });
});

describe('probes', () => {
  const cosmetic: Suspect = { kind: 'cosmetic', entry: '#app', sources: ['user'] };
  const base = startState(5, 'https://shop.example/x', [{ kind: 'scriptlets' }, cosmetic, rule(1), rule(2)]);

  it('all off: one allow for every request of the tab, and the host\'s content layers off', () => {
    const rules = doctorSessionRules([base]);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ id: SESSION.DOCTOR.min, priority: 9000, action: { type: 'allow' }, condition: { tabIds: [5] } });
    expect(rules[0]!.condition.resourceTypes).toContain('main_frame');
    expect(doctorSites({ 'shop.example': { network: true } }, [base])['shop.example']).toEqual({ network: true, cosmetic: false, generic: false, scriptlets: false });
    expect(doctorCosmetic([base])).toEqual([['shop.example', { off: ['all'] }]]);
  });

  it('bisecting: neutralised rules become allow copies for the tab, cosmetic entries exceptions for the host', () => {
    const s: DoctorState = { ...base, phase: 'bisect', probe: [0, 1, 3] };
    const rules = doctorSessionRules([s]);
    expect(rules).toEqual([{ id: SESSION.DOCTOR.min, priority: 9000, action: { type: 'allow' }, condition: { requestDomains: ['b2.example'], tabIds: [5] } }]);
    expect(doctorSites({}, [s])).toEqual({ 'shop.example': { scriptlets: false } });
    expect(doctorCosmetic([s])).toEqual([['shop.example', { x: ['#app'] }]]);
  });

  it('a finished session leaves nothing', () => {
    const done: DoctorState = { ...base, phase: 'found', culprit: 2, probe: [] };
    expect(doctorSessionRules([done])).toEqual([]);
    expect(doctorSites({}, [done])).toEqual({});
    expect(doctorCosmetic([done])).toEqual([]);
  });
});

describe('fixes', () => {
  it('turns a network filter into its exception on this site', () => {
    expect(exceptionFor('||b17.example^', 'site.example')).toBe('@@||b17.example^$domain=site.example');
    expect(exceptionFor('||x.example/a.js$script,domain=a.example|b.example,important', 'a.example')).toBe('@@||x.example/a.js$script,domain=a.example');
    expect(exceptionFor('||x.example^$script,redirect=noop.js', 's.example')).toBe('@@||x.example^$script,domain=s.example');
    expect(exceptionFor('/ads[0-9]$/$image', 's.example')).toBe('@@/ads[0-9]$/$image,domain=s.example');
  });

  it('writes cosmetic entries back as filter text', () => {
    expect(entryText('#app')).toBe('#app');
    expect(entryText({ s: '.a:has-text(x)', p: 1 })).toBe('.a:has-text(x)');
    expect(entryText({ s: '.b', a: { type: 'style', declarations: 'opacity: 0' } })).toBe('.b:style(opacity: 0)');
  });

  it('matches match patterns as the browser does', () => {
    expect(patternMatches('*://*.example.com/*', 'https://www.example.com/a?b')).toBe(true);
    expect(patternMatches('*://*.example.com/*', 'https://example.com/')).toBe(true);
    expect(patternMatches('*://*.example.com/*', 'https://notexample.com/')).toBe(false);
    expect(patternMatches('https://a.example/x*', 'http://a.example/x')).toBe(false);
    expect(patternMatches('<all_urls>', 'http://a.example/')).toBe(true);
  });
});
