// The firewall's reference semantics (DESIGN.md section 7, "Evaluation"):
// uBlock Origin's order. The compiler's property test checks the compiled
// DNR rules against this, and the popup colours its matrix with it.

import { getDomain } from 'tldts';
import { parseType, type Action, type FwRule, type Kind, type Party } from './model.ts';

/** host, its parent domains, then (with withStar) "*". */
export function ancestors(host: string, withStar: boolean): string[] {
  const out = [host];
  for (let i = host.indexOf('.'); i !== -1; i = host.indexOf('.', i + 1)) out.push(host.slice(i + 1));
  if (withStar) out.push('*');
  return out;
}

export function site(host: string): string {
  return getDomain(host, { allowPrivateDomains: false }) ?? host;
}

export function partyOf(topHost: string, reqHost: string): '1p' | '3p' {
  return site(topHost) === site(reqHost) ? '1p' : '3p';
}

export type Decision = Action | 'none';

/** decide(): the action of the first rule uBO's order consults, or none. noop also means "no opinion". */
export function decide(rules: readonly FwRule[], topHost: string, reqHost: string, kind: Exclude<Kind, 'any'>): Decision {
  const table = new Map<string, Action>();
  for (const r of rules) {
    const t = parseType(r.type);
    if (t) table.set(`${r.scope} ${r.dest} ${t.party} ${t.kind}`, r.action);
  }
  const look = (s: string, d: string, p: Party, k: Kind) => table.get(`${s} ${d} ${p} ${k}`);
  const scopes = ancestors(topHost, true);
  for (const d of ancestors(reqHost, false)) {
    for (const s of scopes) {
      const a = look(s, d, 'any', 'any');
      if (a) return a;
    }
  }
  const party = partyOf(topHost, reqHost);
  for (const [p, k] of [
    [party, kind],
    [party, 'any'],
    ['any', kind],
    ['any', 'any'],
  ] as [Party, Kind][]) {
    for (const s of scopes) {
      const a = look(s, '*', p, k);
      if (a) return a;
    }
  }
  return 'none';
}
