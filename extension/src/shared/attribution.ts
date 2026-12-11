// Attribution (DESIGN.md section 9): from a matched rule (ruleset id and rule
// id) to the filter, list and line it came from. Pure functions; the logger's
// resolver (ui/logger/resolve.ts) does the loading.
//
// Static rules: rulesets/map/<id>.txt.gz, line N = rule N. Dynamic and
// session rules: the id range names the owner (shared/ids.ts). A merged
// rule's map line holds several filters, separated by U+001F.

import { DYNAMIC, SESSION, SYSTEM_RULES, inRange } from './ids.ts';

export const MAP_SEP = '\u001f';

export interface MapSource {
  list: string;
  line: number;
  text: string;
}

export type Owner =
  | { kind: 'static'; ruleset: string; ruleId: number }
  | { kind: 'user'; ruleId: number }
  | { kind: 'subscription'; slot: number; ruleId: number }
  | { kind: 'update'; rulesetIndex: number; ruleId: number }
  | { kind: 'firewall'; ruleId: number }
  | { kind: 'site'; ruleId: number }
  | { kind: 'blockade'; ruleId: number }
  | { kind: 'list-fetch'; ruleId: number }
  | { kind: 'strict'; ruleId: number }
  | { kind: 'privacy'; ruleId: number }
  | { kind: 'tab'; ruleId: number }
  | { kind: 'doctor'; ruleId: number }
  | { kind: 'proceed'; ruleId: number }
  | { kind: 'unknown'; ruleset: string; ruleId: number };

export const DYNAMIC_RULESET = '_dynamic';
export const SESSION_RULESET = '_session';

/** Who owns a rule, from where the browser says it is and its id. */
export function ownerOf(ruleset: string, ruleId: number): Owner {
  if (ruleset === SESSION_RULESET) {
    if (inRange(ruleId, SESSION.TAB_OVERRIDES)) return { kind: 'tab', ruleId };
    if (inRange(ruleId, SESSION.DOCTOR)) return { kind: 'doctor', ruleId };
    if (inRange(ruleId, SESSION.STRICT_PROCEED)) return { kind: 'proceed', ruleId };
    return { kind: 'unknown', ruleset, ruleId };
  }
  if (ruleset !== DYNAMIC_RULESET) return { kind: 'static', ruleset, ruleId };
  if (inRange(ruleId, SYSTEM_RULES.BLOCKADE)) return { kind: 'blockade', ruleId };
  if (inRange(ruleId, SYSTEM_RULES.LIST_FETCH)) return { kind: 'list-fetch', ruleId };
  if (inRange(ruleId, SYSTEM_RULES.STRICT)) return { kind: 'strict', ruleId };
  if (inRange(ruleId, SYSTEM_RULES.PRIVACY)) return { kind: 'privacy', ruleId };
  if (inRange(ruleId, DYNAMIC.SITE_SWITCHES)) return { kind: 'site', ruleId };
  if (inRange(ruleId, DYNAMIC.FIREWALL)) return { kind: 'firewall', ruleId };
  if (inRange(ruleId, DYNAMIC.USER_FILTERS)) return { kind: 'user', ruleId };
  if (inRange(ruleId, DYNAMIC.SUBSCRIPTIONS)) return { kind: 'subscription', slot: Math.floor((ruleId - DYNAMIC.SUBSCRIPTIONS.min) / 50_000), ruleId };
  if (inRange(ruleId, DYNAMIC.BUNDLED_UPDATES)) return { kind: 'update', rulesetIndex: Math.floor((ruleId - DYNAMIC.BUNDLED_UPDATES.min) / 100_000), ruleId };
  return { kind: 'unknown', ruleset, ruleId };
}

