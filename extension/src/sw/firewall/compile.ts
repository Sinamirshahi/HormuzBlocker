// The firewall compiler (DESIGN.md section 7, "Compiling to DNR", decision
// D9): rules to dynamic DNR rules. A block or allow rule becomes one rule at
// its class's priority; a noop rule emits nothing itself but is cut out of
// every lower-precedence rule it overlaps, so those rules do not apply where
// the noop says "let the lists decide". Regions are boxes over the top site,
// the destination, the party (relative to the top site) and the request
// types; subtracting a box leaves at most four pieces.

import { DYNAMIC } from '../../shared/ids.ts';
import { DYNAMIC_RESERVATIONS } from '../../shared/budgets.ts';
import { formatRule, parseType, type FwRule, type Kind, type Party } from './model.ts';
import { site } from './reference.ts';

type Rule = chrome.declarativeNetRequest.Rule;
type RT = chrome.declarativeNetRequest.ResourceType;

/** Every request type a rule without resourceTypes matches (all but main_frame). */
export const ALL_TYPES: readonly RT[] = [
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
] as RT[];

export const KIND_TYPES: Record<Exclude<Kind, 'any' | 'inline-script'>, RT[]> = {
  script: ['script' as RT],
  frame: ['sub_frame' as RT],
  image: ['image' as RT],
  media: ['media' as RT],
  font: ['font' as RT],
  css: ['stylesheet' as RT],
  xhr: ['xmlhttprequest' as RT, 'websocket' as RT],
};

interface Axis {
  /** "*" or a hostname (and its subdomains). */
  inc: string;
  /** Hostnames (and subdomains) left out. */
  exc: string[];
}

interface Piece {
  top: Axis;
  dest: Axis;
  party: Party;
  types: 'any' | RT[];
  priority: number;
  action: 'block' | 'allow';
}

const under = (h: string, d: string) => d === '*' || h === d || h.endsWith(`.${d}`);
const labels = (h: string) => (h === '*' ? 0 : Math.min(15, h.split('.').length));

/** The priority of a rule's class (section 7): more specific always wins, as in decide(). */
export function priorityOf(r: FwRule): number {
  const t = parseType(r.type)!;
  const s = labels(r.scope);
  if (r.dest !== '*') return 2000 + 32 * labels(r.dest) + s;
  if (t.party !== 'any' && t.kind !== 'any') return 1600 + s;
  if (t.party !== 'any') return 1400 + s;
  if (t.kind !== 'any') return 1200 + s;
  return 1000 + s;
}

function intersect(a: Axis, h: string): Axis | null {
  let inc: string;
  if (h === '*') inc = a.inc;
  else if (a.inc === '*' || under(h, a.inc)) inc = h;
  else if (under(a.inc, h)) inc = a.inc;
  else return null;
  if (inc !== '*' && a.exc.some((x) => under(inc, x))) return null;
  return { inc, exc: a.exc.filter((x) => inc === '*' || under(x, inc)) };
}

function exclude(a: Axis, h: string): Axis | null {
  if (h === '*' || (a.inc !== '*' && under(a.inc, h))) return null;
  if (a.inc !== '*' && !under(h, a.inc)) return a;
  if (a.exc.some((x) => under(h, x))) return a;
  return { inc: a.inc, exc: [...a.exc.filter((x) => !under(x, h)), h].sort() };
}

const typesOf = (kind: Kind): 'any' | RT[] => (kind === 'any' ? 'any' : KIND_TYPES[kind as keyof typeof KIND_TYPES]);
const typeSet = (t: 'any' | RT[]): RT[] => (t === 'any' ? [...ALL_TYPES] : t);

function regionOf(r: FwRule): Omit<Piece, 'priority' | 'action'> {
  const t = parseType(r.type)!;
  return { top: { inc: r.scope, exc: [] }, dest: { inc: r.dest, exc: [] }, party: t.party, types: typesOf(t.kind) };
}

/** R minus N: the parts of R where N does not apply. */
function subtract(r: Piece, n: Omit<Piece, 'priority' | 'action'>): Piece[] {
  const tIn = intersect(r.top, n.top.inc);
  const dIn = intersect(r.dest, n.dest.inc);
  const partyOk = r.party === 'any' || n.party === 'any' || r.party === n.party;
  const common = typeSet(r.types).filter((x) => typeSet(n.types).includes(x));
  if (!tIn || !dIn || !partyOk || common.length === 0) return [r];
  const out: Piece[] = [];
  const outside = exclude(r.top, n.top.inc);
  if (outside) out.push({ ...r, top: outside });
  if (n.dest.inc !== '*') {
    const d = exclude(r.dest, n.dest.inc);
    if (d) out.push({ ...r, top: tIn, dest: d });
  }
  if (n.party !== 'any' && r.party === 'any') out.push({ ...r, top: tIn, dest: dIn, party: n.party === '1p' ? '3p' : '1p' });
  const pIn: Party = r.party === 'any' ? n.party : r.party;
  if (n.types !== 'any') {
    const rest = typeSet(r.types).filter((x) => !n.types.includes(x));
    if (rest.length) out.push({ ...r, top: tIn, dest: dIn, party: pIn, types: rest });
  }
  return out;
}

