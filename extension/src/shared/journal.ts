// The traffic journal (DESIGN.md section 9, F5): the last 5,000 requests as
// (URL, page, type, outcome) tuples in IndexedDB, a ring buffer. Written by
// the logger page while it is open, or by the worker's background observer
// when the user chose "always". Read by the dry run ("Try this list") and the
// popup's firewall matrix.
//
// Slot keys 0..4,999 and a counter under "seq", updated in one transaction,
// so writers in two contexts cannot overwrite each other's slot.

import { idbClear, idbGetAll, idbTransaction } from './idb.ts';

export const JOURNAL_SIZE = 5_000;
const SEQ = 'seq';

export type Outcome = 'allowed' | 'blocked' | 'redirected' | 'modified' | 'failed';

export interface JournalEntry {
  /** Time of the request (ms since the epoch). */
  t: number;
  url: string;
  /** The page that made the request: its URL for documents, else the initiator. */
  page: string;
  type: string;
  method?: string;
  tabId: number;
  outcome: Outcome;
}

export function journalAppend(entries: readonly JournalEntry[]): Promise<void> {
  if (entries.length === 0) return Promise.resolve();
  return idbTransaction('journal', (store) => {
    const get = store.get(SEQ);
    get.onsuccess = () => {
      let seq = typeof get.result === 'number' ? get.result : 0;
      for (const e of entries) store.put(e, seq++ % JOURNAL_SIZE);
      store.put(seq, SEQ);
    };
  });
}

/** Every entry, oldest first. */
export async function journalEntries(): Promise<JournalEntry[]> {
  const all = await idbGetAll<unknown>('journal').catch(() => [] as unknown[]);
  return all.filter((e): e is JournalEntry => typeof e === 'object' && e !== null && typeof (e as JournalEntry).url === 'string').sort((a, b) => a.t - b.t);
}

export function journalClear(): Promise<void> {
  return idbClear('journal');
}

/** The entries of the page now open in a tab: those since its last main_frame request. */
export function pageEntries(entries: readonly JournalEntry[], tabId: number): JournalEntry[] {
  const mine = entries.filter((e) => e.tabId === tabId);
  let start = 0;
  for (let i = mine.length - 1; i >= 0; i--) {
    if (mine[i]!.type === 'main_frame') {
      start = i;
      break;
    }
  }
  return mine.slice(start);
}

/** The journal tuple for a finished request, from webRequest details; undefined for the extension's own requests. */
export function entryOf(
  d: { url: string; type: string; method?: string; tabId: number; initiator?: string; timeStamp: number },
  outcome: Outcome,
  extensionOrigin: string,
): JournalEntry | undefined {
  if (!/^(https?|wss?):/.test(d.url)) return undefined;
  if (d.initiator?.startsWith(extensionOrigin)) return undefined;
  const page = d.type === 'main_frame' ? d.url : (d.initiator ?? '');
  return { t: d.timeStamp, url: d.url, page, type: d.type, ...(d.method ? { method: d.method } : {}), tabId: d.tabId, outcome };
}

/** The outcome webRequest reports for a request that ended with an error. */
export function errorOutcome(error: string): Outcome {
  return error === 'net::ERR_BLOCKED_BY_CLIENT' ? 'blocked' : 'failed';
}
