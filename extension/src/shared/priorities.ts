// Rule priorities (DESIGN.md section 6). Defined here and nowhere else.
// The filter compiler (crates/hormuz-filters/src/convert.rs) uses the same
// list bands; user filters add USER_OFFSET.

export const LIST = {
  BLOCK: 10,
  REDIRECT: 11,
  EXCEPTION: 20,
  MODIFIER: 25,
  MODIFIER_EXCEPTION: 26,
  IMPORTANT_BLOCK: 30,
  IMPORTANT_REDIRECT: 31,
} as const;

export const USER_OFFSET = 100;

/**
 * Strict blocking of documents (section 8): the redirect to the warning page.
 * Above list blocks, so a blocked navigation shows the page instead of an
 * error; below list exceptions, so `@@…$document` still lets the page load.
 * User filters get the same step plus USER_OFFSET.
 */
export const STRICT = 15;

/** "Proceed" on the warning page: lets that host's documents load in that tab (session rule). */
export const STRICT_PROCEED = 117;

/** Firewall rules occupy 1000–2999 (section 7). */
export const FIREWALL_MIN = 1000;
export const FIREWALL_MAX = 2999;

/**
 * Full Blockade, the text-only mode (section 11): above every filter and the
 * firewall, below trusted sites and per-tab overrides, which stay exempt.
 */
export const BLOCKADE = 4000;

/**
 * The extension's own list downloads (section 21.2): above every filter and
 * the firewall, so no rule stops the lists from updating. Its condition (the
 * extension as initiator) keeps it away from web pages.
 */
export const LIST_FETCH = 4500;

/** A site with blocking switched off ("trusted site"). */
export const TRUSTED_SITE = 5000;

/** Per-tab overrides and Breakage Doctor probes (session rules). */
export const TAB_OVERRIDE = 9000;

/**
 * The privacy switches (section 11), system rules:
 * - STRIP: tracking parameters, the list modifier band (25). The rules match
 *   only while the parameter is present (section 5, removeparam), so after
 *   the redirect the request is matched again and blocks still apply.
 * - BLOCK: ping and CSP reports, above every filter and the firewall, below
 *   trusted sites.
 * - GPC: the `Sec-GPC: 1` request header, above trusted sites (an allow at a
 *   higher priority would switch a modifyHeaders rule off), below per-tab overrides.
 */
export const PRIVACY = { STRIP: 25, BLOCK: 4100, GPC: 8000 } as const;
