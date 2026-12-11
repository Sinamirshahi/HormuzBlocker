// Configuration as text (DESIGN.md section 11): one JSON file with the
// settings, sites, firewall rules (as text lines), the user's filters (as
// text), subscriptions, profiles and schedules. Import checks everything and
// shows what would change before anything is written. Also reads a uBlock
// Origin backup: its "My filters", "My rules" and trusted sites.

import { FW_PERMANENT, FW_TEMPORARY } from './firewallStore.ts';
import { PROFILES_KEY, SCHEDULES_KEY, validTime, type Profile, type Schedule, type Schedules } from './profiles.ts';
import { KEYS, withConfigLock, type Settings, type SiteSettings, type Sites, type Subscription } from './storage.ts';
import { formatRule, parseRules, type FwRule } from '../sw/firewall/model.ts';

export const CONFIG_FORMAT = 'hormuzblocker-config';
export const CONFIG_VERSION = 1;

export interface ConfigFile {
  format: typeof CONFIG_FORMAT;
  version: number;
  exportedAt?: string;
  extension?: string;
  settings: Omit<Settings, 'schemaVersion'>;
  sites: Sites;
  /** Permanent firewall rules, one per line, as in the Firewall tab. */
  firewall: string[];
  /** The user's filters, as in My filters. */
  userFilters: string;
  subscriptions: { url: string; enabled: boolean; trusted: boolean }[];
  profiles: Profile[];
  schedules: Schedules;
}

/** What the import would write, section by section. */
export interface ImportPlan {
  source: 'hormuzblocker' | 'ubo';
  settings?: Settings;
  sites?: Sites;
  firewall?: FwRule[];
  userFilters?: string;
  subscriptions?: Subscription[];
  profiles?: Profile[];
  schedules?: Schedules;
  /** Lines or entries that were left out, with why. */
  skipped: { what: string; reason: string }[];
}

export interface Current {
  settings: Settings;
  sites: Sites;
  firewall: FwRule[];
  userFilters: string;
  subscriptions: Subscription[];
  profiles: Profile[];
  schedules: Schedules;
}

export async function readCurrent(): Promise<Current> {
  const got = await chrome.storage.local.get([KEYS.settings, KEYS.sites, FW_PERMANENT, KEYS.userFilters, KEYS.subscriptions, PROFILES_KEY, SCHEDULES_KEY]);
  return {
    settings: (got[KEYS.settings] as Settings | undefined) ?? { schemaVersion: 1 },
    sites: (got[KEYS.sites] as Sites | undefined) ?? {},
    firewall: (got[FW_PERMANENT] as FwRule[] | undefined) ?? [],
    userFilters: (got[KEYS.userFilters] as { text?: string } | undefined)?.text ?? '',
    subscriptions: (got[KEYS.subscriptions] as Subscription[] | undefined) ?? [],
    profiles: (got[PROFILES_KEY] as Profile[] | undefined) ?? [],
    schedules: (got[SCHEDULES_KEY] as Schedules | undefined) ?? { items: [] },
  };
}

export function exportConfig(c: Current, extensionVersion: string, now = new Date()): ConfigFile {
  const { schemaVersion: _v, ...settings } = c.settings;
  return {
    format: CONFIG_FORMAT,
    version: CONFIG_VERSION,
    exportedAt: now.toISOString(),
    extension: extensionVersion,
    settings,
    sites: c.sites,
    firewall: c.firewall.filter((r) => !r.expiresAt).map(formatRule),
    userFilters: c.userFilters,
    subscriptions: c.subscriptions.map((s) => ({ url: s.url, enabled: s.enabled, trusted: s.trusted })),
    profiles: c.profiles,
    schedules: c.schedules,
  };
}

// ---------------------------------------------------------------------------
// Checking an imported file: everything is data from outside.

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const HOST = /^[a-z0-9.-]+$/;
const MODES = ['basic', 'standard', 'complete'];