/** The filters of one map line. */
export function parseMapLine(line: string | undefined): MapSource[] {
  if (!line) return [];
  return line
    .split(MAP_SEP)
    .filter(Boolean)
    .map((s) => {
      const [list = '', n = '0', ...rest] = s.split('\t');
      return { list, line: Number(n), text: rest.join('\t') };
    });
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function under(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** The hostname a network filter is anchored to (`||host^…`, `|https://host/…`), if any. */
export function filterHost(text: string): string | undefined {
  let t = text.startsWith('@@') ? text.slice(2) : text;
  const dollar = t.lastIndexOf('$');
  if (dollar > 0 && !t.startsWith('/')) t = t.slice(0, dollar);
  let m = /^\|\|([a-z0-9.\-_*]+)/i.exec(t);
  if (!m) m = /^\|[a-z][a-z0-9+.-]*:\/\/([a-z0-9.\-_]+)/i.exec(t);
  const h = m?.[1]?.toLowerCase();
  return h && !h.includes('*') ? h : undefined;
}

/** The `domain=` (or `from=`) hosts of a network filter, without the negated ones. */
function filterDomains(text: string): string[] {
  const dollar = text.lastIndexOf('$');
  if (dollar < 0) return [];
  for (const opt of text.slice(dollar + 1).split(',')) {
    const m = /^(?:domain|from)=(.*)$/.exec(opt);
    if (m) return m[1]!.split('|').filter((d) => d && !d.startsWith('~')).map((d) => d.toLowerCase());
  }
  return [];
}

/**
 * Orders a merged rule's filters: first those whose hostname covers the
 * request, then those whose `domain=` covers the page, then the rest. One
 * entry is returned unchanged.
 */
export function pickSources(sources: readonly MapSource[], url: string, page?: string): MapSource[] {
  if (sources.length < 2) return [...sources];
  const host = hostOf(url);
  const pageHost = page ? hostOf(page) : '';
  const score = (s: MapSource): number => {
    const h = filterHost(s.text);
    if (h && host && under(host, h)) return 0;
    const ds = filterDomains(s.text);
    if (ds.length && pageHost && ds.some((d) => under(pageHost, d))) return 1;
    return 2;
  };
  return [...sources].map((s, i) => ({ s, i, k: score(s) })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.s);
}

/** Whether a filter could have produced a match for this URL (for pairing tier-2 matches with requests). */
export function plausibleFor(sources: readonly MapSource[], url: string): boolean {
  const host = hostOf(url);
  return sources.length === 0 || sources.some((s) => {
    const h = filterHost(s.text);
    return !h || (host !== '' && under(host, h));
  });
}

/** The filter text the Analyzer is built from: every filter of a map, once. */
export function filtersOfMap(lines: readonly string[], disabled: ReadonlySet<number> = new Set()): string[] {
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (disabled.has(i + 1)) return;
    for (const s of parseMapLine(line)) out.push(s.text);
  });
  return out;
}

export interface MatchedInfo {
  ruleset: string;
  ruleId: number;
  tabId: number;
  timeStamp: number;
}

export interface PairableRequest {
  key: string;
  tabId: number;
  t: number;
  url: string;
  outcome: string;
}

/**
 * Tier 2 (section 9): pairs getMatchedRules entries, which carry no URL, with
 * observed requests of the same tab by time. A rule whose action fits the
 * outcome and whose filter could match the URL is preferred, then the nearest
 * in time. Each request gets at most one rule; requests that already have an
 * answer are passed in `taken`.
 */
export function pairMatches(
  matches: readonly MatchedInfo[],
  requests: readonly PairableRequest[],
  fits: (m: MatchedInfo, r: PairableRequest) => number,
  taken: ReadonlySet<string> = new Set(),
  windowMs = 3_000,
): Map<string, MatchedInfo> {
  const out = new Map<string, MatchedInfo>();
  const used = new Set(taken);
  const sorted = [...matches].sort((a, b) => a.timeStamp - b.timeStamp);
  for (const m of sorted) {
    let best: { r: PairableRequest; k: number; d: number } | undefined;
    for (const r of requests) {
      if (r.tabId !== m.tabId || used.has(r.key)) continue;
      const d = Math.abs(r.t - m.timeStamp);
      if (d > windowMs) continue;
      const k = fits(m, r);
      if (k < 0) continue;
      if (!best || k < best.k || (k === best.k && d < best.d)) best = { r, k, d };
    }
    if (best) {
      out.set(best.r.key, m);
      used.add(best.r.key);
    }
  }
  return out;
}
