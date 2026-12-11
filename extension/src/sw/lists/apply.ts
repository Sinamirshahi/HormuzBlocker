// Applying list updates (DESIGN.md section 21.4), for the reconciler: the
// rule that lets the extension download its lists, the disabled static rules
// and the added dynamic rules in an order that never weakens blocking,
// updated scriptlets as user scripts, and the `hz-lists` alarm.

import { UPDATE_SCHEDULE } from '../../shared/budgets.ts';
import { DYNAMIC, SYSTEM_RULES } from '../../shared/ids.ts';
import { dueAt } from '../../shared/listSchedule.ts';
import { LIST_FETCH } from '../../shared/priorities.ts';
import { manifestRulesets } from '../../shared/rulesets.ts';
import { registryFromData, userScriptCode, type RegistryData, type ScriptletFilterData } from '../../shared/scriptletGen.ts';
import { getFetchMeta, getListsState, type Settings, type Sites } from '../../shared/storage.ts';
import { hostsToMatches, stableJson, type LayerScope } from '../desired.ts';
import { listHosts, type Catalog } from './catalog.ts';
import type { BundledUnit } from './compile.ts';

type Rule = chrome.declarativeNetRequest.Rule;
const dnr = () => chrome.declarativeNetRequest;

export const ALARM = 'hz-lists';

/** The extension's own list downloads get through whatever the filters say (section 21.2). */
export function listFetchRules(catalog: Catalog, extensionId: string, subscriptionUrls: string[] = []): Rule[] {
  const hosts = [...new Set([...listHosts(catalog), ...subscriptionUrls.flatMap((u) => {
    try {
      return [new URL(u).hostname];
    } catch {
      return [];
    }
  })])].sort();
  if (!hosts.length) return [];
  return [
    {
      id: SYSTEM_RULES.LIST_FETCH.min,
      priority: LIST_FETCH,
      action: { type: 'allow' as chrome.declarativeNetRequest.RuleActionType },
      condition: { initiatorDomains: [extensionId], requestDomains: hosts, resourceTypes: ['xmlhttprequest' as chrome.declarativeNetRequest.ResourceType] },
    },
  ];
}

/**
 * Static rules disabled and dynamic rules added, in an order that never
 * weakens blocking: re-enable first, then swap the dynamic rules, then
 * disable. Disabled static rules are checked on every run, because the browser
 * does not reliably keep them (section 2).
 */
export async function applyBundledRules(units: Map<string, BundledUnit>, replaceOwner: (range: { min: number; max: number }, rules: Rule[]) => Promise<void>): Promise<void> {
  const ids = manifestRulesets().map((r) => r.id);
  const current = new Map<string, number[]>();
  for (const id of ids) current.set(id, await dnr().getDisabledRuleIds({ rulesetId: id }).catch(() => []));
  for (const id of ids) {
    const want = new Set(units.get(id)?.disable ?? []);
    const enable = (current.get(id) ?? []).filter((r) => !want.has(r));
    if (enable.length) await dnr().updateStaticRules({ rulesetId: id, enableRuleIds: enable });
  }
  const add = [...units.values()].flatMap((u) => u.dnr);
  await replaceOwner(DYNAMIC.BUNDLED_UPDATES, add);
  for (const id of ids) {
    const have = new Set(current.get(id) ?? []);
    const disable = (units.get(id)?.disable ?? []).filter((r) => !have.has(r));
    if (disable.length) await dnr().updateStaticRules({ rulesetId: id, disableRuleIds: disable });
  }
}

// Rebuildable caches: the packaged scriptlet registry, and bundled rulesets' scriptlet filters.
let registry: Promise<ReturnType<typeof registryFromData>> | undefined;
const sourceScriptlets = new Map<string, Promise<ScriptletFilterData[]>>();

/** A bundled ruleset's scriptlet filters as built (content/source/<id>.json.gz). */
export function bundledScriptlets(id: string): Promise<ScriptletFilterData[]> {
  let p = sourceScriptlets.get(id);
  if (!p) {
    p = fetch(chrome.runtime.getURL(`content/source/${encodeURIComponent(id)}.json.gz`))
      .then((r) => (r.ok ? new Response(r.body!.pipeThrough(new DecompressionStream('gzip'))).json() : { scriptlets: [] }))
      .then((c: { scriptlets?: ScriptletFilterData[] }) => c.scriptlets ?? [])
      .catch(() => []);
    sourceScriptlets.set(id, p);
  }
  return p;
}

