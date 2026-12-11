// The compile job for list updates (DESIGN.md section 21.3), run by the
// reconciler: for each enabled bundled ruleset whose `lists.state` names
// downloaded texts, compile them as the build would and turn the result into
// a delta against the bundled version. Units are reused while their hash
// matches; the budget is applied all or nothing per ruleset.

import { UPDATE_LIMITS, UPDATE_SCHEDULE } from '../../shared/budgets.ts';
import { compileLists, compilerVersion, loadResources, type ScriptletFilter } from '../../shared/compiler.ts';
import { idbGet, idbPut } from '../../shared/idb.ts';
import { bundledUpdateRange } from '../../shared/ids.ts';
import { cosmeticDelta, networkDelta, ruleKey, scriptletsChanged, type CosmeticSource, type Delta, type ScriptletLike } from '../../shared/listDelta.ts';
import { joinParts, resolveIncludes } from '../../shared/listText.ts';
import { getFetchMeta, getListsState, getListsStatus, KEYS, type RulesetUpdateStatus } from '../../shared/storage.ts';
import { strictHosts } from '../../shared/strict.ts';
import { sha256Hex } from '../../shared/userFilters.ts';
import { refusedRegexes } from '../userfilters.ts';
import type { Catalog, CatalogRuleset } from './catalog.ts';

type Rule = chrome.declarativeNetRequest.Rule;

export interface BundledUnit {
  hash: string;
  buildId: string;
  /** Static rule ids of the bundled ruleset to disable. */
  disable: number[];
  /** Rules to add, ids in the ruleset's update range. */
  dnr: Rule[];
  /** map[i] lists the filters of dnr[i] (the logger, section 9). */
  map: string[];
  /** Cosmetic delta per key (section 19.3, `d`). */
  cs: Record<string, Delta>;
  /** The whole updated scriptlet set, when it differs from the bundled one. */
  scriptlets?: ScriptletFilter[];
  /** Hosts for strict blocking, from the updated rules (section 8). */
  strict: string[];
  counts: NonNullable<RulesetUpdateStatus['counts']>;
}

const FORMAT = 3;

async function packagedJson<T>(path: string, gzip = false): Promise<T> {
  const res = await fetch(chrome.runtime.getURL(path));
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  if (!gzip) return (await res.json()) as T;
  const stream = res.body!.pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text()) as T;
}

/** Compiles one ruleset's update. Returns the unit, or why it was refused. */
async function compileUpdate(rs: CatalogRuleset, texts: Record<string, string>, hash: string, buildId: string): Promise<{ unit: BundledUnit } | { refused: string }> {
  const text = async (url: string): Promise<string> => {
    const t = await idbGet<string>('listText', url);
    if (t === undefined || (await sha256Hex(t)) !== texts[url]) throw new Error(`missing-text:${url}`);
    return t;
  };
  let lists: { id: string; text: string }[];
  try {
    lists = [];
    for (const l of rs.lists) {
      const parts = [];
      for (const url of l.urls) parts.push({ url, text: (await resolveIncludes(await text(url), url, text)).text });
      lists.push({ id: l.id, text: joinParts(parts) });
    }
  } catch (err) {
    return { refused: String((err as Error)?.message ?? err) };
  }

  const range = bundledUpdateRange(rs.index);
  const options = { idBase: range.min, priorityOffset: 0, maxRules: rs.options.maxRules, maxRegex: rs.options.maxRegex, merge: rs.options.merge, trusted: rs.options.trusted, resources: await loadResources() };
  let result = await compileLists(lists, options);
  if (rs.networkFilters && result.report.networkIn < rs.networkFilters * UPDATE_SCHEDULE.MIN_FILTER_RATIO) return { refused: 'looks-truncated' };

  const baseline = await packagedJson<Rule[]>(rs.path);
  // Regexes the build did not have still need Chromium's verdict (the build's own were checked).
  const known = new Set(baseline.map(ruleKey));
  const refused = await refusedRegexes(result.dnr.filter((r) => r.condition.regexFilter !== undefined && !known.has(ruleKey(r))));
  if (Object.keys(refused).length) result = await compileLists(lists, { ...options, rejectedRegex: refused });

  const net = networkDelta(baseline, result.dnr, range.min);
  if (net.add.length > range.max - range.min + 1) return { refused: 'too-many-rules' };
  const source = await packagedJson<CosmeticSource & { scriptlets: ScriptletLike[] }>(`content/source/${rs.id}.json.gz`, true).catch(() => ({ hide: [], cosmeticOff: [], scriptlets: [] }));
  const cs = cosmeticDelta(source, result.content);
  const changedScriptlets = scriptletsChanged(source.scriptlets, result.content.scriptlets);
  let hideAdded = 0;
  let hideRemoved = 0;
  for (const d of Object.values(cs)) {
    hideAdded += (d.s?.length ?? 0) + (d.x?.length ?? 0);
    hideRemoved += (d.rs?.length ?? 0) + (d.rx?.length ?? 0);
  }
  return {
    unit: {
      hash,
      buildId,
      disable: net.disable,
      dnr: net.add,
      map: net.addIndex.map((i) => result.map[i] ?? ''),
      cs,
      ...(changedScriptlets ? { scriptlets: result.content.scriptlets } : {}),
      strict: strictHosts(result.dnr),
      counts: {
        added: net.add.length,
        disabled: net.disable.length,
        regex: net.add.filter((r) => r.condition.regexFilter !== undefined).length,
        unsafe: net.add.filter((r) => r.action.type === 'redirect' || r.action.type === 'modifyHeaders').length,
        hideAdded,
        hideRemoved,
      },
    },
  };
}