function toRule(p: Piece, id: number): Rule {
  const c: chrome.declarativeNetRequest.RuleCondition = {};
  if (p.top.inc !== '*') c.topDomains = [p.top.inc];
  if (p.top.exc.length) c.excludedTopDomains = [...p.top.exc];
  const req = p.dest.inc !== '*' ? [p.dest.inc] : [];
  const reqEx = [...p.dest.exc];
  if (p.party !== 'any') {
    if (p.top.inc !== '*') (p.party === '1p' ? req : reqEx).push(site(p.top.inc));
    else c.domainType = (p.party === '1p' ? 'firstParty' : 'thirdParty') as chrome.declarativeNetRequest.DomainType;
  }
  if (req.length) c.requestDomains = [...new Set(req)];
  if (reqEx.length) c.excludedRequestDomains = [...new Set(reqEx)].sort();
  if (p.types !== 'any') c.resourceTypes = [...p.types].sort();
  return { id, priority: p.priority, action: { type: p.action as chrome.declarativeNetRequest.RuleActionType }, condition: c };
}

/** `script-src` without 'unsafe-inline', as uBO's inline-script switch. */
export const INLINE_SCRIPT_CSP = "script-src 'unsafe-eval' * blob: data:";

/** inline-script block rules: a CSP on documents, minus more specific inline-script noop or allow. */
function inlineRules(rules: readonly FwRule[]): (Omit<Rule, 'id'> & { src: string })[] {
  const inline = rules.filter((r) => r.type === 'inline-script');
  const out: (Omit<Rule, 'id'> & { src: string })[] = [];
  for (const r of inline.filter((x) => x.action === 'block')) {
    const carve = inline.filter((x) => x.action !== 'block' && x.scope !== r.scope && under(x.scope, r.scope)).map((x) => x.scope);
    const action = { type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType, responseHeaders: [{ header: 'content-security-policy', operation: 'append' as chrome.declarativeNetRequest.HeaderOperation, value: INLINE_SCRIPT_CSP }] };
    const priority = priorityOf(r);
    const src = formatRule(r);
    out.push({
      priority,
      action,
      condition: { resourceTypes: ['main_frame' as RT], ...(r.scope !== '*' ? { requestDomains: [r.scope] } : {}), ...(carve.length ? { excludedRequestDomains: carve } : {}) },
      src,
    });
    out.push({
      priority,
      action,
      condition: { resourceTypes: ['sub_frame' as RT], ...(r.scope !== '*' ? { topDomains: [r.scope] } : {}), ...(carve.length ? { excludedTopDomains: carve } : {}) },
      src,
    });
  }
  return out;
}

export class FirewallOverBudget extends Error {
  constructor(n: number) {
    super(`the firewall needs ${n} rules; it may use ${DYNAMIC_RESERVATIONS.FIREWALL}`);
  }
}

/** The DNR rules for an effective rule set, ids from 10,000, in a deterministic order. */
export function compileFirewall(rules: readonly FwRule[]): Rule[] {
  return compileFirewallWithSources(rules).rules;
}

/**
 * The same, with the firewall rules (as text) each DNR rule came from, for the
 * logger (section 9): `sources[i]` belongs to `rules[i]`.
 */
export function compileFirewallWithSources(rules: readonly FwRule[]): { rules: Rule[]; sources: string[][] } {
  const ok = rules.filter((r) => parseType(r.type));
  const plain = ok.filter((r) => r.type !== 'inline-script');
  const noops = plain.filter((r) => r.action === 'noop').map((r) => ({ region: regionOf(r), priority: priorityOf(r) }));
  const all: (Omit<Rule, 'id'> & { src: string })[] = [];
  for (const r of plain) {
    if (r.action === 'noop') continue;
    const priority = priorityOf(r);
    let ps: Piece[] = [{ ...regionOf(r), priority, action: r.action }];
    for (const n of noops) if (n.priority > priority) ps = ps.flatMap((p) => subtract(p, n.region));
    const src = formatRule(r);
    for (const p of ps) all.push({ ...toRule(p, 0), src });
  }
  all.push(...inlineRules(ok));
  const key = (r: Omit<Rule, 'id'>) => JSON.stringify([r.priority, r.action, r.condition]);
  const merged = new Map<string, { rule: Omit<Rule, 'id'>; sources: string[] }>();
  for (const { src, ...rule } of all) {
    const k = key(rule);
    const m = merged.get(k);
    if (m) {
      if (!m.sources.includes(src)) m.sources.push(src);
    } else merged.set(k, { rule, sources: [src] });
  }
  const unique = [...merged.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
  if (unique.length > DYNAMIC_RESERVATIONS.FIREWALL) throw new FirewallOverBudget(unique.length);
  return {
    rules: unique.map((u, i) => ({ ...u.rule, id: DYNAMIC.FIREWALL.min + i }) as Rule),
    sources: unique.map((u) => u.sources),
  };
}