/** One set of scriptlet filters to run as user scripts (sections 8, 19.2, 21.4). */
export interface ScriptletSet {
  /** A bundled ruleset id, "user", or "sub-<slot>". */
  id: string;
  trusted: boolean;
  scriptlets: ScriptletFilterData[];
  /** Replaces the ruleset's packaged scriptlet files (an update, or the user's exceptions to it). */
  replacesPackaged: boolean;
}

/**
 * Registers the scriptlet sets as user scripts (`hz-us-<id>-<world>`) where
 * "Allow User Scripts" is on, and returns the bundled rulesets whose packaged
 * scriptlet files must then be left out of the content scripts. Without it,
 * nothing changes and the packaged ones stay.
 */
export async function applyScriptletSets(sets: ScriptletSet[], scope: LayerScope): Promise<Set<string>> {
  const api = chrome.userScripts;
  const omit = new Set<string>();
  if (!api) return omit;
  const wanted: chrome.userScripts.RegisteredUserScript[] = [];
  const live = sets.filter((x) => x.scriptlets.length);
  if (live.length) {
    registry ??= fetch(chrome.runtime.getURL('scriptlets/registry.json'))
      .then((r) => r.json() as Promise<RegistryData>)
      .then(registryFromData);
    registry.catch(() => (registry = undefined));
    const reg = await registry;
    for (const set of live) {
      if (set.replacesPackaged) omit.add(set.id);
      const code = userScriptCode(reg, set.id, { trusted: set.trusted, scriptlets: set.scriptlets });
      for (const [world, c] of Object.entries(code)) {
        if (!c.all && !c.hosts.length) continue;
        const matches = scope.matches ?? (c.all ? ['<all_urls>'] : hostsToMatches(c.hosts));
        if (!matches.length) continue;
        wanted.push({
          id: `hz-us-${set.id}-${world.toLowerCase()}`,
          js: [{ code: c.code }],
          matches,
          ...(scope.exclude.length ? { excludeMatches: scope.exclude } : {}),
          world: (world === 'MAIN' ? 'MAIN' : 'USER_SCRIPT') as chrome.userScripts.ExecutionWorld,
          runAt: 'document_start' as chrome.extensionTypes.RunAt,
          allFrames: true,
        });
      }
    }
  }
  const current = (await api.getScripts()).filter((s) => s.id.startsWith('hz-'));
  const key = (s: chrome.userScripts.RegisteredUserScript) => stableJson({ id: s.id, js: s.js, matches: s.matches, excludeMatches: s.excludeMatches ?? [], world: s.world, runAt: s.runAt, allFrames: s.allFrames });
  const wantedById = new Map(wanted.map((s) => [s.id, s]));
  const remove = current.filter((s) => !wantedById.has(s.id) || key(s) !== key(wantedById.get(s.id)!)).map((s) => s.id);
  const currentIds = new Set(current.map((s) => s.id));
  const add = wanted.filter((s) => !currentIds.has(s.id) || remove.includes(s.id));
  if (remove.length) await api.unregister({ ids: remove });
  if (add.length) await api.register(add);
  return omit;
}

/**
 * The `hz-lists` alarm (section 21.2): at the earliest due time of a file of
 * an enabled, not frozen ruleset, but not sooner than a minute from now. An
 * earlier alarm that is already set is kept. Cleared while updates are manual.
 */
export async function applyListAlarm(settings: Settings, catalog: Catalog, enabled: string[]): Promise<void> {
  if (settings.listUpdates === 'manual') {
    await chrome.alarms.clear(ALARM);
    return;
  }
  const meta = await getFetchMeta();
  const state = await getListsState();
  const now = Date.now();
  let when = Infinity;
  for (const rs of catalog.rulesets) {
    if (!enabled.includes(rs.id) || state[rs.id]?.frozen) continue;
    if (state[rs.id] && state[rs.id]!.build !== catalog.buildId) when = now;
    for (const url of new Set([...rs.lists.flatMap((l) => l.urls), ...rs.files.keys()])) {
      const t = rs.files.get(url)?.fetchedAt;
      when = Math.min(when, dueAt(meta[url], t ? Date.parse(t) : undefined));
    }
  }
  if (!Number.isFinite(when)) {
    await chrome.alarms.clear(ALARM);
    return;
  }
  const delay = __HZ_PROFILE__ === 'test' ? 1_000 : UPDATE_SCHEDULE.START_DELAY;
  when = Math.max(when, now + delay);
  const cur = await chrome.alarms.get(ALARM);
  if (cur && cur.scheduledTime > now && cur.scheduledTime <= when) return;
  await chrome.alarms.create(ALARM, { when });
}

