// The Analyzer's Web Worker (DESIGN.md section 9, tier 3; decision D5):
// adblock-rust in WASM, off the page's main thread. Used by the logger, the
// URL tester and the dry run. It never decides anything for the browser.
//
// The engine is built from the source maps of what is compiled and in force:
// the enabled static rulesets without their disabled rules, plus the user's
// filters, subscribed lists and list updates (their compile units). Its
// snapshot is cached in IndexedDB (`analyzerCache`) under a hash of those
// inputs, so a second open loads it instead of building it.
//
// Workers have no chrome.* APIs: the page sends what it learned from them.

import init, { Analyzer, dnrTest } from '../../../generated/wasm/hormuz_wasm.js';
import { filtersOfMap } from '../../shared/attribution.ts';
import { idbGet, idbPut } from '../../shared/idb.ts';

export interface OpenInput {
  /** build.json, so a new build rebuilds. */
  build: string;
  rulesets: { id: string; disabled: number[] }[];
  /** listUnits keys of the units in force. */
  units: string[];
}

export interface CheckRequest {
  url: string;
  page: string;
  type: string;
  method?: string;
}

export interface Verdict {
  blocked: boolean;
  filter?: string;
  exception?: string;
  important: boolean;
  redirect?: string;
  error?: string;
}

export type WorkerRequest =
  | { id: number; op: 'open'; key: string }
  | { id: number; op: 'build'; key: string; input: OpenInput }
  | { id: number; op: 'check'; requests: CheckRequest[] }
  | { id: number; op: 'dryRun'; text: string; requests: CheckRequest[] }
  | { id: number; op: 'dnr'; rules: string; request: { url: string; initiator?: string; topUrl?: string; type: string; method?: string } };

/** `open` answers this when it has no engine for the key: the page then sends the inputs (`build`). */
export interface NeedInput {
  need: 'input';
}

export interface OpenResult {
  cached: boolean;
  ms: number;
  filters: number;
  /** Where the time went (ms since the open request), for measurements. */
  phases: Record<string, number>;
}

interface CacheEntry {
  key: string;
  filters: number;
  /** A Blob: IndexedDB hands back a reference, read in one go; a stored Uint8Array took twice as long to read in the worker. */
  snapshot: Blob;
}

const base = new URL('../../', self.location.href);
let ready: Promise<unknown> | undefined;
let engine: Analyzer | undefined;
/** The key of the snapshot `engine` was built from or loaded. */
let engineKey: string | undefined;

function load(): Promise<unknown> {
  ready ??= init({ module_or_path: new URL('wasm/hormuz_wasm_bg.wasm', base) });
  return ready;
}

// Most opens find their snapshot cached. So the worker loads the module and
// the last snapshot at once, while the page is still gathering the inputs,
// and open() only checks that the snapshot's key is the inputs' hash.
const at: Record<string, number> = { script: performance.now() };
let speculative: Promise<{ key: string; engine: Analyzer; filters: number } | undefined> | undefined = (async () => {
  // The snapshot is read while the module compiles.
  const entry = idbGet<CacheEntry>('analyzerCache', 'engine').catch(() => undefined);
  const [e, bytes] = await Promise.all([entry, entry.then((x) => x?.snapshot.arrayBuffer()), load()]);
  at['snapshotRead'] = performance.now();
  if (!e || !bytes) return undefined;
  try {
    return { key: e.key, engine: Analyzer.fromBytes(new Uint8Array(bytes)), filters: e.filters };
  } finally {
    at['fromBytes'] = performance.now();
  }
})().catch(() => undefined);

async function mapLines(ruleset: string): Promise<string[]> {
  const res = await fetch(new URL(`rulesets/map/${ruleset}.txt.gz`, base)).catch(() => undefined);
  if (!res?.ok || !res.body) return [];
  const text = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).text();
  return text.split('\n').filter((l) => l !== '');
}

/** The engine for `key`, if this worker has it or the cache does. */
async function open(key: string): Promise<OpenResult | NeedInput> {
  const started = performance.now();
  at['open'] = started;
  if (engine && engineKey === key) return { cached: true, ms: 0, filters: -1, phases: {} };
  const guess = await (speculative ?? Promise.resolve(undefined));
  speculative = undefined;
  if (guess?.key === key) {
    engine?.free();
    engine = guess.engine;
    engineKey = key;
    const phases: Record<string, number> = {};
    for (const [k, v] of Object.entries(at)) phases[`at_${k}`] = Math.round(v);
    return { cached: true, ms: performance.now() - started, filters: guess.filters, phases };
  }
  // Not the snapshot for these inputs (or none, or from another engine version).
  guess?.engine.free();
  return { need: 'input' };
}

/** Builds the engine from the source maps in force, and caches its snapshot under `key`. */
async function build(key: string, input: OpenInput): Promise<OpenResult> {
  const started = performance.now();
  const phases: Record<string, number> = {};
  const mark = (name: string) => (phases[name] = Math.round(performance.now() - started));
  await load();
  mark('wasm');
  const units = await Promise.all(input.units.map((k) => idbGet<{ map?: string[] }>('listUnits', k).catch(() => undefined)));
  const filters = new Set<string>();
  for (const rs of input.rulesets) for (const f of filtersOfMap(await mapLines(rs.id), new Set(rs.disabled))) filters.add(f);
  for (const u of units) for (const f of filtersOfMap(u?.map ?? [])) filters.add(f);
  mark('maps');
  engine?.free();
  engine = Analyzer.fromFilters([...filters].join('\n'));
  engineKey = key;
  mark('build');
  // Written after the answer: the next open needs it, this one does not.
  const entry: CacheEntry = { key, filters: filters.size, snapshot: new Blob([engine.toBytes() as Uint8Array<ArrayBuffer>]) };
  void idbPut('analyzerCache', 'engine', entry).catch(() => undefined);
  return { cached: false, ms: performance.now() - started, filters: filters.size, phases };
}

function checkAll(a: Analyzer, requests: readonly CheckRequest[]): Verdict[] {
  return requests.map((r) => {
    try {
      return a.check(r.url, r.page || r.url, r.type, r.method?.toUpperCase()) as Verdict;
    } catch (err) {
      return { blocked: false, important: false, error: String((err as Error)?.message ?? err) };
    }
  });
}

async function handle(m: WorkerRequest): Promise<unknown> {
  switch (m.op) {
    case 'open':
      return open(m.key);
    case 'build':
      return build(m.key, m.input);
    case 'check':
      if (!engine) throw new Error('not-open');
      return checkAll(engine, m.requests);
    case 'dryRun': {
      await load();
      const a = Analyzer.fromFilters(m.text);
      try {
        return checkAll(a, m.requests);
      } finally {
        a.free();
      }
    }
    case 'dnr':
      await load();
      return JSON.parse(dnrTest(m.rules, JSON.stringify(m.request))) as unknown;
  }
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const m = e.data;
  handle(m).then(
    (result) => self.postMessage({ id: m.id, ok: true, result }),
    (err: unknown) => self.postMessage({ id: m.id, ok: false, error: String((err as Error)?.message ?? err) }),
  );
};
