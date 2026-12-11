// The bundled rulesets as the list updater sees them (DESIGN.md section 21.2):
// their list URLs, the files compiled into the build, their compile options,
// and the build's id. From rulesets/index.json and the manifest.

import { loadRulesetIndex, manifestRulesets, type RulesetFileInfo, type RulesetOptions } from '../../shared/rulesets.ts';

export interface CatalogList {
  id: string;
  urls: string[];
}

export interface CatalogRuleset {
  id: string;
  /** Position in rulesets/index.json: chooses the dynamic id range (section 6). */
  index: number;
  /** The static ruleset file, the baseline of the network delta. */
  path: string;
  lists: CatalogList[];
  /** Every file compiled into the build, by URL. */
  files: Map<string, RulesetFileInfo>;
  options: RulesetOptions;
  networkFilters: number;
}

export interface Catalog {
  buildId: string;
  rulesets: CatalogRuleset[];
  /** The URL actually requested for a list file (the test build may point lists at the test server). */
  fetchUrl(url: string): string;
  /** Plain http is accepted only by the test build. */
  allowHttp: boolean;
}

export async function loadCatalog(): Promise<Catalog> {
  const index = await loadRulesetIndex();
  const paths = new Map((chrome.runtime.getManifest().declarative_net_request?.rule_resources ?? []).map((r) => [r.id, r.path]));
  const declared = new Set(manifestRulesets().map((r) => r.id));
  let prefix: { from: string; to: string } | undefined;
  if (__HZ_PROFILE__ === 'test') {
    prefix = (await chrome.storage.local.get('test.listUrlPrefix'))['test.listUrlPrefix'] as { from: string; to: string } | undefined;
  }
  const rulesets: CatalogRuleset[] = [];
  index.rulesets.forEach((r, i) => {
    if (!declared.has(r.id) || !r.lists?.some((l) => l.urls?.length)) return;
    // The test build never downloads real lists: only those a test points at the test server.
    if (__HZ_PROFILE__ === 'test' && !r.lists.every((l) => (l.urls ?? []).every((u) => prefix && u.startsWith(prefix.from)))) return;
    rulesets.push({
      id: r.id,
      index: i,
      path: paths.get(r.id) ?? `rulesets/dnr/${r.id}.json`,
      lists: r.lists.filter((l) => l.urls?.length).map((l) => ({ id: l.id, urls: l.urls! })),
      files: new Map(r.lists.flatMap((l) => l.files ?? []).map((f) => [f.url, f])),
      options: r.options ?? { maxRules: null, maxRegex: null, trusted: true, merge: true },
      networkFilters: r.networkFilters ?? 0,
    });
  });
  return {
    buildId: index.generatedAt ?? 'unknown',
    rulesets,
    fetchUrl: (url) => (prefix && url.startsWith(prefix.from) ? prefix.to + url.slice(prefix.from.length) : url),
    allowHttp: __HZ_PROFILE__ === 'test',
  };
}

/** Hostnames the extension downloads lists from, for the LIST_FETCH rule (section 21.2). */
export function listHosts(catalog: Catalog): string[] {
  const hosts = new Set<string>();
  for (const rs of catalog.rulesets) {
    for (const url of [...rs.lists.flatMap((l) => l.urls), ...rs.files.keys()]) {
      try {
        hosts.add(new URL(catalog.fetchUrl(url)).hostname);
      } catch {
        /* not a URL */
      }
    }
  }
  return [...hosts].sort();
}
