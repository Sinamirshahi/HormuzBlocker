// Typed access to chrome.storage (DESIGN.md section 13). All storage access
// goes through this module. Storage is the source of truth: UI code writes
// here, and the reconciler makes the browser match.

export const SCHEMA_VERSION = 1;

/** Per-site switches (DESIGN.md section 8); absent means "as the default mode". */
export interface SiteSettings {
  /** false: the site is trusted, nothing is blocked there. */
  network?: boolean;
  /** Specific and procedural cosmetic filters from the lists. */
  cosmetic?: boolean;
  /** Generic cosmetic filters from the lists. */
  generic?: boolean;
  /** Scriptlet injection from the lists. */
  scriptlets?: boolean;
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
  /** The global default mode (section 8); standard when absent. */
  mode?: 'basic' | 'standard' | 'complete';
  /** Strict blocking of documents (section 8, "Strict blocking"); on when absent. */
  strictBlocking?: boolean;
  /** Hosts the user asked not to be warned about again. */
  strictExempt?: string[];
  /**
   * The traffic journal (section 9): off (default), recorded while the logger
   * is open, or always, by the worker's background observer (section 12).
   */
  journal?: 'off' | 'logger' | 'always';
  /** The privacy switches (section 11). */
  privacy?: Privacy;
  /** The profile last activated (section 11), by id. */
  activeProfile?: string;
}

export interface Privacy {
  /** Strip tracking parameters (utm_source, fbclid, …) from page addresses. */
  stripParams?: boolean;
  /** Send Global Privacy Control: the Sec-GPC header and navigator.globalPrivacyControl. */
  gpc?: boolean;
  /** Block hyperlink auditing pings and CSP reports. */
  blockPings?: boolean;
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

/** Download metadata of one list file (section 21.5). */
export interface FetchMeta {
  etag?: string;
  lastModified?: string;
  sha256: string;
  bytes: number;
  /** Last time the server sent the file (200). */
  fetchedAt: number;
  /** Last time it was asked for, whatever the answer. */
  checkedAt: number;
  /** How long until it is due again, from its `! Expires:` (clamped). */
  interval: number;
  failures: number;
  error?: string;
}

/** Per bundled ruleset: which downloaded texts to use, and whether the user froze it (section 21.5). */
export interface ListsStateEntry {
  /** The build these texts were checked against. */
  build: string;
  /** URL -> SHA-256 of the text to use; absent: the bundled version. */
  texts?: Record<string, string>;
  /** "Use the bundled version": no delta, no updates. */
  frozen?: boolean;
}

export type UpdateState = 'bundled' | 'updated' | 'refused' | 'over-budget' | 'error' | 'frozen';

/** A list the user subscribed to by URL (DESIGN.md sections 12 and 21). Kept in the user's order. */
export interface Subscription {
  url: string;
  /** Id range slot (0–15), fixed for the life of the subscription. */
  slot: number;
  enabled: boolean;
  /** Trusted lists may use redirect=, csp=, :style() and trusted-* scriptlets (section 16). */
  trusted: boolean;
  added: number;
}

/** What the compile job made of a subscription (derived). */
export interface SubscriptionStatus {
  state: 'waiting' | 'ok' | 'error' | 'over-budget';
  title?: string;
  error?: string;
  at: number;
  fetchedAt?: number;
  counts?: { lines: number; networkIn: number; rules: number; merged: number; dropped: number; overBudget: number; cosmetic: number; scriptlets: number; cosmeticOverBudget?: boolean };
  /** Dropped filters by reason. */
  dropped?: Record<string, number>;
  scriptlets?: 'none' | 'active' | 'needs-user-scripts';
}

/** What the compile job made of a ruleset's update (derived; section 21.6). */
export interface RulesetUpdateStatus {
  state: UpdateState;
  reason?: string;
  at: number;
  /** Newest download time among the ruleset's files. */
  newest?: number;
  counts?: { added: number; disabled: number; regex: number; unsafe: number; hideAdded: number; hideRemoved: number };
  scriptlets?: 'unchanged' | 'updated' | 'needs-user-scripts';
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
  /** build.json of the build that wrote this status (the logger's Analyzer cache key, section 9). */
  build?: string;
}

export type Sites = Record<string, SiteSettings>;

export const KEYS = {
  settings: 'settings',
  sites: 'sites',
  reconciler: 'reconciler',
  userFilters: 'userFilters',
  userFiltersStatus: 'userFilters.status',
  userFiltersUndo: 'tmp.userFilters.undo',
  listsFetch: 'lists.fetch',
  listsState: 'lists.state',
  listsStatus: 'lists.status',
  listsChecked: 'lists.checked',
  subscriptions: 'subscriptions',
  /** URL -> { texts: { <url>: sha256 } }: the downloaded texts to compile (written by the update job). */
  subscriptionsState: 'subscriptions.state',
  subscriptionsStatus: 'subscriptions.status',
} as const;

/** Keys whose change means the browser state must be reconciled. */
export const RECONCILE_KEYS: readonly string[] = [KEYS.settings, KEYS.sites, KEYS.userFilters, KEYS.listsState, KEYS.subscriptions, KEYS.subscriptionsState, 'firewall.permanent', 'tmp.firewall', 'tmp.tabs.paused', 'schedules'];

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

export async function getListsState(): Promise<Record<string, ListsStateEntry>> {
  return ((await local().get(KEYS.listsState))[KEYS.listsState] as Record<string, ListsStateEntry> | undefined) ?? {};
}

export async function getFetchMeta(): Promise<Record<string, FetchMeta>> {
  return ((await local().get(KEYS.listsFetch))[KEYS.listsFetch] as Record<string, FetchMeta> | undefined) ?? {};
}

export async function getListsStatus(): Promise<Record<string, RulesetUpdateStatus>> {
  return ((await local().get(KEYS.listsStatus))[KEYS.listsStatus] as Record<string, RulesetUpdateStatus> | undefined) ?? {};
}

/** Changes one ruleset's entry of `lists.state` under the configuration lock. */
export function updateListsState(id: string, fn: (cur: ListsStateEntry | undefined) => ListsStateEntry | undefined): Promise<void> {
  return withConfigLock(async () => {
    const all = await getListsState();
    const next = fn(all[id]);
    if (JSON.stringify(next) === JSON.stringify(all[id])) return;
    if (next === undefined) delete all[id];
    else all[id] = next;
    await local().set({ [KEYS.listsState]: all });
  });
}

export async function getSubscriptions(): Promise<Subscription[]> {
  return ((await local().get(KEYS.subscriptions))[KEYS.subscriptions] as Subscription[] | undefined) ?? [];
}

/** Changes the subscription list under the configuration lock. */
export function editSubscriptions(fn: (cur: Subscription[]) => Subscription[]): Promise<void> {
  return withConfigLock(async () => {
    const cur = await getSubscriptions();
    const next = fn(cur.map((s) => ({ ...s })));
    if (JSON.stringify(next) !== JSON.stringify(cur)) await local().set({ [KEYS.subscriptions]: next });
  });
}

export async function getSubscriptionsState(): Promise<Record<string, { texts?: Record<string, string> }>> {
  return ((await local().get(KEYS.subscriptionsState))[KEYS.subscriptionsState] as Record<string, { texts?: Record<string, string> }> | undefined) ?? {};
}

export async function getSubscriptionsStatus(): Promise<Record<string, SubscriptionStatus>> {
  return ((await local().get(KEYS.subscriptionsStatus))[KEYS.subscriptionsStatus] as Record<string, SubscriptionStatus> | undefined) ?? {};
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
