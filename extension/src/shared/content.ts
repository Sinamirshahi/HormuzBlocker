// The packaged content-script data (content/index.json, written by
// extension/build.mjs from extension/scriptlets.mjs and extension/content.mjs).

export type World = 'MAIN' | 'ISOLATED';

export interface ScriptFile {
  file: string;
  /** Applies on every page (generic or entity-based entries). */
  all: boolean;
  /** Hostnames the file is for (when not `all`). */
  hosts: string[];
}

export interface ContentIndex {
  scriptlets: {
    worlds: Partial<Record<World, { begin: string; end: string }>>;
    rulesets: Record<string, Partial<Record<World, ScriptFile>>>;
  };
  cosmetic: {
    runtime: string;
    /** genericFile: the ruleset's generic filters, registered where the generic layer is on. */
    rulesets: Record<string, { buckets: ScriptFile[]; generic: number; specific: number; genericFile?: string }>;
  };
}

export const EMPTY_CONTENT_INDEX: ContentIndex = { scriptlets: { worlds: {}, rulesets: {} }, cosmetic: { runtime: '', rulesets: {} } };

let cached: Promise<ContentIndex> | undefined;

export function loadContentIndex(): Promise<ContentIndex> {
  cached ??= fetch(chrome.runtime.getURL('content/index.json'))
    .then((r) => (r.ok ? (r.json() as Promise<ContentIndex>) : EMPTY_CONTENT_INDEX))
    .catch(() => EMPTY_CONTENT_INDEX);
  return cached;
}
