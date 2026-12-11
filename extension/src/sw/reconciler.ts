// The reconciler (DESIGN.md section 12): makes the browser's rules match the
// stored configuration. The only code that changes DNR state, and the one that
// sets the toolbar button's badge colour and title from it.
//
// Each run recomputes the desired state from storage and diffs it against what
// the browser reports, so a run that is killed half-way is repaired by the
// next. Runs are serialised through one promise queue.

import { checkStaticBudget } from '../shared/budgets.ts';
import { buildText } from '../shared/compiler.ts';
import { DOCTOR_PREFIX, doctorCosmetic, doctorSessionRules, doctorSites, type DoctorState } from '../shared/doctor.ts';
import { getManaged, managedSettings, managedSites } from '../shared/managed.ts';
import { getSchedules, nextBoundary, SCHEDULE_ALARM, type Schedules } from '../shared/profiles.ts';
import { PAUSED_KEY, pausedRules } from './pause.ts';
import { privacyRules } from './privacy.ts';
import { loadContentIndex } from '../shared/content.ts';
import { DYNAMIC, inRange, SESSION, SYSTEM_RULES, type Range } from '../shared/ids.ts';
import { defaultMode, PRESETS } from '../shared/modes.ts';
import { loadRulesetIndex, manifestRulesets, rulesetCost } from '../shared/rulesets.ts';
import { applyStorageAccessLevels, getSettings, getSites, getSubscriptions, setStatus, type ReconcilerStatus, type Settings, type Sites } from '../shared/storage.ts';
import {
  actionPresentation,
  blockadeRules,
  desiredContentScripts,
  desiredRulesets,
  hashOf,
  layerScope,
  normalizeContentScript,
  siteSwitchRules,
  stableJson,
} from './desired.ts';
import { READY_KEY } from '../shared/runtimeCosmetic.ts';
import { refillRuntimeCosmetic } from './runtimeData.ts';
import { applyBundledRules, applyListAlarm, applyScriptletSets, bundledScriptlets, listFetchRules, type ScriptletSet } from './lists/apply.ts';
import { ensureSubscriptionUnits, writeSubscriptionStatus, type SubscriptionUnit } from './lists/subscriptions.ts';
import type { BundledUnit } from './lists/compile.ts';
import type { ContentIndex } from '../shared/content.ts';
import { loadCatalog } from './lists/catalog.ts';
import { ensureBundledUnits } from './lists/compile.ts';
import { PROCEED_KEY, proceedRules, strictRules, type Proceed } from './strict.ts';
import { applyContextMenu } from './tools.ts';
import { compileFirewall } from './firewall/compile.ts';
import { getEffectiveFirewall } from '../shared/firewallStore.ts';
import type { FwRule } from './firewall/model.ts';
import { ensureUserUnit, recordUserFiltersError, type UserUnit } from './userfilters.ts';

type Rule = chrome.declarativeNetRequest.Rule;
const dnr = () => chrome.declarativeNetRequest;

// Rebuildable: only orders runs within one worker lifetime.
let queue: Promise<unknown> = Promise.resolve();

export function reconcile(reason: string): Promise<ReconcilerStatus> {
  const run = queue.then(
    () => runOnce(reason),
    () => runOnce(reason),
  );
  queue = run.catch(() => undefined);
  return run;
}

// Rebuildable: coalesces content scripts asking for runtime data at once.
let csPending: Promise<void> | undefined;

/**
 * Makes sure the runtime cosmetic data is in storage.session (section 19.3).
 * Content scripts that find `cs:ready` missing ask for this; after a browser
 * start many frames may ask at once, and they share one run.
 */
export function ensureRuntimeCosmetic(): Promise<void> {
  csPending ??= (async () => {
    const ready = (await chrome.storage.session.get(READY_KEY))[READY_KEY];
    if (!ready) await reconcile('cs');
  })().finally(() => (csPending = undefined));
  return csPending;
}

/**
 * The Breakage Doctor's sessions (section 10), for tabs that still exist.
 * A state left by a tab that is gone is removed here.
 */
