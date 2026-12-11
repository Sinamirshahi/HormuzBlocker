// Runtime cosmetic data (DESIGN.md section 19.3): what the compiler made of
// the user's cosmetic filters, in the form cosmetic.js reads from
// storage.session at document_start. Pure functions; the reconciler writes the
// records, the content script validates them (they live where page processes
// can write).

/** Same shape as the packaged buckets' entries (extension/content.mjs). */
export type Action =
  | { type: 'remove' }
  | { type: 'style'; declarations: string }
  | { type: 'removeAttr'; name: string }
  | { type: 'removeClass'; name: string };
export type Entry = string | { s: string; p?: 1; a?: Action };

export type OffKind = 'all' | 'specific' | 'generic';

/** One source's data for one key. */
export interface Part {
  /** Hide (or style) here. */
  s?: Entry[];
  /** Not here: this source's own filters excluded with `~host`. */
  n?: Entry[];
  /** Exceptions (`#@#`): apply to every source, the bundled lists included (D11). */
  x?: Entry[];
  /** From `@@…$elemhide` (all), `$specifichide`, `$generichide`. */
  off?: OffKind[];
}

/**
 * A record in storage.session under `cs:<key>`. The top-level fields are the
 * user's filters; `d` holds updates of bundled rulesets (section 21).
 */
export interface Record_ extends Part {
  d?: Record<string, unknown>;
}

/** The compiler's cosmetic output (crates/hormuz-filters, `Content`). */
export interface HideFilter {
  hosts: { include?: string[]; exclude?: string[] };
  exception: boolean;
  selector: string;
  procedural: boolean;
  action?: Action;
}
export interface CosmeticOff {
  kind: 'elemhide' | 'generichide' | 'specifichide' | string;
  hosts: string[];
}

export const GENERIC_KEY = '*';
export const READY_KEY = 'cs:ready';
export const keyOf = (k: string): string => `cs:${k}`;

export function entryOf(f: HideFilter): Entry {
  if (!f.procedural && !f.action) return f.selector;
  return { s: f.selector, ...(f.procedural ? { p: 1 as const } : {}), ...(f.action ? { a: f.action } : {}) };
}

const OFF_KIND: Record<string, OffKind> = { elemhide: 'all', specifichide: 'specific', generichide: 'generic' };

/** Per key, the parts of one source (section 19.3). */
export function runtimeCosmetic(hide: readonly HideFilter[], off: readonly CosmeticOff[]): Record<string, Part> {
  const out: Record<string, Part> = {};
  const seen = new Set<string>();
  const push = (key: string, field: 's' | 'n' | 'x', e: Entry) => {
    const id = `${key}\u0000${field}\u0000${JSON.stringify(e)}`;
    if (seen.has(id)) return;
    seen.add(id);
    ((out[key] ??= {})[field] ??= []).push(e);
  };
  for (const f of hide) {
    const e = entryOf(f);
    const include = f.hosts.include ?? [];
    const keys = include.length ? include : [GENERIC_KEY];
    for (const k of keys) push(k, f.exception ? 'x' : 's', e);
    if (!f.exception) for (const k of f.hosts.exclude ?? []) push(k, 'n', e);
  }
  for (const o of off) {
    const kind = OFF_KIND[o.kind];
    if (!kind) continue;
    for (const h of o.hosts) {
      const p = (out[h] ??= {});
      if (!(p.off ??= []).includes(kind)) p.off.push(kind);
    }
  }
  return out;
}

/**
 * The storage.session records for all runtime sources, `cs:ready` excluded:
 * the user's filters at the top level, updates of bundled rulesets under `d`
 * by ruleset id (section 21.4).
 */
export function sessionRecords(user: Record<string, Part>, bundled: Record<string, Record<string, unknown>> = {}): Record<string, Record_> {
  const out: Record<string, Record_> = {};
  for (const [k, part] of Object.entries(user)) out[keyOf(k)] = { ...part };
  for (const [ruleset, perKey] of Object.entries(bundled)) {
    for (const [k, delta] of Object.entries(perKey)) {
      const rec = (out[keyOf(k)] ??= {});
      (rec.d ??= {})[ruleset] = delta;
    }
  }
  return out;
}

/** Size of the records as storage.session counts it (JSON of key and value). */
export function recordsBytes(records: Record<string, unknown>): number {
  let n = 0;
  for (const [k, v] of Object.entries(records)) n += k.length + JSON.stringify(v).length;
  return n;
}
