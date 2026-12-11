// Subscribed lists (DESIGN.md sections 12, 6 and 21), the compile job: each
// enabled subscription with downloaded texts is compiled into its slot's id
// range, in the order the user arranged them, each with what is left of the
// subscriptions' share of the dynamic rule budget. A list that does not fit is
// cut at the boundary by the compiler, which reports the cut filters as
// over-budget. Units are reused while their hash matches (texts, trust, the
// budget they were given), so reordering two subscriptions recompiles them.

import { SUBSCRIPTION_LIMITS } from '../../shared/budgets.ts';
import { compileLists, compilerVersion, loadResources, type ScriptletFilter } from '../../shared/compiler.ts';
import { idbGet, idbPut } from '../../shared/idb.ts';
import { subscriptionSlot } from '../../shared/ids.ts';
import { cosmeticDelta, type Delta } from '../../shared/listDelta.ts';
import { joinParts, resolveIncludes } from '../../shared/listText.ts';
import { entryOf } from '../../shared/runtimeCosmetic.ts';
import { getSubscriptions, getSubscriptionsState, getSubscriptionsStatus, KEYS, type Subscription, type SubscriptionStatus } from '../../shared/storage.ts';
import { strictHosts } from '../../shared/strict.ts';
import { sha256Hex } from '../../shared/userFilters.ts';
import { refusedRegexes } from '../userfilters.ts';

type Rule = chrome.declarativeNetRequest.Rule;

export interface SubscriptionUnit {
  hash: string;
  url: string;
  slot: number;
  trusted: boolean;
  dnr: Rule[];
  /** map[i] lists the filters of dnr[i] (the logger's tier 1 and 2, section 9). */
  map: string[];
  /** Cosmetic data per key, as a delta from nothing (section 19.3, `d`); generic filters under "*". */
  cs: Record<string, Delta>;
  scriptlets: ScriptletFilter[];
  strict: string[];
  title?: string;
  counts: NonNullable<SubscriptionStatus['counts']>;
  dropped: Record<string, number>;
}

const FORMAT = 2;

/** The `d` records of a list compiled on its own: its specific filters per host, its generic ones under "*". */
export function subscriptionCosmetic(content: { hide: Parameters<typeof cosmeticDelta>[1]['hide']; cosmeticOff?: { kind: string; hosts: string[] }[] }): Record<string, Delta> {
  const out = cosmeticDelta({ hide: [] }, content);
  const star: Delta = {};
  for (const f of content.hide) {
    if ((f.hosts.include ?? []).length || f.procedural || f.action) continue;
    (f.exception ? (star.x ??= []) : (star.s ??= [])).push(entryOf(f));
  }
  if (star.s || star.x) out['*'] = star;
  return out;
}

async function compileOne(sub: Subscription, texts: Record<string, string>, left: { rules: number; regex: number; unsafe: number }, hash: string): Promise<SubscriptionUnit> {
  const text = async (url: string): Promise<string> => {
    const t = await idbGet<string>('listText', url);
    if (t === undefined || (await sha256Hex(t)) !== texts[url]) throw new Error(`missing-text:${url}`);
    return t;
  };
  const resolved = (await resolveIncludes(await text(sub.url), sub.url, text)).text;
  const id = `sub-${sub.slot}`;
  const lists = [{ id, text: joinParts([{ url: sub.url, text: resolved }]) }];
  const range = subscriptionSlot(sub.slot);
  const options = {
    idBase: range.min,
    priorityOffset: 0,
    maxRules: Math.max(0, Math.min(left.rules, range.max - range.min + 1)),
    maxRegex: Math.max(0, left.regex),
    maxUnsafe: Math.max(0, left.unsafe),
    merge: true,
    trusted: sub.trusted,
    resources: await loadResources(),
  };
  let result = await compileLists(lists, options);
  const refused = await refusedRegexes(result.dnr);
  if (Object.keys(refused).length) result = await compileLists(lists, { ...options, rejectedRegex: refused });
  const dropped: Record<string, number> = {};
  for (const d of result.report.dropped) dropped[d.reason] = (dropped[d.reason] ?? 0) + 1;
  const title = /^!\s*Title\s*:\s*(.+)$/im.exec(resolved.slice(0, 8_192))?.[1]?.trim();
  return {
    hash,
    url: sub.url,
    slot: sub.slot,
    trusted: sub.trusted,
    dnr: result.dnr,
    map: result.map,
    cs: subscriptionCosmetic(result.content),
    scriptlets: result.content.scriptlets,
    strict: strictHosts(result.dnr),
    ...(title ? { title } : {}),
    counts: {
      lines: result.report.lines,
      networkIn: result.report.networkIn,
      rules: result.dnr.length,
      merged: (result.report as { merged?: number }).merged ?? 0,
      dropped: result.report.dropped.length,
      overBudget: result.report.dropped.filter((d) => d.reason.endsWith('over-budget')).length,
      cosmetic: result.content.hide.length,
      scriptlets: result.content.scriptlets.length,
    },
    dropped,
  };
}

