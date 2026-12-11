// Runtime cosmetic data as the content script reads it (DESIGN.md section
// 19.3): validation of the records in storage.session, and the view of them
// that applies to one document. Pure functions, unit-tested.

import type { Action } from './procedural.ts';

export type Entry = string | { s: string; p?: 1; a?: Action };

type OffKind = 'all' | 'specific' | 'generic';

/** The runtime data that applies to this document (section 19.3). */
export interface Runtime {
  /** The user's entries that apply here (exclusions already removed). */
  specific: Entry[];
  generic: Entry[];
  /** Exceptions: cancel these entries from every source. */
  except: Set<string>;
  off: Set<OffKind>;
  /** Updates of bundled rulesets (section 21.4): ruleset id -> key -> changes. */
  deltas: Map<string, Map<string, Delta>>;
}

/** Changes to one bundled ruleset at one key, validated. */
export interface Delta {
  s: Entry[];
  x: Entry[];
  rs: Entry[];
  rx: Entry[];
  off: OffKind[];
  roff: OffKind[];
}

const MAX_SELECTOR = 8_192;
const MAX_ENTRIES_PER_KEY = 20_000;

/**
 * storage.session is writable by content scripts in other pages' processes, so
 * every entry is checked before use: plain types, a length limit, nothing that
 * could close a CSS rule or open a comment, and for `:style()` the compiler's
 * checks (no `url(`), with no escapes that could spell one.
 */
export function validEntry(e: unknown): Entry | undefined {
  const okSelector = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= MAX_SELECTOR && !/[{}]|\/\*/.test(s);
  if (typeof e === 'string') return okSelector(e) ? e : undefined;
  if (!e || typeof e !== 'object') return undefined;
  const o = e as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 's' && k !== 'p' && k !== 'a')) return undefined;
  if (!okSelector(o['s'])) return undefined;
  if (o['p'] !== undefined && o['p'] !== 1) return undefined;
  const a = o['a'] as Record<string, unknown> | undefined;
  if (a !== undefined) {
    if (!a || typeof a !== 'object') return undefined;
    const name = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 256 && /^[\w:.-]+$/.test(v);
    switch (a['type']) {
      case 'remove':
        if (Object.keys(a).length !== 1) return undefined;
        break;
      case 'style': {
        const d = a['declarations'];
        if (typeof d !== 'string' || d.length > 4_096 || /[{}\\]|\/\*|url\(|image-set\(|@import/i.test(d)) return undefined;
        break;
      }
      case 'removeAttr':
      case 'removeClass':
        if (!name(a['name'])) return undefined;
        break;
      default:
        return undefined;
    }
  }
  return { s: o['s'] as string, ...(o['p'] === 1 ? { p: 1 as const } : {}), ...(a ? { a: a as unknown as Action } : {}) };
}

function entries(v: unknown): Entry[] {
  if (!Array.isArray(v)) return [];
  const out: Entry[] = [];
  for (const e of v.slice(0, MAX_ENTRIES_PER_KEY)) {
    const ok = validEntry(e);
    if (ok !== undefined) out.push(ok);
  }
  return out;
}

/** Builds the runtime view for this document from `cs:<key>` records. */
export function runtimeFrom(records: Record<string, unknown>, keys: string[]): Runtime {
  const rt: Runtime = { specific: [], generic: [], except: new Set(), off: new Set(), deltas: new Map() };
  const notHere = new Set<string>();
  const specific: Entry[] = [];
  for (const key of [...keys, '*']) {
    const rec = records[`cs:${key}`];
    if (!rec || typeof rec !== 'object') continue;
    const r = rec as Record<string, unknown>;
    const s = entries(r['s']);
    if (key === '*') rt.generic.push(...s);
    else specific.push(...s);
    for (const e of entries(r['x'])) rt.except.add(JSON.stringify(e));
    if (key !== '*') for (const e of entries(r['n'])) notHere.add(JSON.stringify(e));
    if (Array.isArray(r['off'])) for (const k of r['off']) if (k === 'all' || k === 'specific' || k === 'generic') rt.off.add(k);
    const d = r['d'];
    if (key !== '*' && d && typeof d === 'object') {
      for (const [ruleset, v] of Object.entries(d as Record<string, unknown>).slice(0, 100)) {
        if (ruleset.length > 64 || !v || typeof v !== 'object') continue;
        const o = v as Record<string, unknown>;
        const kinds = (x: unknown): OffKind[] => (Array.isArray(x) ? x.filter((k): k is OffKind => k === 'all' || k === 'specific') : []);
        const delta: Delta = { s: entries(o['s']), x: entries(o['x']), rs: entries(o['rs']), rx: entries(o['rx']), off: kinds(o['off']), roff: kinds(o['roff']) };
        const perKey = rt.deltas.get(ruleset) ?? new Map<string, Delta>();
        perKey.set(key, delta);
        rt.deltas.set(ruleset, perKey);
      }
    }
  }
  rt.specific = specific.filter((e) => !notHere.has(JSON.stringify(e)));
  rt.generic = rt.generic.filter((e) => !notHere.has(JSON.stringify(e)));
  return rt;
}

/**
 * The list layers for a page from the `cs:switches` record (section 8):
 * `{ d: defaults, s: { site: switches } }`; the nearest site entry wins.
 */
export function switchesFrom(v: unknown, hosts: string[]): { cosmetic?: boolean; generic?: boolean } {
  if (!v || typeof v !== 'object') return {};
  const o = v as { d?: Record<string, unknown>; s?: Record<string, Record<string, unknown>> };
  const pick = (x: Record<string, unknown> | undefined) => ({
    ...(typeof x?.['cosmetic'] === 'boolean' ? { cosmetic: x['cosmetic'] as boolean } : {}),
    ...(typeof x?.['generic'] === 'boolean' ? { generic: x['generic'] as boolean } : {}),
  });
  const base = pick(o.d);
  for (const h of hosts) {
    const e = o.s?.[h];
    if (e && typeof e === 'object') return { ...base, ...pick(e) };
  }
  return base;
}
