// Filtering modes and per-site switches (DESIGN.md section 8). A site's
// switches inherit from its parent domains, then from the global default
// mode. The popup's slider sets a site to one of the presets.

import type { SiteSettings, Settings, Sites } from './storage.ts';

export type Layer = 'network' | 'cosmetic' | 'generic' | 'scriptlets';
export const LAYERS: readonly Layer[] = ['network', 'cosmetic', 'generic', 'scriptlets'];

export type Mode = 'off' | 'basic' | 'standard' | 'complete';
export const MODES: readonly Mode[] = ['off', 'basic', 'standard', 'complete'];
/** The modes a global default may take: Off exists per site only. */
export const DEFAULT_MODES: readonly Exclude<Mode, 'off'>[] = ['basic', 'standard', 'complete'];

export const PRESETS: Record<Mode, Required<SiteSettings>> = {
  off: { network: false, cosmetic: false, generic: false, scriptlets: false },
  basic: { network: true, cosmetic: false, generic: false, scriptlets: false },
  standard: { network: true, cosmetic: true, generic: false, scriptlets: true },
  complete: { network: true, cosmetic: true, generic: true, scriptlets: true },
};

export function defaultMode(settings: Settings): Exclude<Mode, 'off'> {
  return settings.mode && DEFAULT_MODES.includes(settings.mode) ? settings.mode : 'standard';
}

/** The site entry that applies to a host: the host's own, else its nearest parent domain's. */
export function siteEntry(sites: Sites, host: string): { key: string; value: SiteSettings } | undefined {
  for (let h = host; h; ) {
    const v = sites[h];
    if (v) return { key: h, value: v };
    const i = h.indexOf('.');
    if (i < 0) break;
    h = h.slice(i + 1);
  }
  return undefined;
}

/** The effective switches for a host. A site with network off is off altogether. */
export function switchesFor(sites: Sites, settings: Settings, host: string): Required<SiteSettings> {
  const base = PRESETS[defaultMode(settings)];
  const own = siteEntry(sites, host)?.value ?? {};
  if (own.network === false) return PRESETS.off;
  return { network: true, cosmetic: own.cosmetic ?? base.cosmetic, generic: own.generic ?? base.generic, scriptlets: own.scriptlets ?? base.scriptlets };
}

/** The preset these switches equal, or undefined for a custom mix. */
export function modeOf(sw: Required<SiteSettings>): Mode | undefined {
  return MODES.find((m) => LAYERS.every((l) => PRESETS[m][l] === sw[l]));
}

/** What to store for a site set to `mode`: nothing when it equals the default. */
export function entryForMode(settings: Settings, mode: Mode): SiteSettings | null {
  if (mode === 'off') return { network: false };
  if (mode === defaultMode(settings)) return null;
  const p = PRESETS[mode];
  return { cosmetic: p.cosmetic, generic: p.generic, scriptlets: p.scriptlets };
}
