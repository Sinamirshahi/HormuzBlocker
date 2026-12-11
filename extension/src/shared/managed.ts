// Managed settings (DESIGN.md section 11): what an administrator sets through
// policy, in chrome.storage.managed (schema: extension/managed_schema.json).
// The reconciler lays it over the user's configuration; the UI shows what is
// locked.

import type { Privacy, Settings, Sites } from './storage.ts';

export interface Managed {
  /** These rulesets are enabled, and the user cannot change the list. */
  enabledRulesets?: string[];
  /** Hostnames where blocking is off (trusted sites). */
  trustedSites?: string[];
  /** Privacy switches set by the administrator (those given are locked). */
  privacy?: Privacy;
}

export async function getManaged(): Promise<Managed> {
  try {
    return ((await chrome.storage.managed.get()) as Managed | undefined) ?? {};
  } catch {
    return {};
  }
}

/** The settings with the administrator's values in force. */
export function managedSettings(s: Settings, m: Managed): Settings {
  const out: Settings = { ...s };
  if (Array.isArray(m.enabledRulesets)) out.enabledRulesets = m.enabledRulesets.filter((x) => typeof x === 'string');
  if (m.privacy && typeof m.privacy === 'object') {
    const p: Privacy = { ...(s.privacy ?? {}) };
    for (const k of ['stripParams', 'gpc', 'blockPings'] as const) if (typeof m.privacy[k] === 'boolean') p[k] = m.privacy[k];
    out.privacy = p;
  }
  return out;
}

/** The site switches with the administrator's trusted sites. */
export function managedSites(sites: Sites, m: Managed): Sites {
  if (!Array.isArray(m.trustedSites)) return sites;
  const out: Sites = { ...sites };
  for (const h of m.trustedSites) if (typeof h === 'string' && /^[a-z0-9.-]+$/i.test(h)) out[h.toLowerCase()] = { ...(out[h.toLowerCase()] ?? {}), network: false };
  return out;
}
