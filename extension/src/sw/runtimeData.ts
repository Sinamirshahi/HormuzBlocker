// Runtime cosmetic data in storage.session (DESIGN.md section 19.3), written
// by the reconciler. storage.session holds these records and nothing else;
// it is empty after every browser start, so every run checks `cs:ready`.

import { RUNTIME_COSMETIC_BYTES } from '../shared/budgets.ts';
import { READY_KEY, recordsBytes, sessionRecords, type Part } from '../shared/runtimeCosmetic.ts';
import { sha256Hex } from '../shared/userFilters.ts';
import { stableJson } from './desired.ts';

export interface RefillResult {
  changed: boolean;
  bytes: number;
  /** Set when the data did not fit and was left out. */
  overBudget?: boolean;
}

/** Makes storage.session hold exactly the records for these sources. */
export async function refillRuntimeCosmetic(sources: { user: Record<string, Part>; bundled?: Record<string, Record<string, unknown>>; switches?: unknown }): Promise<RefillResult> {
  let records: Record<string, unknown> = sessionRecords(sources.user, sources.bundled);
  if (sources.switches) records['cs:switches'] = sources.switches;
  let bytes = recordsBytes(records);
  let overBudget = false;
  if (bytes > RUNTIME_COSMETIC_BYTES) {
    records = {};
    bytes = 0;
    overBudget = true;
  }
  const hash = await sha256Hex(stableJson(records));
  const session = chrome.storage.session;
  const ready = (await session.get(READY_KEY))[READY_KEY] as { hash?: string } | undefined;
  if (ready?.hash === hash) return { changed: false, bytes, ...(overBudget ? { overBudget } : {}) };
  const old = (await session.getKeys()).filter((k) => k.startsWith('cs:'));
  if (old.length) await session.remove(old);
  if (Object.keys(records).length) await session.set(records);
  await session.set({ [READY_KEY]: { hash } });
  return { changed: true, bytes, ...(overBudget ? { overBudget } : {}) };
}

/** The records a content script asks for (`hz:cs`), at most 40 `cs:` keys. */
export async function readRecords(keys: unknown): Promise<Record<string, unknown> | undefined> {
  if (!Array.isArray(keys) || keys.length > 40) return undefined;
  if (!keys.every((k): k is string => typeof k === 'string' && k.startsWith('cs:') && k.length <= 300)) return undefined;
  return chrome.storage.session.get([READY_KEY, ...keys]);
}
