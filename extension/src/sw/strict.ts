// Strict blocking of documents (DESIGN.md section 8, "Strict blocking"), for
// the reconciler: per enabled ruleset one rule that sends a navigation to a
// blocked host to the warning page, one for the user's filters, and the
// session rules for "Proceed".

import { SESSION, SYSTEM_RULES } from '../shared/ids.ts';
import { STRICT, STRICT_PROCEED, USER_OFFSET } from '../shared/priorities.ts';
import { strictHosts } from '../shared/strict.ts';
import type { Settings } from '../shared/storage.ts';

type Rule = chrome.declarativeNetRequest.Rule;

export const PROCEED_KEY = 'tmp.strict.proceed';

export interface Proceed {
  tabId: number;
  host: string;
}

// Rebuildable cache: the packaged host lists, per ruleset.
const packaged = new Map<string, Promise<string[]>>();

function packagedHosts(id: string): Promise<string[]> {
  let p = packaged.get(id);
  if (!p) {
    p = fetch(chrome.runtime.getURL(`rulesets/strict/${id}.json`))
      .then((r) => (r.ok ? (r.json() as Promise<string[]>) : []))
      .catch(() => []);
    packaged.set(id, p);
  }
  return p;
}

const rule = (id: number, priority: number, hosts: string[], exempt: string[], tag: string): Rule => ({
  id,
  priority,
  action: {
    type: 'redirect' as chrome.declarativeNetRequest.RuleActionType,
    redirect: { regexSubstitution: `${chrome.runtime.getURL('ui/strict/index.html')}?r=${encodeURIComponent(tag)}#\\0` },
  },
  condition: {
    regexFilter: '^https?://.*$',
    requestDomains: hosts,
    ...(exempt.length ? { excludedRequestDomains: exempt } : {}),
    resourceTypes: ['main_frame' as chrome.declarativeNetRequest.ResourceType],
  },
});

/**
 * The strict rules: for each enabled ruleset its hosts (from an applied update
 * when there is one, else from the build), and the user's own host blocks.
 * `rulesets` is the manifest's order, which keeps the ids stable.
 */
export async function strictRules(settings: Settings, rulesets: string[], enabled: string[], updated: Map<string, string[]>, userRules: Rule[], subscriptionHosts: string[] = []): Promise<Rule[]> {
  if (settings.strictBlocking === false) return [];
  const exempt = [...new Set(settings.strictExempt ?? [])].sort();
  const out: Rule[] = [];
  // Subscriptions together: one rule (id 21). Then by position among the
  // enabled rulesets, in the manifest's order: at most 50 are enabled at once,
  // and the range has room for 58.
  const subs = [...new Set(subscriptionHosts)].sort();
  if (subs.length) out.push(rule(SYSTEM_RULES.STRICT.min + 1, STRICT, subs, exempt, 'subscriptions'));
  const on = rulesets.filter((id) => enabled.includes(id));
  for (const [i, id] of on.entries()) {
    const ruleId = SYSTEM_RULES.STRICT.min + 2 + i;
    if (ruleId > SYSTEM_RULES.STRICT.max) throw new Error(`strict blocking: more than ${SYSTEM_RULES.STRICT.max - SYSTEM_RULES.STRICT.min} enabled rulesets`);
    const hosts = updated.get(id) ?? (await packagedHosts(id));
    if (hosts.length) out.push(rule(ruleId, STRICT, hosts, exempt, id));
  }
  const mine = strictHosts(userRules);
  if (mine.length) out.push(rule(SYSTEM_RULES.STRICT.min, USER_OFFSET + STRICT, mine, exempt, 'user'));
  return out;
}

/** Session rules for "Proceed": that host's documents load in that tab. */
export function proceedRules(entries: Proceed[]): Rule[] {
  return entries.slice(0, SESSION.STRICT_PROCEED.max - SESSION.STRICT_PROCEED.min + 1).map((e, i) => ({
    id: SESSION.STRICT_PROCEED.min + i,
    priority: STRICT_PROCEED,
    action: { type: 'allow' as chrome.declarativeNetRequest.RuleActionType },
    condition: { requestDomains: [e.host], resourceTypes: ['main_frame' as chrome.declarativeNetRequest.ResourceType], tabIds: [e.tabId] },
  }));
}
