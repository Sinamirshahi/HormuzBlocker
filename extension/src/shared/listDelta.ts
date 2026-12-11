// List updates as a delta on the bundled rulesets (DESIGN.md sections 21.1 and
// 21.3). Pure functions, unit-tested: what an update changes against the
// version of a ruleset that was compiled into the build.

import { entryOf, type Entry, type HideFilter, type OffKind } from './runtimeCosmetic.ts';

type Rule = chrome.declarativeNetRequest.Rule;

/** A rule as JSON without its id: the compiler's output is deterministic, so equal rules give equal keys. */
export function ruleKey(r: Rule): string {
  const { id: _id, ...rest } = r;
  return JSON.stringify(rest);
}

/**
 * Bundled rules the update no longer has (to disable), and the update's rules
 * the bundle does not have (to add as dynamic rules, with ids from `idBase`).
 */
export function networkDelta(baseline: readonly Rule[], update: readonly Rule[], idBase: number): { disable: number[]; add: Rule[]; addIndex: number[] } {
  const inUpdate = new Set(update.map(ruleKey));
  const inBaseline = new Set(baseline.map(ruleKey));
  const disable = baseline.filter((r) => !inUpdate.has(ruleKey(r))).map((r) => r.id);
  // addIndex[i]: the position in `update` of add[i], so the caller can carry its source map along.
  const addIndex = update.flatMap((r, i) => (inBaseline.has(ruleKey(r)) ? [] : [i]));
  const add = addIndex.map((u, i) => ({ ...update[u]!, id: idBase + i }));
  return { disable: disable.sort((a, b) => a - b), add, addIndex };
}

/** Changes to one bundled ruleset's cosmetic data at one key (section 19.3, `d`). */
export interface Delta {
  /** Added since the build: hide here, except here. */
  s?: Entry[];
  x?: Entry[];
  /** Removed since the build: no longer hidden here, no longer excepted here. */
  rs?: Entry[];
  rx?: Entry[];
  /** The list's cosmetic switches (`$elemhide`, `$specifichide`) for this host, added or removed. */
  off?: OffKind[];
  roff?: OffKind[];
}

export interface CosmeticSource {
  hide: readonly HideFilter[];
  cosmeticOff?: readonly { kind: string; hosts: string[] }[];
}

/**
 * Per key and entry, what the packaged buckets hold: +1 hide, -1 excepted.
 * The same rules as extension/content.mjs: generic filters are not packaged,
 * and an exception wins over the filter on the same key.
 */
export function keyStates(hide: readonly HideFilter[]): Map<string, Map<string, 1 | -1>> {
  const out = new Map<string, Map<string, 1 | -1>>();
  const add = (key: string, id: string, positive: boolean) => {
    const m = out.get(key) ?? new Map<string, 1 | -1>();
    if (!positive || !m.has(id)) m.set(id, positive ? 1 : -1);
    out.set(key, m);
  };
  for (const f of hide) {
    const include = f.hosts.include ?? [];
    if (include.length === 0) continue;
    const id = JSON.stringify(entryOf(f));
    for (const h of include) add(h, id, !f.exception);
    for (const h of f.hosts.exclude ?? []) add(h, id, false);
  }
  return out;
}

const OFF: Record<string, OffKind> = { elemhide: 'all', specifichide: 'specific' };

function offSet(c: CosmeticSource): Set<string> {
  const out = new Set<string>();
  for (const o of c.cosmeticOff ?? []) {
    const k = OFF[o.kind];
    if (k) for (const h of o.hosts) out.add(`${h}\u0000${k}`);
  }
  return out;
}

/** The `d` records of one ruleset, per key, that turn the packaged data into the update's. */
export function cosmeticDelta(before: CosmeticSource, after: CosmeticSource): Record<string, Delta> {
  const a = keyStates(before.hide);
  const b = keyStates(after.hide);
  const out: Record<string, Delta> = {};
  const push = (key: string, field: keyof Delta, value: Entry | OffKind) => {
    ((out[key] ??= {})[field] as unknown[] | undefined) ??= [];
    (out[key]![field] as unknown[]).push(value);
  };
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const ma = a.get(key) ?? new Map<string, 1 | -1>();
    const mb = b.get(key) ?? new Map<string, 1 | -1>();
    for (const id of new Set([...ma.keys(), ...mb.keys()])) {
      const was = ma.get(id);
      const now = mb.get(id);
      if (was === now) continue;
      const entry = JSON.parse(id) as Entry;
      if (now === 1) push(key, 's', entry);
      if (now === -1) push(key, 'x', entry);
      if (was === 1) push(key, 'rs', entry);
      if (was === -1) push(key, 'rx', entry);
    }
  }
  const oa = offSet(before);
  const ob = offSet(after);
  for (const item of ob) if (!oa.has(item)) {
    const [h, k] = item.split('\u0000') as [string, OffKind];
    push(h, 'off', k);
  }
  for (const item of oa) if (!ob.has(item)) {
    const [h, k] = item.split('\u0000') as [string, OffKind];
    push(h, 'roff', k);
  }
  return out;
}

export interface ScriptletLike {
  hosts: { include?: string[]; exclude?: string[] };
  exception: boolean;
  args: string[];
}

/** True if the two sets of scriptlet filters differ (sources ignored). */
export function scriptletsChanged(before: readonly ScriptletLike[], after: readonly ScriptletLike[]): boolean {
  const key = (s: ScriptletLike) => JSON.stringify([s.hosts.include ?? [], s.hosts.exclude ?? [], s.exception, s.args]);
  const a = new Set(before.map(key));
  const b = new Set(after.map(key));
  if (a.size !== b.size) return true;
  for (const k of a) if (!b.has(k)) return true;
  return false;
}