function checkSettings(v: unknown, skipped: ImportPlan['skipped']): Settings {
  const out: Settings = { schemaVersion: 1 };
  if (!isObj(v)) return out;
  const bool = (k: 'blockade' | 'contextMenu' | 'strictBlocking') => {
    if (typeof v[k] === 'boolean') out[k] = v[k] as boolean;
  };
  bool('blockade');
  bool('contextMenu');
  bool('strictBlocking');
  if (isStrArr(v['enabledRulesets'])) out.enabledRulesets = v['enabledRulesets'];
  if (v['listUpdates'] === 'auto' || v['listUpdates'] === 'manual') out.listUpdates = v['listUpdates'];
  if (typeof v['mode'] === 'string' && MODES.includes(v['mode'])) out.mode = v['mode'] as NonNullable<Settings['mode']>;
  if (isStrArr(v['strictExempt'])) out.strictExempt = v['strictExempt'].filter((h) => HOST.test(h));
  if (v['journal'] === 'off' || v['journal'] === 'logger' || v['journal'] === 'always') out.journal = v['journal'];
  if (typeof v['activeProfile'] === 'string') out.activeProfile = v['activeProfile'];
  if (isObj(v['privacy'])) {
    const p = v['privacy'];
    out.privacy = {};
    for (const k of ['stripParams', 'gpc', 'blockPings'] as const) if (typeof p[k] === 'boolean') out.privacy[k] = p[k] as boolean;
  }
  const known = ['blockade', 'contextMenu', 'strictBlocking', 'enabledRulesets', 'listUpdates', 'mode', 'strictExempt', 'journal', 'activeProfile', 'privacy', 'schemaVersion'];
  for (const k of Object.keys(v)) if (!known.includes(k)) skipped.push({ what: `settings.${k}`, reason: 'unknown' });
  return out;
}

function checkSites(v: unknown, skipped: ImportPlan['skipped']): Sites {
  const out: Sites = {};
  if (!isObj(v)) return out;
  for (const [host, s] of Object.entries(v)) {
    if (!HOST.test(host) || !isObj(s)) {
      skipped.push({ what: `sites.${host}`, reason: 'invalid' });
      continue;
    }
    const site: SiteSettings = {};
    for (const k of ['network', 'cosmetic', 'generic', 'scriptlets'] as const) if (typeof s[k] === 'boolean') site[k] = s[k] as boolean;
    out[host] = site;
  }
  return out;
}

function checkProfiles(v: unknown, skipped: ImportPlan['skipped']): Profile[] {
  if (!Array.isArray(v)) return [];
  const out: Profile[] = [];
  for (const p of v) {
    if (!isObj(p) || typeof p['id'] !== 'string' || typeof p['name'] !== 'string') {
      skipped.push({ what: 'profile', reason: 'invalid' });
      continue;
    }
    const settings = checkSettings({ enabledRulesets: p['enabledRulesets'], mode: p['mode'], privacy: p['privacy'] }, skipped);
    out.push({
      id: p['id'],
      name: p['name'].slice(0, 100),
      ...(settings.enabledRulesets ? { enabledRulesets: settings.enabledRulesets } : {}),
      ...(settings.mode ? { mode: settings.mode } : {}),
      ...(settings.privacy ? { privacy: settings.privacy } : {}),
      firewall: isStrArr(p['firewall']) ? parseRules(p['firewall'].join('\n')).rules.filter((r) => r.scope === '*').map(formatRule) : [],
    });
  }
  return out;
}

function checkSchedules(v: unknown, profiles: Profile[], skipped: ImportPlan['skipped']): Schedules {
  if (!isObj(v)) return { items: [] };
  const ids = new Set(profiles.map((p) => p.id));
  const items: Schedule[] = [];
  for (const s of Array.isArray(v['items']) ? v['items'] : []) {
    if (!isObj(s) || typeof s['id'] !== 'string' || typeof s['profile'] !== 'string' || !ids.has(s['profile']) || typeof s['from'] !== 'string' || typeof s['to'] !== 'string' || !validTime(s['from']) || !validTime(s['to'])) {
      skipped.push({ what: 'schedule', reason: 'invalid' });
      continue;
    }
    const days = Array.isArray(s['days']) ? s['days'].filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6) : [];
    items.push({ id: s['id'], profile: s['profile'], days, from: s['from'], to: s['to'] });
  }
  return { items, ...(typeof v['otherwise'] === 'string' && ids.has(v['otherwise']) ? { otherwise: v['otherwise'] } : {}) };
}