async function doctorStates(): Promise<DoctorState[]> {
  const keys = (await chrome.storage.local.getKeys()).filter((k) => k.startsWith(DOCTOR_PREFIX));
  if (keys.length === 0) return [];
  const got = await chrome.storage.local.get(keys);
  const out: DoctorState[] = [];
  const stale: string[] = [];
  for (const k of keys) {
    const s = got[k] as DoctorState | undefined;
    if (s?.v === 1 && (await chrome.tabs.get(s.tabId).catch(() => undefined))) out.push(s);
    else stale.push(k);
  }
  if (stale.length) await chrome.storage.local.remove(stale);
  return out;
}

async function runOnce(reason: string): Promise<ReconcilerStatus> {
  const [userSettings, userSites, index, contentIndex, doctors, managed, paused, schedules] = await Promise.all([
    getSettings(),
    getSites(),
    loadRulesetIndex(),
    loadContentIndex(),
    doctorStates(),
    getManaged(),
    pausedTabs(),
    getSchedules(),
  ]);
  // What an administrator set (storage.managed) is in force over the user's choices.
  const settings = managedSettings(userSettings, managed);
  const sites = managedSites(userSites, managed);
  // Content scripts and runtime data see the Doctor's probes as site switches (section 10); network rules do not.
  const contentSites = doctorSites(sites, doctors);
  const wanted = desiredRulesets(settings, manifestRulesets());
  const siteRules = siteSwitchRules(sites);
  const blockade = blockadeRules(settings, chrome.runtime.id);
  const refused: ReconcilerStatus['refused'] = [];
  let error: string | undefined;
  let contentScripts = 0;
  let userUnit: UserUnit | undefined;
  let bundledHash: string | null = null;
  let firewallHash: string | null = null;
  let scriptsHash: string | null = null;
  const replaceOwner = ownerReplacer();

  try {
    // Full Blockade first: a failure in a later step must not leave the
    // user's text-only choice unapplied.
    await replaceOwner(SYSTEM_RULES.BLOCKADE, blockade);
    await applyActionPresentation(settings);

    // Content scripts may not touch the configuration (section 19.1).
    await applyStorageAccessLevels();
    // "Block element…" in the right-click menu (section 19.5).
    await applyContextMenu(settings.contextMenu !== false);

    // Static rulesets.
    const current = await dnr().getEnabledRulesets();
    const toEnable = wanted.filter((id) => !current.includes(id));
    const toDisable = current.filter((id) => !wanted.includes(id));
    if (toEnable.length || toDisable.length) {
      const available = await dnr().getAvailableStaticRuleCount();
      const freed = toDisable.reduce((n, id) => n + rulesetCost(index, id).rules, 0);
      const check = checkStaticBudget(
        wanted.map((id) => rulesetCost(index, id)),
        current.filter((id) => !toDisable.includes(id)),
        available + freed,
      );
      if (check.ok) {
        await dnr().updateEnabledRulesets({ enableRulesetIds: toEnable, disableRulesetIds: toDisable });
      } else {
        refused.push({ ids: toEnable, reason: check.reason ?? 'over budget' });
        if (toDisable.length) await dnr().updateEnabledRulesets({ disableRulesetIds: toDisable });
      }
    }

    // Dynamic rules, one owner at a time.
    await replaceOwner(DYNAMIC.SITE_SWITCHES, siteRules);

    // The per-site firewall (section 7), and the alarm that ends its expiring rules.
    const firewall = await getEffectiveFirewall();
    await replaceOwner(DYNAMIC.FIREWALL, compileFirewall(firewall));
    await applyFirewallAlarm(firewall);
    firewallHash = hashOf(compileFirewall(firewall));

    // The privacy switches (section 11).
    await replaceOwner(SYSTEM_RULES.PRIVACY, privacyRules(settings.privacy));

    // The user's own filters (section 19.2). A failed compile keeps the
    // rules of the last good one and is reported.
    try {
      userUnit = await ensureUserUnit();
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      await recordUserFiltersError(msg);
      throw new Error(`user filters: ${msg}`);
    }

    // Updates of the bundled lists (section 21), for the rulesets that are
    // actually enabled.
    const enabledNow = await dnr().getEnabledRulesets();
    const catalog = await loadCatalog();
    const bundled = await ensureBundledUnits(catalog, enabledNow, !!chrome.userScripts);
    // Subscribed lists (section 12), in the user's order, with what is left of the budget.
    const { units: subs, status: subStatus } = await ensureSubscriptionUnits(!!chrome.userScripts);
    bundledHash = hashOf([[...bundled].map(([id, u]) => [id, u.hash]), subs.map((u) => u.hash)]);

    // Pages read the runtime cosmetic data at document_start: refresh it
    // before the slower rule steps, so a page loaded now already gets it.
    const refill = await refillRuntimeCosmetic({
      user: userUnit.cs,
      lists: [...[...bundled].map(([id, u]) => [id, u.cs] as [string, Record<string, unknown>]), ...subs.map((u) => [`sub-${u.slot}`, u.cs] as [string, Record<string, unknown>])],
      switches: switchesRecord(contentSites, settings),
      doctor: doctorCosmetic(doctors),
    });
    if (refill.overBudget) throw new Error('runtime cosmetic data over budget');
    await writeSubscriptionStatus(subStatus, subs.filter((u) => refill.left.includes(`sub-${u.slot}`)).map((u) => u.url));

    await replaceOwner(DYNAMIC.USER_FILTERS, userUnit.dnr);
    await replaceOwner(SYSTEM_RULES.LIST_FETCH, listFetchRules(catalog, chrome.runtime.id, (await getSubscriptions()).map((x) => x.url)));
    await applyBundledRules(bundled, replaceOwner);
    await replaceOwner(
      DYNAMIC.SUBSCRIPTIONS,
      subs.flatMap((u) => u.dnr),
    );

    // Strict blocking of documents (section 8).
    await replaceOwner(
      SYSTEM_RULES.STRICT,
      await strictRules(settings, manifestRulesets().map((r) => r.id), enabledNow, new Map([...bundled].map(([id, u]) => [id, u.strict])), userUnit.dnr, subs.flatMap((u) => u.strict)),
    );
    const proceed = ((await chrome.storage.local.get(PROCEED_KEY))[PROCEED_KEY] as Proceed[] | undefined) ?? [];
    await replaceSessionOwner(SESSION.STRICT_PROCEED, proceedRules(proceed));
    // The Breakage Doctor's network probes, per tab (section 10).
    await replaceSessionOwner(SESSION.DOCTOR, doctorSessionRules(doctors));
    // "Pause on this tab" (section 11).
    await replaceSessionOwner(SESSION.TAB_OVERRIDES, pausedRules(paused));

    // Content scripts (cosmetic filtering, scriptlets). Scriptlets that are
    // not packaged (updated lists, the user's own, subscriptions, the user's
    // exceptions to a bundled list's) run as user scripts where "Allow User
    // Scripts" is on (D8, sections 19.2 and 21.4).
    const omit = await applyScriptletSets(await scriptletSets(bundled, userUnit, subs, enabledNow, contentIndex), layerScope(contentSites, settings, 'scriptlets'));
    const scripts = desiredContentScripts(contentIndex, enabledNow, contentSites, omit, settings);
    await replaceContentScripts(scripts);
    contentScripts = scripts.length;
    scriptsHash = hashOf(scripts.map(normalizeContentScript));

    // Profiles on a schedule (section 11): an alarm at the next window boundary.
    await applyScheduleAlarm(schedules);

    await applyListAlarm(settings, catalog, enabledNow);
  } catch (err) {
    error = String((err as Error)?.message ?? err);
  }

  const status: ReconcilerStatus = {
    at: Date.now(),
    reason,
    ok: !error && refused.length === 0,
    ...(error ? { error } : {}),
    refused,
    enabledRulesets: await dnr().getEnabledRulesets().catch(() => []),
    dynamicRules: await replaceOwner.count().catch(() => 0),
    contentScripts,
    // The setting, not the rules: they carry the extension id, which differs per install.
    desiredHash: hashOf({
      wanted,
      siteRules,
      blockade: settings.blockade === true,
      privacy: privacyRules(settings.privacy),
      firewall: firewallHash,
      user: userUnit?.hash ?? null,
      bundled: bundledHash,
      scripts: scriptsHash,
    }),
    build: await buildText(),
  };
  await setStatus(status);
  return status;
}

