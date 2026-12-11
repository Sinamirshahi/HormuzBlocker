// Rule budgets (DESIGN.md section 6). Defined here and nowhere else.

/** Regex rules across all enabled static rulesets (Chrome's limit). */
export const STATIC_REGEX_LIMIT = 1_000;

/** Rules guaranteed per extension; beyond this, the shared global pool. */
export const GUARANTEED_STATIC_RULES = 30_000;

/** Dynamic rule reservations, allocated in this order (section 6). */
export const DYNAMIC_RESERVATIONS = {
  SYSTEM: 100,
  SITE_SWITCHES: 1_000,
  FIREWALL: 2_000,
  USER_FILTERS: 5_000,
} as const;

/** Limits for the user's own filters (DESIGN.md sections 6 and 19.2). */
export const USER_FILTER_LIMITS = {
  RULES: DYNAMIC_RESERVATIONS.USER_FILTERS,
  REGEX: 300,
  UNSAFE: 1_000,
  /** Longest filter text accepted, in characters. */
  TEXT: 512 * 1024,
} as const;

/**
 * Updates of the bundled lists (section 21): all updated rulesets together.
 * At the pace measured in section 21.1 this lasts about a year without a rebuild.
 */
export const UPDATE_LIMITS = {
  RULES: 4_000,
  REGEX: 200,
  UNSAFE: 500,
  /** Chrome lets an extension disable at most 5,000 static rules. */
  DISABLED: 5_000,
} as const;

/** When a list file is checked again (section 21.2). */
export const UPDATE_SCHEDULE = {
  MIN: 4 * 3_600_000,
  MAX: 7 * 86_400_000,
  DEFAULT: 86_400_000,
  /** After the first and the second failure in a row; then the normal interval. */
  BACKOFF: [3_600_000, 4 * 3_600_000],
  /** Never before this long after the worker started the schedule, so updates do not slow a browser start. */
  START_DELAY: 60_000,
  /** A file below this fraction of its bundled size is refused. */
  MIN_SIZE_RATIO: 0.5,
  /** An update below this fraction of the build's network filters is refused. */
  MIN_FILTER_RATIO: 0.8,
} as const;

/**
 * What is left of the dynamic rule quotas for subscribed lists (section 6),
 * shared by them in the order the user arranged them.
 */
export const SUBSCRIPTION_LIMITS = {
  RULES: 30_000 - DYNAMIC_RESERVATIONS.SYSTEM - DYNAMIC_RESERVATIONS.SITE_SWITCHES - DYNAMIC_RESERVATIONS.FIREWALL - DYNAMIC_RESERVATIONS.USER_FILTERS - UPDATE_LIMITS.RULES,
  REGEX: 1_000 - USER_FILTER_LIMITS.REGEX - UPDATE_LIMITS.REGEX,
  UNSAFE: 5_000 - USER_FILTER_LIMITS.UNSAFE - UPDATE_LIMITS.UNSAFE,
  /** Subscription slots (section 6: 16 id ranges of 50,000). */
  SLOTS: 16,
} as const;

/** Room for runtime cosmetic data in storage.session (section 19.3). */
export const RUNTIME_COSMETIC_BYTES = 8 * 1024 * 1024;

export interface RulesetCost {
  id: string;
  rules: number;
  regexRules: number;
}

export interface StaticBudgetCheck {
  ok: boolean;
  /** Why not, in words for the user. */
  reason?: string;
  rulesNeeded: number;
  regexTotal: number;
}

/**
 * Can `wanted` be enabled? `currentlyEnabled` is what Chrome reports enabled;
 * `available` is getAvailableStaticRuleCount(), which already excludes the
 * rules of enabled rulesets.
 */
export function checkStaticBudget(wanted: RulesetCost[], currentlyEnabled: string[], available: number): StaticBudgetCheck {
  const toEnable = wanted.filter((r) => !currentlyEnabled.includes(r.id));
  const rulesNeeded = toEnable.reduce((n, r) => n + r.rules, 0);
  const regexTotal = wanted.reduce((n, r) => n + r.regexRules, 0);
  if (rulesNeeded > available) {
    const names = toEnable.map((r) => r.id).join(', ');
    return { ok: false, reason: `${names} need ${rulesNeeded.toLocaleString('en')} rules; the browser has ${available.toLocaleString('en')} left.`, rulesNeeded, regexTotal };
  }
  if (regexTotal > STATIC_REGEX_LIMIT) {
    return { ok: false, reason: `Together these lists use ${regexTotal} regex rules; the browser allows ${STATIC_REGEX_LIMIT}.`, rulesNeeded, regexTotal };
  }
  return { ok: true, rulesNeeded, regexTotal };
}
