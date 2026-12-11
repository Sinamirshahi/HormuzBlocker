// Strict blocking of documents (DESIGN.md section 8, "Strict blocking"): a
// list filter that blocks a whole host without type options (||host^, a
// hosts-file line) also stops navigation to that host, with a warning page,
// as in uBlock Origin. Pure helpers shared by the build and the worker.

import { LIST, USER_OFFSET } from './priorities.ts';

type Rule = chrome.declarativeNetRequest.Rule;

const STRICT_SOURCES: readonly number[] = [LIST.BLOCK, LIST.IMPORTANT_BLOCK, USER_OFFSET + LIST.BLOCK, USER_OFFSET + LIST.IMPORTANT_BLOCK];

/** True for a plain host-blocking rule: block, and no condition but requestDomains. */
export function isHostBlock(r: Rule): boolean {
  if (r.action.type !== 'block' || !STRICT_SOURCES.includes(r.priority ?? 1)) return false;
  const keys = Object.keys(r.condition);
  return keys.length === 1 && keys[0] === 'requestDomains' && (r.condition.requestDomains?.length ?? 0) > 0;
}

/** The hosts such rules cover, sorted and without duplicates. */
export function strictHosts(rules: readonly Rule[]): string[] {
  const out = new Set<string>();
  for (const r of rules) if (isHostBlock(r)) for (const h of r.condition.requestDomains!) out.add(h);
  return [...out].sort();
}