function checkSubscriptions(v: unknown, skipped: ImportPlan['skipped'], allowHttp: boolean): Subscription[] {
  if (!Array.isArray(v)) return [];
  const out: Subscription[] = [];
  for (const s of v) {
    let url: URL | undefined;
    try {
      url = isObj(s) && typeof s['url'] === 'string' ? new URL(s['url']) : undefined;
    } catch {
      url = undefined;
    }
    if (!isObj(s) || !url || !(url.protocol === 'https:' || (allowHttp && url.protocol === 'http:')) || out.some((x) => x.url === url.href)) {
      skipped.push({ what: 'subscription', reason: 'invalid' });
      continue;
    }
    if (out.length >= 16) {
      skipped.push({ what: url.href, reason: 'too-many-subscriptions' });
      continue;
    }
    out.push({ url: url.href, slot: out.length, enabled: s['enabled'] !== false, trusted: s['trusted'] === true, added: Date.now() });
  }
  return out;
}

/** uBO's backup file (Settings → Back up to file). */
function fromUbo(v: Record<string, unknown>): ImportPlan {
  const skipped: ImportPlan['skipped'] = [];
  const plan: ImportPlan = { source: 'ubo', skipped };
  if (typeof v['userFilters'] === 'string') plan.userFilters = v['userFilters'];
  if (typeof v['dynamicFilteringString'] === 'string') {
    const r = parseRules(v['dynamicFilteringString']);
    plan.firewall = r.rules;
    for (const s of r.skipped) skipped.push({ what: s.line, reason: s.reason });
  }
  // Trusted sites: uBO's "whitelist" (an array, or a newline-separated string in older backups).
  const wl = Array.isArray(v['whitelist']) ? v['whitelist'] : typeof v['netWhitelist'] === 'string' ? v['netWhitelist'].split('\n') : [];
  const sites: Sites = {};
  for (const raw of wl) {
    const h = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!h || h.startsWith('#')) continue;
    if (HOST.test(h) && h.includes('.')) sites[h] = { network: false };
    else skipped.push({ what: h, reason: 'not-a-hostname' });
  }
  if (Object.keys(sites).length) plan.sites = sites;
  return plan;
}

/**
 * Reads an imported file: ours, or a uBO backup. Returns the plan, or an
 * error for a file that is neither.
 */
export function parseImport(text: string, opts: { allowHttp?: boolean } = {}): ImportPlan | { error: string } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { error: 'not-json' };
  }
  if (!isObj(v)) return { error: 'not-a-config' };
  if (v['format'] !== CONFIG_FORMAT) {
    if ('userFilters' in v || 'dynamicFilteringString' in v || 'selectedFilterLists' in v) return fromUbo(v);
    return { error: 'not-a-config' };
  }
  if (typeof v['version'] !== 'number' || v['version'] > CONFIG_VERSION) return { error: 'newer-version' };
  const skipped: ImportPlan['skipped'] = [];
  const profiles = checkProfiles(v['profiles'], skipped);
  const fw = parseRules(isStrArr(v['firewall']) ? v['firewall'].join('\n') : '');
  for (const s of fw.skipped) skipped.push({ what: s.line, reason: s.reason });
  return {
    source: 'hormuzblocker',
    settings: checkSettings(v['settings'], skipped),
    sites: checkSites(v['sites'], skipped),
    firewall: fw.rules,
    userFilters: typeof v['userFilters'] === 'string' ? v['userFilters'] : '',
    subscriptions: checkSubscriptions(v['subscriptions'], skipped, opts.allowHttp === true),
    profiles,
    schedules: checkSchedules(v['schedules'], profiles, skipped),
    skipped,
  };
}

// ---------------------------------------------------------------------------
// What changes.

export interface Change {
  section: 'settings' | 'sites' | 'firewall' | 'userFilters' | 'subscriptions' | 'profiles' | 'schedules';
  added: number;
  removed: number;
  /** For settings: the keys that change. */
  keys?: string[];
}

