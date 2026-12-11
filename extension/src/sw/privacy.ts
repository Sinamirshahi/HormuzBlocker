// The privacy switches (DESIGN.md section 11): system rules in
// SYSTEM_RULES.PRIVACY, written by the reconciler. The GPC switch also
// registers a MAIN-world script (`hz-gpc`, sw/desired.ts).

import { SYSTEM_RULES } from '../shared/ids.ts';
import { PRIVACY } from '../shared/priorities.ts';
import type { Privacy } from '../shared/storage.ts';

type Rule = chrome.declarativeNetRequest.Rule;
type RT = chrome.declarativeNetRequest.ResourceType;

/** Tracking parameters stripped from page addresses: campaign tags and click ids. Literal names only. */
export const TRACKING_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'yclid',
  'twclid',
  'ttclid',
  'igshid',
  'li_fat_id',
  'mc_cid',
  'mc_eid',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
  'oly_anon_id',
  'oly_enc_id',
  'vero_id',
];

const DOCUMENTS = ['main_frame', 'sub_frame'] as RT[];
const EVERY = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'] as RT[];

export function privacyRules(p: Privacy | undefined): Rule[] {
  const out: Omit<Rule, 'id'>[] = [];
  if (p?.stripParams) {
    // Two rules per name, each requiring the parameter (VERIFIED.md check 3):
    // a strip rule that still matched its own output would end matching for good.
    for (const name of TRACKING_PARAMS) {
      for (const sep of ['?', '&']) {
        out.push({
          priority: PRIVACY.STRIP,
          action: { type: 'redirect' as chrome.declarativeNetRequest.RuleActionType, redirect: { transform: { queryTransform: { removeParams: [name] } } } },
          condition: { urlFilter: `${sep}${name}=`, isUrlFilterCaseSensitive: true, resourceTypes: DOCUMENTS },
        });
      }
    }
  }
  if (p?.blockPings) {
    out.push({ priority: PRIVACY.BLOCK, action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType }, condition: { resourceTypes: ['ping', 'csp_report'] as RT[] } });
  }
  if (p?.gpc) {
    out.push({
      priority: PRIVACY.GPC,
      action: {
        type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
        requestHeaders: [{ header: 'Sec-GPC', operation: 'set' as chrome.declarativeNetRequest.HeaderOperation, value: '1' }],
      },
      // Every request, navigations included (a rule without resourceTypes leaves main_frame out).
      condition: { resourceTypes: EVERY },
    });
  }
  const n = SYSTEM_RULES.PRIVACY.max - SYSTEM_RULES.PRIVACY.min + 1;
  if (out.length > n) throw new Error(`privacy rules: ${out.length} > ${n}`);
  return out.map((r, i) => ({ ...r, id: SYSTEM_RULES.PRIVACY.min + i }) as Rule);
}