/**
 * Units for the enabled subscriptions, in the user's order, and their status.
 * The caller writes the status (`writeSubscriptionStatus`) once it knows
 * whether each list's hiding data fitted.
 */
export async function ensureSubscriptionUnits(userScripts: boolean): Promise<{ units: SubscriptionUnit[]; status: Record<string, SubscriptionStatus> }> {
  const subs = await getSubscriptions();
  const state = await getSubscriptionsState();
  const prev = await getSubscriptionsStatus();
  const compiler = await compilerVersion();
  const left = { rules: SUBSCRIPTION_LIMITS.RULES, regex: SUBSCRIPTION_LIMITS.REGEX, unsafe: SUBSCRIPTION_LIMITS.UNSAFE };
  const units: SubscriptionUnit[] = [];
  const status: Record<string, SubscriptionStatus> = {};
  const now = Date.now();
  for (const sub of subs) {
    if (!sub.enabled) continue;
    const texts = state[sub.url]?.texts;
    if (!texts) {
      status[sub.url] = { ...(prev[sub.url]?.title ? { title: prev[sub.url]!.title! } : {}), state: 'waiting', at: now };
      continue;
    }
    const hash = await sha256Hex(JSON.stringify({ FORMAT, texts, compiler, trusted: sub.trusted, slot: sub.slot, left }));
    const key = `sub:${sub.url}`;
    let unit = await idbGet<SubscriptionUnit>('listUnits', key).catch(() => undefined);
    if (unit?.hash !== hash) {
      try {
        unit = await compileOne(sub, texts, left, hash);
        await idbPut('listUnits', key, unit);
      } catch (err) {
        status[sub.url] = { state: 'error', error: String((err as Error)?.message ?? err), at: now };
        continue;
      }
    }
    left.rules -= unit.dnr.length;
    left.regex -= unit.dnr.filter((r) => r.condition.regexFilter !== undefined).length;
    left.unsafe -= unit.dnr.filter((r) => r.action.type === 'redirect' || r.action.type === 'modifyHeaders').length;
    units.push(unit);
    status[sub.url] = {
      state: unit.counts.overBudget ? 'over-budget' : 'ok',
      ...(unit.title ? { title: unit.title } : {}),
      at: now,
      counts: unit.counts,
      dropped: unit.dropped,
      scriptlets: unit.scriptlets.some((x) => !x.exception) ? (userScripts ? 'active' : 'needs-user-scripts') : 'none',
    };
  }
  return { units, status };
}

/** Writes the status, marking lists whose hiding data was left out for the 8 MB limit (section 6). Only when it changed. */
export async function writeSubscriptionStatus(status: Record<string, SubscriptionStatus>, cosmeticLeft: string[]): Promise<void> {
  for (const u of cosmeticLeft) {
    const s = status[u];
    if (s?.counts) s.counts.cosmeticOverBudget = true;
  }
  const prev = await getSubscriptionsStatus();
  const strip = (x: Record<string, SubscriptionStatus>) => JSON.stringify(Object.entries(x).map(([k, v]) => [k, { ...v, at: 0 }]));
  if (strip(status) !== strip(prev)) await chrome.storage.local.set({ [KEYS.subscriptionsStatus]: status });
}
