// A small evaluator of declarativeNetRequest rules, for the conditions the
// firewall compiler uses (DESIGN.md section 7, "The test that defines
// correctness"). Highest priority wins; at equal priority allow beats block.
// Requests here have the top-level site as initiator.

import { site } from './reference.ts';

type Rule = chrome.declarativeNetRequest.Rule;

export interface EvalRequest {
  top: string;
  req: string;
  type: chrome.declarativeNetRequest.ResourceType | `${chrome.declarativeNetRequest.ResourceType}`;
}

const under = (host: string, d: string) => host === d || host.endsWith(`.${d}`);

export function matches(r: Rule, q: EvalRequest): boolean {
  const c = r.condition;
  if (c.resourceTypes ? !c.resourceTypes.includes(q.type as chrome.declarativeNetRequest.ResourceType) : q.type === 'main_frame') return false;
  if (c.excludedResourceTypes?.includes(q.type as chrome.declarativeNetRequest.ResourceType)) return false;
  if (c.topDomains && !c.topDomains.some((d) => under(q.top, d))) return false;
  if (c.excludedTopDomains?.some((d) => under(q.top, d))) return false;
  if (c.requestDomains && !c.requestDomains.some((d) => under(q.req, d))) return false;
  if (c.excludedRequestDomains?.some((d) => under(q.req, d))) return false;
  if (c.domainType) {
    const third = site(q.req) !== site(q.top);
    if ((c.domainType === 'thirdParty') !== third) return false;
  }
  return true;
}

/** The action of the winning rule, or none. */
export function evaluate(rules: readonly Rule[], q: EvalRequest): 'block' | 'allow' | 'none' {
  let best: Rule | undefined;
  for (const r of rules) {
    if (r.action.type !== 'block' && r.action.type !== 'allow') continue;
    if (!matches(r, q)) continue;
    const p = r.priority ?? 1;
    const bp = best?.priority ?? 1;
    if (!best || p > bp || (p === bp && r.action.type === 'allow' && best.action.type === 'block')) best = r;
  }
  return best ? (best.action.type as 'block' | 'allow') : 'none';
}