const lines = (t: string) => t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
function setDiff(a: string[], b: string[]): { added: number; removed: number } {
  const A = new Set(a);
  const B = new Set(b);
  return { added: [...B].filter((x) => !A.has(x)).length, removed: [...A].filter((x) => !B.has(x)).length };
}

/** The changes the plan makes to the current configuration (after merging, for a uBO backup). */
export function diffPlan(cur: Current, plan: ImportPlan): Change[] {
  const next = merged(cur, plan);
  const out: Change[] = [];
  const keys = [...new Set([...Object.keys(cur.settings), ...Object.keys(next.settings)])].filter(
    (k) => k !== 'schemaVersion' && JSON.stringify((cur.settings as unknown as Record<string, unknown>)[k]) !== JSON.stringify((next.settings as unknown as Record<string, unknown>)[k]),
  );
  if (keys.length) out.push({ section: 'settings', added: 0, removed: 0, keys });
  const push = (section: Change['section'], d: { added: number; removed: number }) => {
    if (d.added || d.removed) out.push({ section, ...d });
  };
  push('sites', setDiff(Object.entries(cur.sites).map((e) => JSON.stringify(e)), Object.entries(next.sites).map((e) => JSON.stringify(e))));
  push('firewall', setDiff(cur.firewall.map(formatRule), next.firewall.map(formatRule)));
  push('userFilters', setDiff(lines(cur.userFilters), lines(next.userFilters)));
  push('subscriptions', setDiff(cur.subscriptions.map((s) => `${s.url} ${s.enabled} ${s.trusted}`), next.subscriptions.map((s) => `${s.url} ${s.enabled} ${s.trusted}`)));
  push('profiles', setDiff(cur.profiles.map((p) => JSON.stringify(p)), next.profiles.map((p) => JSON.stringify(p))));
  push('schedules', setDiff(cur.schedules.items.map((s) => JSON.stringify(s)).concat(cur.schedules.otherwise ?? []), next.schedules.items.map((s) => JSON.stringify(s)).concat(next.schedules.otherwise ?? [])));
  return out;
}

/**
 * The configuration after the import. Our own file replaces every section.
 * A uBO backup adds: its filters after the user's, its rules over the same
 * cells, its trusted sites.
 */
export function merged(cur: Current, plan: ImportPlan): Current {
  if (plan.source === 'hormuzblocker') {
    return {
      settings: { ...(plan.settings ?? { schemaVersion: 1 }), schemaVersion: cur.settings.schemaVersion },
      sites: plan.sites ?? {},
      firewall: plan.firewall ?? [],
      userFilters: plan.userFilters ?? '',
      subscriptions: plan.subscriptions ?? [],
      profiles: plan.profiles ?? [],
      schedules: plan.schedules ?? { items: [] },
    };
  }
  const cell = (r: FwRule) => `${r.scope} ${r.dest} ${r.type}`;
  const fw = plan.firewall ?? [];
  const userFilters = plan.userFilters?.trim() ? `${cur.userFilters.trimEnd()}${cur.userFilters.trim() ? '\n' : ''}! Imported from a uBlock Origin backup\n${plan.userFilters.trim()}\n` : cur.userFilters;
  return {
    ...cur,
    userFilters,
    firewall: [...cur.firewall.filter((r) => !fw.some((x) => cell(x) === cell(r))), ...fw],
    sites: { ...cur.sites, ...Object.fromEntries(Object.entries(plan.sites ?? {}).map(([h, s]) => [h, { ...(cur.sites[h] ?? {}), ...s }])) },
  };
}

/** Writes the configuration after the import, under the configuration lock. */
export function applyPlan(plan: ImportPlan): Promise<void> {
  return withConfigLock(async () => {
    const next = merged(await readCurrent(), plan);
    await chrome.storage.local.set({
      [KEYS.settings]: next.settings,
      [KEYS.sites]: next.sites,
      [FW_PERMANENT]: next.firewall,
      [KEYS.userFilters]: { text: next.userFilters, updatedAt: Date.now() },
      [KEYS.subscriptions]: next.subscriptions,
      [PROFILES_KEY]: next.profiles,
      [SCHEDULES_KEY]: next.schedules,
    });
    await chrome.storage.local.remove(FW_TEMPORARY);
  });
}
