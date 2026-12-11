// Typed access to chrome.storage (DESIGN.md section 13). All storage access
// goes through this module. Storage is the source of truth: UI code writes
// here, and the reconciler makes the browser match.

export const SCHEMA_VERSION = 1;

/** Per-site switches (M2: network only; M3 adds the content layers). */
export interface SiteSettings {
  /** false: the site is trusted, nothing is blocked there. */
  network?: boolean;
}

export interface Settings {
  schemaVersion: number;
  /** Static rulesets the user wants enabled; undefined means the defaults. */
  enabledRulesets?: string[];
  /** Full Blockade: pages load only their text and stylesheets (DESIGN.md section 11). */
  blockade?: boolean;
}

export interface ReconcilerStatus {
  at: number;
  reason: string;
  ok: boolean;
  error?: string;
  /** Rulesets that were asked for but could not be enabled, with why. */
  refused: { ids: string[]; reason: string }[];
  enabledRulesets: string[];
  dynamicRules: number;
  /** Registered hz-* content scripts (cosmetic filtering, scriptlets). */
  contentScripts?: number;
  desiredHash: string;
}

export type Sites = Record<string, SiteSettings>;

export const KEYS = {
  settings: 'settings',
  sites: 'sites',
  reconciler: 'reconciler',
} as const;

/** Keys whose change means the browser state must be reconciled. */
export const RECONCILE_KEYS: readonly string[] = [KEYS.settings, KEYS.sites];

const local = () => chrome.storage.local;

/**
 * Runs a read-modify-write of the configuration under one lock shared by all
 * extension contexts (popup, dashboard, worker), so two pages writing at the
 * same moment cannot undo each other's change.
 */
function withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  return locks ? locks.request('hz-config', fn) : fn();
}

export async function getSettings(): Promise<Settings> {
  const v = (await local().get(KEYS.settings))[KEYS.settings] as Settings | undefined;
  return v ?? { schemaVersion: SCHEMA_VERSION };
}

export function updateSettings(patch: Partial<Omit<Settings, 'schemaVersion'>>): Promise<void> {
  return withConfigLock(async () => {
    const cur = await getSettings();
    await local().set({ [KEYS.settings]: { ...cur, ...patch, schemaVersion: SCHEMA_VERSION } });
  });
}

export async function getSites(): Promise<Sites> {
  return ((await local().get(KEYS.sites))[KEYS.sites] as Sites | undefined) ?? {};
}

/** Sets or (with null) removes one site's settings. */
export function setSite(key: string, value: SiteSettings | null): Promise<void> {
  return withConfigLock(async () => {
    const sites = await getSites();
    if (value === null || Object.keys(value).length === 0) delete sites[key];
    else sites[key] = value;
    await local().set({ [KEYS.sites]: sites });
  });
}

export async function getStatus(): Promise<ReconcilerStatus | undefined> {
  return (await local().get(KEYS.reconciler))[KEYS.reconciler] as ReconcilerStatus | undefined;
}

export async function setStatus(s: ReconcilerStatus): Promise<void> {
  await local().set({ [KEYS.reconciler]: s });
}

/** Brings stored data to the current schema. Called on install and update. */
export async function migrate(): Promise<void> {
  const cur = await getSettings();
  if (cur.schemaVersion !== SCHEMA_VERSION) {
    await local().set({ [KEYS.settings]: { ...cur, schemaVersion: SCHEMA_VERSION } });
  }
}
