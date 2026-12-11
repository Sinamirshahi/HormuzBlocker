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
} as const satisfies Record<string, Range>;

/** Parts of the SYSTEM range, each replaced as a unit by the reconciler. */
export const SYSTEM_RULES = {
  BLOCKADE: { min: 1, max: 9 },
  /** The extension's own list downloads (section 21.2). */
  LIST_FETCH: { min: 10, max: 19 },
  PRIVACY: { min: 20, max: 999 },
} as const satisfies Record<string, Range>;

export const SESSION = {
  TAB_OVERRIDES: { min: 1, max: 4_999 },
  DOCTOR: { min: 5_000, max: 9_999 },
} as const satisfies Record<string, Range>;

/** Id range of subscribed list slot k (0–15). */
export function subscriptionSlot(k: number): Range {
  if (!Number.isInteger(k) || k < 0 || k > 15) throw new RangeError(`subscription slot ${k}`);
  const min = DYNAMIC.SUBSCRIPTIONS.min + k * 50_000;
  return { min, max: min + 49_999 };
}

export function inRange(id: number, r: Range): boolean {
  return id >= r.min && id <= r.max;
}

export type DynamicOwner = keyof typeof DYNAMIC;

export function dynamicOwner(id: number): DynamicOwner | undefined {
  return (Object.keys(DYNAMIC) as DynamicOwner[]).find((k) => inRange(id, DYNAMIC[k]));
}