/**
 * Makes the registered `hz-*` content scripts equal to `wanted`: unchanged
 * ones stay, changed ones are re-registered, others removed. Other ids (none
 * in production; test probes) are left alone.
 */
async function replaceContentScripts(wanted: chrome.scripting.RegisteredContentScript[]): Promise<void> {
  const current = (await chrome.scripting.getRegisteredContentScripts()).filter((s) => s.id.startsWith('hz-'));
  const key = (s: chrome.scripting.RegisteredContentScript) => stableJson(normalizeContentScript(s));
  const wantedById = new Map(wanted.map((s) => [s.id, s]));
  const currentById = new Map(current.map((s) => [s.id, s]));
  const remove = current.filter((s) => !wantedById.has(s.id) || key(s) !== key(wantedById.get(s.id)!)).map((s) => s.id);
  const add = wanted.filter((s) => !currentById.has(s.id) || remove.includes(s.id));
  if (remove.length) await chrome.scripting.unregisterContentScripts({ ids: remove });
  if (add.length === 0) return;
  try {
    await chrome.scripting.registerContentScripts(add);
  } catch {
    // One bad script must not cost all of them: register one by one.
    const failed: string[] = [];
    for (const s of add) await chrome.scripting.registerContentScripts([s]).catch(() => failed.push(s.id));
    if (failed.length) throw new Error(`content scripts not registered: ${failed.join(', ')}`);
  }
}

