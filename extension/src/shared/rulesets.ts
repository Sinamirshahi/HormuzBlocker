// The packaged static rulesets: what the manifest declares and what
// rulesets/index.json says about each (counts, lists, licences).

export interface RulesetListInfo {
  id: string;
  title: string;
  homepage?: string;
  licence?: string;
  attribution?: string;
  fetchedAt?: string | null;
}

export interface RulesetInfo {
  id: string;
  title: string;
  description?: string;
  defaultEnabled: boolean;
  rules: number;
  regexRules: number;
  unsafeRules?: number;
  networkFilters?: number;
  dropped?: number;
  pending?: number;
  /** Specific cosmetic filters packaged as content scripts. */
  cosmeticFilters?: number;
  /** Generic cosmetic filters (not applied yet). */
  genericCosmeticFilters?: number;
  scriptletFilters?: number;
  lists?: RulesetListInfo[];
}

export interface RulesetIndex {
  generatedAt?: string;
  distributable?: boolean;
  redirectResources?: { source: string; commit: string };
  rulesets: RulesetInfo[];
}

let cached: Promise<RulesetIndex> | undefined;

/** rulesets/index.json from the extension package (cached per context). */
export function loadRulesetIndex(): Promise<RulesetIndex> {
  cached ??= fetch(chrome.runtime.getURL('rulesets/index.json'))
    .then((r) => (r.ok ? (r.json() as Promise<RulesetIndex>) : { rulesets: [] }))
    .catch(() => ({ rulesets: [] }));
  return cached;
}

/** Static rulesets declared in the manifest, with their default state. */
export function manifestRulesets(): { id: string; enabled: boolean }[] {
  return (chrome.runtime.getManifest().declarative_net_request?.rule_resources ?? []).map((r) => ({ id: r.id, enabled: r.enabled }));
}

export function rulesetCost(index: RulesetIndex, id: string): { id: string; rules: number; regexRules: number } {
  const info = index.rulesets.find((r) => r.id === id);
  return { id, rules: info?.rules ?? 0, regexRules: info?.regexRules ?? 0 };
}
