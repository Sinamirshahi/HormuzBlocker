// Rule id ranges (DESIGN.md section 6). An id identifies its owner.

export interface Range {
  readonly min: number;
  readonly max: number;
}

export const DYNAMIC = {
  SYSTEM: { min: 1, max: 999 },
  SITE_SWITCHES: { min: 1_000, max: 9_999 },
  FIREWALL: { min: 10_000, max: 99_999 },
  USER_FILTERS: { min: 100_000, max: 199_999 },
  SUBSCRIPTIONS: { min: 200_000, max: 200_000 + 16 * 50_000 - 1 },
  /** Updates of the bundled rulesets (section 21): 100,000 ids per ruleset, by its index in rulesets/index.json. */
  BUNDLED_UPDATES: { min: 1_000_000, max: 1_000_000 + 90 * 100_000 - 1 },
} as const satisfies Record<string, Range>;

/** Parts of the SYSTEM range, each replaced as a unit by the reconciler. */
export const SYSTEM_RULES = {
  BLOCKADE: { min: 1, max: 9 },
  /** The extension's own list downloads (section 21.2). */
  LIST_FETCH: { min: 10, max: 19 },
  /** Strict blocking: one rule for the user's filters, then one per enabled ruleset (Chrome enables at most 50). */
  STRICT: { min: 20, max: 79 },
  PRIVACY: { min: 80, max: 999 },
} as const satisfies Record<string, Range>;

export const SESSION = {
  TAB_OVERRIDES: { min: 1, max: 4_999 },
  DOCTOR: { min: 5_000, max: 9_999 },
  /** "Proceed" on the strict-blocking page, per tab and host. */
  STRICT_PROCEED: { min: 10_000, max: 10_999 },
} as const satisfies Record<string, Range>;

/** Id range of subscribed list slot k (0–15). */
export function subscriptionSlot(k: number): Range {
  if (!Number.isInteger(k) || k < 0 || k > 15) throw new RangeError(`subscription slot ${k}`);
  const min = DYNAMIC.SUBSCRIPTIONS.min + k * 50_000;
  return { min, max: min + 49_999 };
}

/** Id range of the update of the bundled ruleset with index r (0–89) in rulesets/index.json. */
export function bundledUpdateRange(r: number): Range {
  if (!Number.isInteger(r) || r < 0 || r > 89) throw new RangeError(`bundled ruleset index ${r}`);
  const min = DYNAMIC.BUNDLED_UPDATES.min + r * 100_000;
  return { min, max: min + 99_999 };
}

export function inRange(id: number, r: Range): boolean {
  return id >= r.min && id <= r.max;
}

export type DynamicOwner = keyof typeof DYNAMIC;

export function dynamicOwner(id: number): DynamicOwner | undefined {
  return (Object.keys(DYNAMIC) as DynamicOwner[]).find((k) => inRange(id, DYNAMIC[k]));
}