/**
 * Badge colour and tooltip for the current mode. Every run sets them, so they
 * are right after a restart or an update, whatever the browser keeps.
 */
async function applyActionPresentation(settings: Settings): Promise<void> {
  const p = actionPresentation(settings);
  const title = p.blockadeTitle ? chrome.i18n.getMessage('actionTitleBlockade') : (chrome.runtime.getManifest().action?.default_title ?? 'HormuzBlocker');
  await chrome.action.setBadgeBackgroundColor({ color: p.badgeColor });
  await chrome.action.setTitle({ title });
}

/**
 * The scriptlet sets that run as user scripts: updated bundled sets, the
 * user's own, each subscription's, and, when the user wrote scriptlet
 * exceptions, every enabled bundled ruleset's set with those exceptions added.
 */
async function scriptletSets(bundled: Map<string, BundledUnit>, user: UserUnit, subs: SubscriptionUnit[], enabled: string[], contentIndex: ContentIndex): Promise<ScriptletSet[]> {
  const out: ScriptletSet[] = [];
  const exceptions = user.scriptlets.filter((x) => x.exception);
  for (const id of enabled) {
    const updated = bundled.get(id)?.scriptlets;
    const packaged = !!contentIndex.scriptlets.rulesets[id];
    if (updated) out.push({ id, trusted: true, scriptlets: [...updated, ...exceptions], replacesPackaged: true });
    else if (exceptions.length && packaged) out.push({ id, trusted: true, scriptlets: [...(await bundledScriptlets(id)), ...exceptions], replacesPackaged: true });
  }
  if (user.scriptlets.some((x) => !x.exception)) out.push({ id: 'user', trusted: true, scriptlets: user.scriptlets, replacesPackaged: false });
  for (const u of subs) if (u.scriptlets.some((x) => !x.exception)) out.push({ id: `sub-${u.slot}`, trusted: u.trusted, scriptlets: u.scriptlets, replacesPackaged: false });
  return out;
}

export const FIREWALL_ALARM = 'hz-firewall';

