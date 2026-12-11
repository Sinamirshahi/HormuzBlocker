// Runtime cosmetic data in storage.session (DESIGN.md section 19.3), written
// by the reconciler. storage.session holds these records and nothing else;
// it is empty after every browser start, so every run checks `cs:ready`.

import { RUNTIME_COSMETIC_BYTES } from '../shared/budgets.ts';
import { keyOf, READY_KEY, recordsBytes, sessionRecords, type Entry, type OffKind, type Part } from '../shared/runtimeCosmetic.ts';
import { sha256Hex } from '../shared/userFilters.ts';
import { stableJson } from './desired.ts';

export interface RefillResult {
  changed: boolean;
  bytes: number;
  /** Set when the data did not fit and was left out. */
  overBudget?: boolean;
}

/**
 * Makes storage.session hold exactly the records for these sources. They
 * share 8 MB (section 6) in this order: the user's filters, then each list
 * source in the order given (bundled updates, then subscriptions); a list
 * source that does not fit is left out and named in `left`.
 */
export async function refillRuntimeCosmetic(sources: {
  user: Record<string, Part>;
  lists?: [string, Record<string, unknown>][];
  switches?: unknown;
  /** The Breakage Doctor's probes per host (section 10): exceptions, and hiding switched off. */
  doctor?: [string, { x?: Entry[]; off?: OffKind[] }][];
}): Promise<RefillResult & { left: string[] }> {
  const records: Record<string, Record<string, unknown>> = sessionRecords(sources.user) as Record<string, Record<string, unknown>>;
  let bytes = recordsBytes(records);
  let overBudget = false;
  const left: string[] = [];
  if (bytes > RUNTIME_COSMETIC_BYTES) {
    for (const k of Object.keys(records)) delete records[k];
    bytes = 0;
    overBudget = true;
  }
  for (const [id, perKey] of sources.lists ?? []) {
    const add = Object.entries(perKey).reduce((n, [k, v]) => n + k.length + id.length + 12 + JSON.stringify(v).length, 0);
    if (bytes + add > RUNTIME_COSMETIC_BYTES) {
      left.push(id);
      continue;
    }
    bytes += add;
    for (const [k, delta] of Object.entries(perKey)) {
      const rec = (records[`cs:${k}`] ??= {});
      ((rec['d'] ??= {}) as Record<string, unknown>)[id] = delta;
    }
  }
  for (const [host, d] of sources.doctor ?? []) {
    const rec = (records[keyOf(host)] ??= {});
    if (d.x) rec['x'] = [...((rec['x'] as Entry[] | undefined) ?? []), ...d.x];
    if (d.off) rec['off'] = [...new Set([...((rec['off'] as OffKind[] | undefined) ?? []), ...d.off])];
  }
  if (sources.switches) records['cs:switches'] = sources.switches as Record<string, unknown>;
  const hash = await sha256Hex(stableJson(records));
  const session = chrome.storage.session;
  const ready = (await session.get(READY_KEY))[READY_KEY] as { hash?: string } | undefined;
  if (ready?.hash === hash) return { changed: false, bytes, left, ...(overBudget ? { overBudget } : {}) };
  const old = (await session.getKeys()).filter((k) => k.startsWith('cs:'));
  if (old.length) await session.remove(old);
  if (Object.keys(records).length) await session.set(records);
  await session.set({ [READY_KEY]: { hash } });
  return { changed: true, bytes, left, ...(overBudget ? { overBudget } : {}) };
}

/** The records a content script asks for (`hz:cs`), at most 40 `cs:` keys. */
export async function readRecords(keys: unknown): Promise<Record<string, unknown> | undefined> {
  if (!Array.isArray(keys) || keys.length > 40) return undefined;
  if (!keys.every((k): k is string => typeof k === 'string' && k.startsWith('cs:') && k.length <= 300)) return undefined;
  return chrome.storage.session.get([READY_KEY, ...keys]);
}