/**
 * The units to apply, per ruleset id, for the enabled rulesets. Writes
 * `lists.status` when it changes. `userScripts` says whether updated
 * scriptlets can be applied.
 */
export async function ensureBundledUnits(catalog: Catalog, enabled: string[], userScripts: boolean): Promise<Map<string, BundledUnit>> {
  const state = await getListsState();
  const meta = await getFetchMeta();
  const prevStatus = await getListsStatus();
  const compiler = await compilerVersion();
  const units = new Map<string, BundledUnit>();
  const status: Record<string, RulesetUpdateStatus> = {};
  const used = { rules: 0, regex: 0, unsafe: 0, disabled: 0 };
  const now = Date.now();

  for (const rs of catalog.rulesets) {
    if (!enabled.includes(rs.id)) continue;
    const st = state[rs.id];
    const urls = Object.keys(st?.texts ?? {});
    const newest = Math.max(0, ...[...rs.files.keys(), ...urls].map((u) => meta[u]?.fetchedAt ?? 0)) || undefined;
    const base = { at: now, ...(newest ? { newest } : {}) };
    if (st?.frozen) {
      status[rs.id] = { state: 'frozen', ...base };
      continue;
    }
    if (!st?.texts || st.build !== catalog.buildId) {
      status[rs.id] = { state: 'bundled', ...base };
      continue;
    }
    const hash = await sha256Hex(JSON.stringify({ FORMAT, texts: st.texts, compiler, options: rs.options, build: catalog.buildId }));
    const key = `bundled:${rs.id}`;
    const stored = await idbGet<BundledUnit>('listUnits', key).catch(() => undefined);
    let unit = stored?.hash === hash ? stored : undefined;
    if (!unit) {
      let r: Awaited<ReturnType<typeof compileUpdate>>;
      try {
        r = await compileUpdate(rs, st.texts, hash, catalog.buildId);
      } catch (err) {
        r = { refused: `error: ${String((err as Error)?.message ?? err)}` };
      }
      if ('refused' in r) {
        status[rs.id] = { state: r.refused.startsWith('error') ? 'error' : 'refused', reason: r.refused, ...base };
        // An earlier update for this build stays in force.
        if (stored?.buildId === catalog.buildId && fits(stored, used)) take(stored, used, units, rs.id);
        continue;
      }
      unit = r.unit;
    }
    if (!fits(unit, used)) {
      status[rs.id] = { state: 'over-budget', ...base };
      if (stored && stored !== unit && stored.buildId === catalog.buildId && fits(stored, used)) take(stored, used, units, rs.id);
      continue;
    }
    if (unit !== stored) await idbPut('listUnits', key, unit);
    take(unit, used, units, rs.id);
    status[rs.id] = {
      state: 'updated',
      ...base,
      counts: unit.counts,
      scriptlets: unit.scriptlets ? (userScripts ? 'updated' : 'needs-user-scripts') : 'unchanged',
    };
  }

  const strip = (s: Record<string, RulesetUpdateStatus>) => JSON.stringify(Object.entries(s).map(([k, v]) => [k, { ...v, at: 0 }]));
  if (strip(status) !== strip(prevStatus)) await chrome.storage.local.set({ [KEYS.listsStatus]: status });
  return units;
}

function fits(u: BundledUnit, used: { rules: number; regex: number; unsafe: number; disabled: number }): boolean {
  return (
    used.rules + u.counts.added <= UPDATE_LIMITS.RULES &&
    used.regex + u.counts.regex <= UPDATE_LIMITS.REGEX &&
    used.unsafe + u.counts.unsafe <= UPDATE_LIMITS.UNSAFE &&
    used.disabled + u.counts.disabled <= UPDATE_LIMITS.DISABLED
  );
}

function take(u: BundledUnit, used: { rules: number; regex: number; unsafe: number; disabled: number }, units: Map<string, BundledUnit>, id: string): void {
  used.rules += u.counts.added;
  used.regex += u.counts.regex;
  used.unsafe += u.counts.unsafe;
  used.disabled += u.counts.disabled;
  units.set(id, u);
}
