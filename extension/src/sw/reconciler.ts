// The reconciler (DESIGN.md section 12): makes the browser's rules match the
// stored configuration. The only code that changes DNR state, and the one that
// sets the toolbar button's badge colour and title from it.
//
// Each run recomputes the desired state from storage and diffs it against what
// the browser reports, so a run that is killed half-way is repaired by the
// next. Runs are serialised through one promise queue.

import { checkStaticBudget } from '../shared/budgets.ts';
import { loadContentIndex } from '../shared/content.ts';
import { DYNAMIC, inRange, SYSTEM_RULES, type Range } from '../shared/ids.ts';
import { loadRulesetIndex, manifestRulesets, rulesetCost } from '../shared/rulesets.ts';
import { applyStorageAccessLevels, getSettings, getSites, setStatus, type ReconcilerStatus, type Settings } from '../shared/storage.ts';
import {
  actionPresentation,
  blockadeRules,
  desiredContentScripts,
  desiredRulesets,
  hashOf,
  normalizeContentScript,
  siteSwitchRules,
  stableJson,
} from './desired.ts';
import { READY_KEY } from '../shared/runtimeCosmetic.ts';
import { refillRuntimeCosmetic } from './runtimeData.ts';
import { applyBundledRules, applyListAlarm, applyUpdatedScriptlets, listFetchRules } from './lists/apply.ts';
import { loadCatalog } from './lists/catalog.ts';
import { ensureBundledUnits } from './lists/compile.ts';
import { applyContextMenu } from './tools.ts';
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

async function runOnce(reason: string): Promise<ReconcilerStatus> {
  const [settings, sites, index, contentIndex] = await Promise.all([getSettings(), getSites(), loadRulesetIndex(), loadContentIndex()]);
  const wanted = desiredRulesets(settings, manifestRulesets());
  const siteRules = siteSwitchRules(sites);
  const blockade = blockadeRules(settings, chrome.runtime.id);
  const refused: ReconcilerStatus['refused'] = [];
  let error: string | undefined;
  let contentScripts = 0;
  let userUnit: UserUnit | undefined;
  let bundledHash: string | null = null;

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

    // The user's own filters (section 19.2). A failed compile keeps the
    // rules of the last good one and is reported.
    try {
      userUnit = await ensureUserUnit();
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      await recordUserFiltersError(msg);
      throw new Error(`user filters: ${msg}`);
    }
    await replaceOwner(DYNAMIC.USER_FILTERS, userUnit.dnr);

    // Updates of the bundled lists (section 21), for the rulesets that are
    // actually enabled.
    const enabledNow = await dnr().getEnabledRulesets();
    const catalog = await loadCatalog();
    await replaceOwner(SYSTEM_RULES.LIST_FETCH, listFetchRules(catalog, chrome.runtime.id));
    const bundled = await ensureBundledUnits(catalog, enabledNow, !!chrome.userScripts);
    bundledHash = hashOf([...bundled].map(([id, u]) => [id, u.hash]));
    await applyBundledRules(bundled, replaceOwner);

    const refill = await refillRuntimeCosmetic({ user: userUnit.cs, bundled: Object.fromEntries([...bundled].map(([id, u]) => [id, u.cs])) });
    if (refill.overBudget) throw new Error('runtime cosmetic data over budget');

    // Content scripts (cosmetic filtering, scriptlets), with updated
    // scriptlet sets as user scripts where "Allow User Scripts" is on.
    const omit = await applyUpdatedScriptlets(bundled, sites);
    const scripts = desiredContentScripts(contentIndex, enabledNow, sites, omit);
    await replaceContentScripts(scripts);
    contentScripts = scripts.length;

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
    dynamicRules: (await dnr().getDynamicRules().catch(() => [])).length,
    contentScripts,
    // The setting, not the rules: they carry the extension id, which differs per install.
    desiredHash: hashOf({ wanted, siteRules, blockade: settings.blockade === true, user: userUnit?.hash ?? null, bundled: bundledHash }),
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

/** Replaces one owner's dynamic rules in a single atomic update, if they differ. */
async function replaceOwner(range: Range, rules: Rule[]): Promise<void> {
  const existing = (await dnr().getDynamicRules()).filter((r) => inRange(r.id, range));
  const norm = (rs: Rule[]) => stableJson([...rs].sort((a, b) => a.id - b.id));
  if (norm(existing) === norm(rules)) return;
  await dnr().updateDynamicRules({ removeRuleIds: existing.map((r) => r.id), addRules: rules });
}
