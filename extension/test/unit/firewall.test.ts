// DESIGN.md section 7: the property test that defines the firewall compiler's
// correctness. Random rule sets and random requests (initiator = top site,
// where domainType and the top-relative party agree): evaluating the compiled
// DNR rules must give decide()'s answer, noop counting as "no opinion".
import { describe, expect, it } from 'vitest';
import { compileFirewall, KIND_TYPES } from '../../src/sw/firewall/compile.ts';
import { evaluate } from '../../src/sw/firewall/dnrEval.ts';
import { effective, parseRules, type FwRule } from '../../src/sw/firewall/model.ts';
import { decide } from '../../src/sw/firewall/reference.ts';

/** Small seeded PRNG (mulberry32), so a failure can be reproduced. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOSTS = ['a.com', 'www.a.com', 'x.a.com', 'b.com', 'cdn.b.com', 'c.org', 'ads.c.org', 'd.net'];
const TYPES = ['*', '1p', '3p', 'script', '1p-script', '3p-script', 'image', '3p-image', 'frame', '3p-frame', 'css', 'xhr', '1p-xhr', 'font', 'media'];
const ACTIONS = ['block', 'allow', 'noop'] as const;
const KINDS = ['script', 'frame', 'image', 'css', 'xhr', 'font', 'media'] as const;

function randomRules(r: () => number): FwRule[] {
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const n = 1 + Math.floor(r() * 8);
  const out: FwRule[] = [];
  for (let i = 0; i < n; i++) {
    const scope = r() < 0.4 ? '*' : pick(HOSTS);
    const destRule = r() < 0.3;
    out.push({ scope, dest: destRule ? pick(HOSTS) : '*', type: destRule ? '*' : pick(TYPES), action: pick(ACTIONS) });
  }
  return effective(out, []);
}

describe('firewall compiler (DESIGN.md section 7)', () => {
  it('compiled DNR rules agree with decide() on 10,000 random cases', () => {
    const r = rng(20261211);
    let cases = 0;
    for (let set = 0; set < 500; set++) {
      const rules = randomRules(r);
      const dnr = compileFirewall(rules);
      for (let q = 0; q < 20; q++) {
        const top = HOSTS[Math.floor(r() * HOSTS.length)]!;
        const req = HOSTS[Math.floor(r() * HOSTS.length)]!;
        const kind = KINDS[Math.floor(r() * KINDS.length)]!;
        const type = KIND_TYPES[kind][Math.floor(r() * KIND_TYPES[kind].length)]!;
        const want = decide(rules, top, req, kind);
        const got = evaluate(dnr, { top, req, type });
        const expected = want === 'noop' ? 'none' : want;
        if (got !== expected) {
          throw new Error(`rules:\n${rules.map((x) => `${x.scope} ${x.dest} ${x.type} ${x.action}`).join('\n')}\nrequest: top=${top} req=${req} kind=${kind} (${type})\ndecide: ${want}, compiled: ${got}\n${JSON.stringify(dnr, null, 1)}`);
        }
        cases++;
      }
    }
    expect(cases).toBe(10_000);
  });

  it('a request type no kind names (ping) is decided by the "any" rules only', () => {
    const rules = parseRules('* * 3p block\n* * 3p-script noop\n').rules;
    const dnr = compileFirewall(rules);
    expect(evaluate(dnr, { top: 'a.com', req: 'b.com', type: 'ping' })).toBe('block');
    expect(evaluate(dnr, { top: 'a.com', req: 'b.com', type: 'script' })).toBe('none');
  });

  it('parses uBO "My rules", reporting what it cannot take', () => {
    const text = [
      'no-csp-reports: * true',
      'behind-the-scene * * noop',
      'behind-the-scene * inline-script noop',
      '* * 3p-script block',
      '* * 3p-frame block',
      'example.com * 3p noop',
      'example.com cdn.example.net * allow',
      '* * image block',
      '* * inline-script block',
      '* * 1p-script noop',
      '* * * noop',
    ].join('\n');
    const { rules, skipped } = parseRules(text);
    expect(rules.map((x) => x.type)).toEqual(['3p-script', '3p-frame', '3p', '*', 'image', 'inline-script', '1p-script', '*']);
    expect(skipped.map((s) => s.reason)).toEqual(['switch', 'behind-the-scene', 'behind-the-scene']);
  });

  it('inline-script block becomes a CSP on documents, minus more specific inline-script noops', () => {
    const dnr = compileFirewall(parseRules('* * inline-script block\nok.com * inline-script noop\n').rules);
    expect(dnr.map((x) => [x.action.type, x.condition.resourceTypes, x.condition.excludedRequestDomains ?? x.condition.excludedTopDomains])).toEqual([
      ['modifyHeaders', ['main_frame'], ['ok.com']],
      ['modifyHeaders', ['sub_frame'], ['ok.com']],
    ]);
  });
});