/** An alarm at the next moment a schedule's window opens or closes (section 11). */
async function applyScheduleAlarm(sch: Schedules): Promise<void> {
  const next = nextBoundary(sch, Date.now());
  if (next === undefined) {
    await chrome.alarms.clear(SCHEDULE_ALARM);
    return;
  }
  const cur = await chrome.alarms.get(SCHEDULE_ALARM);
  if (cur?.scheduledTime === next) return;
  await chrome.alarms.create(SCHEDULE_ALARM, { when: next });
}

/** Tabs paused with "Pause on this tab" that still exist. */
async function pausedTabs(): Promise<number[]> {
  const ids = ((await chrome.storage.local.get(PAUSED_KEY))[PAUSED_KEY] as number[] | undefined) ?? [];
  const live: number[] = [];
  for (const id of ids) if (await chrome.tabs.get(id).catch(() => undefined)) live.push(id);
  return live;
}

/** An alarm at the earliest expiry of a firewall rule (section 7); none without one. */
async function applyFirewallAlarm(rules: FwRule[]): Promise<void> {
  const next = Math.min(...rules.map((r) => r.expiresAt ?? Infinity));
  if (!Number.isFinite(next)) {
    await chrome.alarms.clear(FIREWALL_ALARM);
    return;
  }
  const cur = await chrome.alarms.get(FIREWALL_ALARM);
  if (cur?.scheduledTime === next) return;
  await chrome.alarms.create(FIREWALL_ALARM, { when: next });
}

/** Replaces one owner's session rules in a single update, if they differ. */
async function replaceSessionOwner(range: Range, rules: Rule[]): Promise<void> {
  const existing = (await dnr().getSessionRules()).filter((r) => inRange(r.id, range));
  const norm = (rs: Rule[]) => stableJson([...rs].sort((a, b) => a.id - b.id));
  if (norm(existing) === norm(rules)) return;
  await dnr().updateSessionRules({ removeRuleIds: existing.map((r) => r.id), addRules: rules });
}

/**
 * The list layers for cosmetic.js (section 8): the default mode's, and each
 * site's own where it sets them. Changes with the sites and the default mode.
 */
function switchesRecord(sites: Sites, settings: Settings): unknown {
  const d = PRESETS[defaultMode(settings)];
  const s: Record<string, { cosmetic?: boolean; generic?: boolean }> = {};
  for (const [k, v] of Object.entries(sites)) {
    if (v.network === false || (v.cosmetic === undefined && v.generic === undefined)) continue;
    s[k] = { ...(v.cosmetic !== undefined ? { cosmetic: v.cosmetic } : {}), ...(v.generic !== undefined ? { generic: v.generic } : {}) };
  }
  return { d: { cosmetic: d.cosmetic, generic: d.generic }, s };
}

/** Replaces one owner's dynamic rules in a single atomic update, if they differ. */
/**
 * Replaces owners' dynamic rules, each in a single atomic update, if they
 * differ. One instance per run reads the browser's rules once and keeps its
 * copy current: the strict-blocking rules alone are about 2 MB, so reading
 * them for every owner made each run slow.
 */
function ownerReplacer(): ((range: Range, rules: Rule[]) => Promise<void>) & { count(): Promise<number> } {
  let current: Promise<Rule[]> | undefined;
  const norm = (rs: Rule[]) => stableJson([...rs].sort((a, b) => a.id - b.id));
  const replace = async (range: Range, rules: Rule[]) => {
    current ??= dnr().getDynamicRules();
    const all = await current;
    const existing = all.filter((r) => inRange(r.id, range));
    if (norm(existing) === norm(rules)) return;
    try {
      await dnr().updateDynamicRules({ removeRuleIds: existing.map((r) => r.id), addRules: rules });
    } catch (err) {
      current = undefined;
      throw err;
    }
    current = Promise.resolve([...all.filter((r) => !inRange(r.id, range)), ...rules]);
  };
  return Object.assign(replace, { count: async () => (await (current ??= dnr().getDynamicRules())).length });
}
