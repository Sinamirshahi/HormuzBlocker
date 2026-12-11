// The Breakage Doctor (DESIGN.md section 10): "this page is broken; which
// rule did it?". Pure logic: the bisection, and what a probe means for the
// browser. The Doctor page (ui/doctor/) drives it and writes the state to
// storage.local under `tmp.doctor:<tabId>`; the reconciler applies it:
//
// - network, per tab: session rules at TAB_OVERRIDE priority. "All off" is
//   one `allow` for every request of the tab; a neutralised rule is a copy of
//   its condition with action `allow` and `tabIds: [tab]`.
// - cosmetic filters and scriptlets, per host: content scripts cannot be told
//   apart by tab, and must know before first paint. "All off" switches the
//   host's scriptlet layer off like a site switch, and all of its hiding,
//   the user's own filters included, like `@@||host^$elemhide`; a
//   neutralised cosmetic filter is an exception for the host, like a user's
//   `#@#` (D11). Both go into the runtime cosmetic data. Other tabs on the
//   same host see this while the Doctor runs.

import { SESSION } from './ids.ts';
import { TAB_OVERRIDE } from './priorities.ts';
import type { Entry, OffKind } from './runtimeCosmetic.ts';
import type { SiteSettings, Sites } from './storage.ts';

type Rule = chrome.declarativeNetRequest.Rule;
type Condition = chrome.declarativeNetRequest.RuleCondition;
type RT = chrome.declarativeNetRequest.ResourceType;

export const DOCTOR_PREFIX = 'tmp.doctor:';
export const doctorKey = (tabId: number): string => `${DOCTOR_PREFIX}${tabId}`;

export type Suspect =
  | { kind: 'rule'; ruleset: string; ruleId: number; action: string; condition: Condition }
  | { kind: 'cosmetic'; entry: Entry; sources: string[] }
  | { kind: 'scriptlets' };

export type Phase = 'all-off' | 'bisect' | 'confirm' | 'found' | 'not-us' | 'unclear';

export interface DoctorState {
  v: 1;
  tabId: number;
  /** The page's hostname when the Doctor started: cosmetic and scriptlet probes apply to it. */
  host: string;
  url: string;
  started: number;
  phase: Phase;
  suspects: Suspect[];
  /** Indices of the suspects that may still be the culprit. */
  candidates: number[];
  /** Indices neutralised by the probe now in force (bisect and confirm). */
  probe: number[];
  reloads: number;
  culprit?: number;
}

/** Rule actions that can break a page (an exception cannot). */
export const BREAKING_ACTIONS = ['block', 'redirect', 'upgradeScheme', 'modifyHeaders'];

/** Step 1: everything off for the tab. */
export function startState(tabId: number, url: string, suspects: Suspect[], now = Date.now()): DoctorState {
  return { v: 1, tabId, host: new URL(url).hostname, url, started: now, phase: 'all-off', suspects, candidates: suspects.map((_, i) => i), probe: [], reloads: 0 };
}

const half = (xs: number[]): number[] => xs.slice(0, Math.ceil(xs.length / 2));

/**
 * The next state after the user said whether the page works with the probe
 * now in force. Halves the candidates each time; a single remaining suspect
 * is confirmed by neutralising only it, unless the last probe already did.
 */
export function answer(s: DoctorState, works: boolean): DoctorState {
  switch (s.phase) {
    case 'all-off': {
      if (!works) return { ...s, phase: 'not-us', probe: [] };
      return narrow({ ...s }, s.candidates, false);
    }
    case 'bisect': {
      const left = works ? s.probe : s.candidates.filter((i) => !s.probe.includes(i));
      return narrow(s, left, works && s.probe.length === 1);
    }
    case 'confirm':
      return works ? { ...s, phase: 'found', culprit: s.probe[0]!, probe: [] } : { ...s, phase: 'unclear', probe: [] };
    default:
      return s;
  }
}

function narrow(s: DoctorState, left: number[], confirmed: boolean): DoctorState {
  if (left.length === 0) return { ...s, phase: 'unclear', candidates: [], probe: [] };
  if (left.length === 1) {
    if (confirmed) return { ...s, phase: 'found', candidates: left, culprit: left[0]!, probe: [] };
    return { ...s, phase: 'confirm', candidates: left, probe: left };
  }
  return { ...s, phase: 'bisect', candidates: left, probe: half(left) };
}

/** True while the Doctor is waiting for an answer (a probe is in force). */
export const running = (s: DoctorState): boolean => s.phase === 'all-off' || s.phase === 'bisect' || s.phase === 'confirm';

function neutralised(s: DoctorState): Suspect[] {
  return running(s) && s.phase !== 'all-off' ? s.probe.map((i) => s.suspects[i]!).filter(Boolean) : [];
}

/** Every request type, the main frame included: "all off" for the tab. */
const EVERY_TYPE: RT[] = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'] as RT[];

