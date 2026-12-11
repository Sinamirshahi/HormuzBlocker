// The first run (DESIGN.md section 20): on a fresh install only, switch on the
// regional rulesets for the browser's languages, if they fit the browser's
// rule budget, and record what was done and why for the welcome panel.
// Nothing here runs on an update, and the record makes sure it runs once even
// where every browser start counts as an install (the test harness).

import { checkStaticBudget } from '../shared/budgets.ts';
import { loadRulesetIndex, manifestRulesets, rulesetCost, type RulesetIndex } from '../shared/rulesets.ts';
import { updateSettings } from '../shared/storage.ts';

export const FIRST_RUN_KEY = 'firstRun';

export interface FirstRun {
  at: number;
  /** Primary language subtags the browser reported. */
  languages: string[];
  /** Regional rulesets switched on, with the language that chose each. */
  enabled: { id: string; language: string }[];
  refused: { id: string; reason: string }[];
  /** The welcome panel has been closed. */
  welcomed?: boolean;
}

/** "de-AT", "de", "en-US" -> ["de", "en"]. */
export function primaryLanguages(tags: readonly string[]): string[] {
  return [...new Set(tags.map((t) => t.toLowerCase().split(/[-_]/)[0] ?? '').filter((t) => /^[a-z]{2,3}$/.test(t)))];
}

/** Regional rulesets for these languages, in catalog order; English needs none. */
export function pickRegional(index: RulesetIndex, languages: readonly string[]): { id: string; language: string }[] {
  const out: { id: string; language: string }[] = [];
  for (const rs of index.rulesets) {
    if (rs.group !== 'regions') continue;
    const language = languages.find((l) => l !== 'en' && rs.languages?.includes(l));
    if (language) out.push({ id: rs.id, language });
  }
  return out;
}

/** Runs once, on the first install. Returns the record if it ran now. */
export async function firstRun(): Promise<FirstRun | undefined> {
  if ((await chrome.storage.local.get(FIRST_RUN_KEY))[FIRST_RUN_KEY]) return undefined;
  const languages = primaryLanguages([...navigator.languages, ...(await chrome.i18n.getAcceptLanguages().catch(() => [])), chrome.i18n.getUILanguage()]);
  const index = await loadRulesetIndex();
  const declared = manifestRulesets();
  const wanted = declared.filter((r) => r.enabled).map((r) => r.id);
  const current = await chrome.declarativeNetRequest.getEnabledRulesets();
  const available = await chrome.declarativeNetRequest.getAvailableStaticRuleCount();
  const record: FirstRun = { at: Date.now(), languages, enabled: [], refused: [] };
  for (const pick of pickRegional(index, languages)) {
    if (!declared.some((d) => d.id === pick.id)) continue;
    const check = checkStaticBudget([...wanted, pick.id].map((id) => rulesetCost(index, id)), current, available);
    if (check.ok) {
      wanted.push(pick.id);
      record.enabled.push(pick);
    } else record.refused.push({ id: pick.id, reason: check.reason ?? 'over budget' });
  }
  if (record.enabled.length) await updateSettings({ enabledRulesets: [...new Set(wanted)].sort() });
  await chrome.storage.local.set({ [FIRST_RUN_KEY]: record });
  return record;
}
