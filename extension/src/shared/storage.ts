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
  /** Show "Block element…" in the page's right-click menu (default on; section 19.5). */
  contextMenu?: boolean;
  /** List updates: automatic (default) or only on request (section 21). */
  listUpdates?: 'auto' | 'manual';
}

/** The user's own filters, in uBO's syntax (DESIGN.md section 19.2). */
export interface UserFilters {
  text: string;
  updatedAt: number;
}

export type LineState = 'ok' | 'dropped' | 'over-budget' | 'pending' | 'off';

export interface LineInfo {
  n: number;
  kind: 'network' | 'cosmetic' | 'scriptlet' | 'html';
  state: LineState;
  reason?: string;
  scope: string[];
}

/** Derived from the user's filters by the compile job (section 19.2). */
export interface UserFiltersStatus {
  /** Hash of the compile inputs; equals the stored unit's. */
  hash: string;
  /** SHA-256 of the text this status describes. */
  textHash: string;
  at: number;
  ok: boolean;
  error?: string;
  counts: {
    lines: number;
    network: number;
    cosmetic: number;
    scriptlet: number;
    off: number;
    dropped: number;
    pending: number;
    overBudget: number;
    rules: number;
    regex: number;
    unsafe: number;
  };
  problems: { n: number; state: LineState; reason: string }[];
  /** Hostname or entity as written -> line numbers; "*" for lines not limited to a site. */
  scopes: Record<string, number[]>;
}

/** The text before the last quick edit (section 19.2). */
export interface UserFiltersUndo {
  text: string;
  /** SHA-256 of the text the edit produced. */
  resultHash: string;
  what: string;
  nonce?: string;
  at: number;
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
  userFilters: 'userFilters',
  userFiltersStatus: 'userFilters.status',
  userFiltersUndo: 'tmp.userFilters.undo',
} as const;

/** Keys whose change means the browser state must be reconciled. */
export const RECONCILE_KEYS: readonly string[] = [KEYS.settings, KEYS.sites, KEYS.userFilters];

/**
 * State that ends with the browser session lives in storage.local under this
 * prefix, not in storage.session, which content scripts can write (section 19.1).
 */
export const TMP_PREFIX = 'tmp.';

const local = () => chrome.storage.local;

/**
 * Runs a read-modify-write of the configuration under one lock shared by all
 * extension contexts (popup, dashboard, worker), so two pages writing at the
 * same moment cannot undo each other's change.
 */
export function withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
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

export async function getUserFilters(): Promise<UserFilters> {
  const v = (await local().get(KEYS.userFilters))[KEYS.userFilters] as UserFilters | undefined;
  return v ?? { text: '', updatedAt: 0 };
}

export async function getUserFiltersStatus(): Promise<UserFiltersStatus | undefined> {
  return (await local().get(KEYS.userFiltersStatus))[KEYS.userFiltersStatus] as UserFiltersStatus | undefined;
}

export async function getUserFiltersUndo(): Promise<UserFiltersUndo | undefined> {
  return (await local().get(KEYS.userFiltersUndo))[KEYS.userFiltersUndo] as UserFiltersUndo | undefined;
}

/** Removes every `tmp.` key. Called at browser start and on install or update (section 19.1). */
export async function removeTmpKeys(): Promise<void> {
  const keys = (await local().getKeys()).filter((k) => k.startsWith(TMP_PREFIX));
  if (keys.length) await local().remove(keys);
}

/**
 * Who may use which storage area (section 19.1): storage.local holds the
 * configuration and is closed to content scripts; storage.session holds only
 * the runtime cosmetic data, which content scripts read at document_start.
 * Idempotent; the reconciler sets it on every run.
 */
export async function applyStorageAccessLevels(): Promise<void> {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
}

/** Brings stored data to the current schema. Called on install and update. */
export async function migrate(): Promise<void> {
  const cur = await getSettings();
  if (cur.schemaVersion !== SCHEMA_VERSION) {
    await local().set({ [KEYS.settings]: { ...cur, schemaVersion: SCHEMA_VERSION } });
  }
}
