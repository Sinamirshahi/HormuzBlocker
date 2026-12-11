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
