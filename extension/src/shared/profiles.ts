// Profiles and schedules (DESIGN.md section 11). A profile is a named
// snapshot of the enabled rulesets, the global default mode, the privacy
// switches and the global (`*` scope) firewall rules. Per-site settings are
// shared by all profiles. Activating one writes its snapshot into the
// configuration; the reconciler does the rest. A schedule activates a
// profile on set days between two times; outside every schedule, the
// default profile, if one is named.

import { FW_PERMANENT, FW_TEMPORARY, getFirewall } from './firewallStore.ts';
import { formatRule, parseRules, type FwRule } from '../sw/firewall/model.ts';
import { getSettings, KEYS, withConfigLock, type Privacy, type Settings } from './storage.ts';

export interface Profile {
  id: string;
  name: string;
  enabledRulesets?: string[];
  mode?: Settings['mode'];
  privacy?: Privacy;
  /** Global firewall rules, as text lines (`* dest type action`). */
  firewall: string[];
}

export interface Schedule {
  id: string;
  profile: string;
  /** Days of the week, 0 = Sunday. */
  days: number[];
  /** "HH:MM" or "HH:MM:SS", local time. `to` before `from` runs past midnight. */
  from: string;
  to: string;
}

export interface Schedules {
  items: Schedule[];
  /** Activated outside every schedule's window, if set. */
  otherwise?: string;
}

export const PROFILES_KEY = 'profiles';
export const SCHEDULES_KEY = 'schedules';
export const SCHEDULE_ALARM = 'hz-schedule';

export async function getProfiles(): Promise<Profile[]> {
  return ((await chrome.storage.local.get(PROFILES_KEY))[PROFILES_KEY] as Profile[] | undefined) ?? [];
}

export async function getSchedules(): Promise<Schedules> {
  return ((await chrome.storage.local.get(SCHEDULES_KEY))[SCHEDULES_KEY] as Schedules | undefined) ?? { items: [] };
}

/** The current configuration as a profile. */
export async function snapshot(id: string, name: string): Promise<Profile> {
  const s = await getSettings();
  const fw = await getFirewall();
  return {
    id,
    name,
    ...(s.enabledRulesets ? { enabledRulesets: [...s.enabledRulesets] } : {}),
    ...(s.mode ? { mode: s.mode } : {}),
    ...(s.privacy ? { privacy: { ...s.privacy } } : {}),
    firewall: fw.permanent.filter((r) => r.scope === '*' && !r.expiresAt).map(formatRule),
  };
}

/**
 * Writes a profile into the configuration: its rulesets, mode and privacy
 * switches into the settings, its global firewall rules in place of the
 * permanent ones with `*` scope. Unsaved firewall edits (the temporary set)
 * are dropped, so the profile's rules are the ones in force.
 */
export function activateProfile(p: Profile): Promise<void> {
  return withConfigLock(async () => {
    const got = await chrome.storage.local.get([KEYS.settings, FW_PERMANENT]);
    const settings = { ...((got[KEYS.settings] as Settings | undefined) ?? { schemaVersion: 1 }) };
    if (p.enabledRulesets) settings.enabledRulesets = [...p.enabledRulesets];
    else delete settings.enabledRulesets;
    if (p.mode) settings.mode = p.mode;
    else delete settings.mode;
    if (p.privacy) settings.privacy = { ...p.privacy };
    else delete settings.privacy;
    settings.activeProfile = p.id;
    const permanent = ((got[FW_PERMANENT] as FwRule[] | undefined) ?? []).filter((r) => r.scope !== '*');
    const global = parseRules(p.firewall.join('\n')).rules.filter((r) => r.scope === '*');
    await chrome.storage.local.set({ [KEYS.settings]: settings, [FW_PERMANENT]: [...global, ...permanent] });
    await chrome.storage.local.remove(FW_TEMPORARY);
  });
}

// ---------------------------------------------------------------------------
// Schedules.

function seconds(hms: string): number | undefined {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(hms.trim());
  if (!m) return undefined;
  const [h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  return h < 24 && mi < 60 && s < 60 ? h * 3600 + mi * 60 + s : undefined;
}

export const validTime = (hms: string): boolean => seconds(hms) !== undefined;

/** Whether a schedule's window contains the moment `d` (local time). */
export function inWindow(s: Schedule, d: Date): boolean {
  const from = seconds(s.from);
  const to = seconds(s.to);
  if (from === undefined || to === undefined || from === to) return false;
  const now = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
  if (from < to) return s.days.includes(d.getDay()) && now >= from && now < to;
  // Past midnight: the window belongs to the day it starts on.
  if (now >= from) return s.days.includes(d.getDay());
  return now < to && s.days.includes((d.getDay() + 6) % 7);
}

/** The profile the schedules want now: the first schedule whose window is open, else `otherwise`. */
export function scheduledProfile(sch: Schedules, d: Date): string | undefined {
  return sch.items.find((s) => inWindow(s, d))?.profile ?? sch.otherwise;
}

/** The next moment after `now` at which a window opens or closes, or undefined if there is none. */
export function nextBoundary(sch: Schedules, now: number): number | undefined {
  let best: number | undefined;
  const start = new Date(now);
  for (const s of sch.items) {
    for (const t of [seconds(s.from), seconds(s.to)]) {
      if (t === undefined) continue;
      for (let day = 0; day <= 7; day++) {
        const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + day, 0, 0, 0, 0);
        const at = d.getTime() + t * 1000;
        if (at > now && (best === undefined || at < best)) best = at;
      }
    }
  }
  return best;
}