/** The session rules for the Doctor sessions in force (ids in SESSION.DOCTOR). */
export function doctorSessionRules(states: readonly DoctorState[]): Rule[] {
  const out: Omit<Rule, 'id'>[] = [];
  const allow = { type: 'allow' as chrome.declarativeNetRequest.RuleActionType };
  for (const s of [...states].sort((a, b) => a.tabId - b.tabId)) {
    if (!running(s)) continue;
    if (s.phase === 'all-off') {
      out.push({ priority: TAB_OVERRIDE, action: allow, condition: { tabIds: [s.tabId], resourceTypes: EVERY_TYPE } });
      continue;
    }
    for (const x of neutralised(s)) {
      if (x.kind !== 'rule') continue;
      const { excludedTabIds: _e, tabIds: _t, ...condition } = x.condition;
      out.push({ priority: TAB_OVERRIDE, action: allow, condition: { ...condition, tabIds: [s.tabId] } });
    }
  }
  const n = SESSION.DOCTOR.max - SESSION.DOCTOR.min + 1;
  return out.slice(0, n).map((r, i) => ({ ...r, id: SESSION.DOCTOR.min + i }) as Rule);
}

/** The site switches with the Doctor's cosmetic and scriptlet probes laid over them. */
export function doctorSites(sites: Sites, states: readonly DoctorState[]): Sites {
  const out: Sites = { ...sites };
  for (const s of states) {
    if (!running(s)) continue;
    const off: SiteSettings = {};
    if (s.phase === 'all-off') Object.assign(off, { cosmetic: false, generic: false, scriptlets: false });
    else if (neutralised(s).some((x) => x.kind === 'scriptlets')) off.scriptlets = false;
    if (Object.keys(off).length) out[s.host] = { ...(out[s.host] ?? {}), ...off };
  }
  return out;
}

/** The runtime cosmetic data per host: hiding off ("all off"), or the neutralised filters as exceptions. */
export function doctorCosmetic(states: readonly DoctorState[]): [string, { x?: Entry[]; off?: OffKind[] }][] {
  const out: [string, { x?: Entry[]; off?: OffKind[] }][] = [];
  for (const s of states) {
    if (!running(s)) continue;
    if (s.phase === 'all-off') {
      out.push([s.host, { off: ['all'] }]);
      continue;
    }
    const entries = neutralised(s).flatMap((x) => (x.kind === 'cosmetic' ? [x.entry] : []));
    if (entries.length) out.push([s.host, { x: entries }]);
  }
  return out;
}

/** A cosmetic entry back as filter text (after `##` or `#@#`). */
export function entryText(e: Entry): string {
  if (typeof e === 'string') return e;
  if (!e.a) return e.s;
  switch (e.a.type) {
    case 'style':
      return `${e.s}:style(${e.a.declarations})`;
    case 'remove':
      return `${e.s}:remove()`;
    case 'removeAttr':
      return `${e.s}:remove-attr(${e.a.name})`;
    case 'removeClass':
      return `${e.s}:remove-class(${e.a.name})`;
  }
}

/**
 * The exception for a network filter on one site: `@@`, the same pattern and
 * options, the page's host as `domain=`. Dropped: the filter's own `domain=`
 * (the exception is for this site), `redirect=` (an exception without it
 * lifts the block and so the redirect too) and `important`.
 */
export function exceptionFor(filter: string, host: string): string {
  const f = filter.startsWith('@@') ? filter.slice(2) : filter;
  let pattern = f;
  let opts: string[] = [];
  const cut = f.startsWith('/') ? f.lastIndexOf('/$') + 1 : f.lastIndexOf('$');
  if (cut > 0) {
    pattern = f.slice(0, cut);
    opts = f.slice(cut + 1).split(',').filter(Boolean);
  }
  opts = opts.filter((o) => !/^(domain|from)=/.test(o) && !/^(redirect|redirect-rule)(=|$)/.test(o) && o !== 'important');
  opts.push(`domain=${host}`);
  return `@@${pattern}$${opts.join(',')}`;
}

/** Whether a match pattern (`*://*.example.com/*`) covers a URL. */
export function patternMatches(pattern: string, url: string): boolean {
  if (pattern === '<all_urls>') return /^(https?|wss?|file|ftp):/.test(url);
  const m = /^(\*|[a-z-]+):\/\/(\*|\*\.[^/]+|[^/*]+)(\/.*)$/.exec(pattern);
  if (!m) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const scheme = u.protocol.slice(0, -1);
  if (m[1] === '*' ? scheme !== 'http' && scheme !== 'https' : m[1] !== scheme) return false;
  const host = m[2]!;
  if (host !== '*') {
    if (host.startsWith('*.')) {
      const base = host.slice(2);
      if (u.hostname !== base && !u.hostname.endsWith(`.${base}`)) return false;
    } else if (u.hostname !== host) return false;
  }
  const path = new RegExp(`^${m[3]!.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return path.test(u.pathname + u.search);
}
