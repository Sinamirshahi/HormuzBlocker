// The desired browser state as pure functions of stored configuration
// (DESIGN.md section 12). No chrome.* calls here, so it is unit-testable.

import type { ContentIndex, World } from '../shared/content.ts';
import { DYNAMIC, SYSTEM_RULES } from '../shared/ids.ts';
import { parentDomains } from '../shared/hostname.ts';
import { BLOCKADE, TRUSTED_SITE } from '../shared/priorities.ts';
import { defaultMode, PRESETS } from '../shared/modes.ts';
import type { Settings, Sites } from '../shared/storage.ts';

type Rule = chrome.declarativeNetRequest.Rule;
const ACTION = (t: string) => t as chrome.declarativeNetRequest.RuleActionType;
const TYPE = (t: string) => t as chrome.declarativeNetRequest.ResourceType;

/**
 * Request types the first block rule leaves alone: documents, stylesheets,
 * and fetch/XHR, which the second rule and the CSP handle (see blockadeRules).
 */
export const BLOCKADE_UNBLOCKED_TYPES = ['main_frame', 'stylesheet', 'xmlhttprequest'] as const;

/**
 * Appended to every document. Nothing may load except stylesheets: no scripts
 * (inline ones included), images, fonts, media, frames, workers or
 * connections. `data:` images and fonts are already inside the page or its
 * stylesheet, so they cost no transfer and stay.
 */
export const BLOCKADE_CSP = "default-src 'none'; script-src 'none'; style-src * data: blob: 'unsafe-inline'; img-src data:; font-src data:";

/**
 * Response types that are never text, for rule 3 of blockadeRules. The rule
 * acts once the response headers are in: the request has reached its server,
 * and some of the body may already be on its way, but none of it is delivered.
 * Types not listed here (PDF, downloads, a missing content type) pass.
 */
export const BLOCKADE_NON_TEXT_CONTENT_TYPES = [
  'image/*',
  'video/*',
  'audio/*',
  'font/*',
  'application/font*',
  'application/x-font*',
  '*javascript*',
  '*ecmascript*',
  'application/wasm*',
] as const;

/**
 * Full Blockade (DESIGN.md section 11). Priority BLOCKADE beats every filter
 * and the firewall; a trusted site's rules (5000) beat all four rules, so
 * trusted sites load normally.
 *
 * Rules 1 to 3 exempt the extension's own requests (`extensionId`, below).
 * Rule 4 does not: a page the extension opens in a tab is an ordinary page.
 *
 * 1. Block every request type except documents, stylesheets and fetch/XHR.
 *    New types the browser adds are blocked too.
 * 2. Block third-party fetch/XHR. First-party fetch/XHR cannot be blocked
 *    outright: a site's own service worker fetches the site's pages as
 *    `xmlhttprequest` (with no tab), and blocking that would leave such sites
 *    without their text (docs/VERIFIED.md).
 * 3. Block documents and fetch/XHR whose response is not text (image, media,
 *    font, script, WebAssembly). This covers what a site's service worker
 *    fetches for its pages, and files opened directly in a tab.
 * 4. The CSP above, so the page itself asks for nothing but stylesheets and
 *    runs no script. A page its service worker delivers does not get it: the
 *    browser never sees that page as a `main_frame` response; rules 2 and 3
 *    are what limit such sites.
 *
 * `extensionId` exempts the extension's own requests (its worker and pages),
 * which the rules would otherwise block too (docs/VERIFIED.md): subscribed
 * list updates must keep working. Other extensions' requests are not affected.
 */
export function blockadeRules(settings: Settings, extensionId: string): Rule[] {
  if (settings.blockade !== true) return [];
  const id = SYSTEM_RULES.BLOCKADE.min;
  return [
    {
      id,
      priority: BLOCKADE,
      action: { type: ACTION('block') },
      condition: { excludedResourceTypes: BLOCKADE_UNBLOCKED_TYPES.map(TYPE), excludedInitiatorDomains: [extensionId] },
    },
    {
      id: id + 1,
      priority: BLOCKADE,
      action: { type: ACTION('block') },
      condition: {
        resourceTypes: [TYPE('xmlhttprequest')],
        domainType: 'thirdParty' as chrome.declarativeNetRequest.DomainType,
        excludedInitiatorDomains: [extensionId],
      },
    },
    {
      id: id + 2,
      priority: BLOCKADE,
      action: { type: ACTION('block') },
      condition: {
        resourceTypes: [TYPE('main_frame'), TYPE('xmlhttprequest')],
        responseHeaders: [{ header: 'content-type', values: [...BLOCKADE_NON_TEXT_CONTENT_TYPES] }],
        excludedInitiatorDomains: [extensionId],
      },
    },
    {
      id: id + 3,
      priority: BLOCKADE,
      action: {
        type: ACTION('modifyHeaders'),
        responseHeaders: [
          {
            header: 'content-security-policy',
            operation: 'append' as chrome.declarativeNetRequest.HeaderOperation,
            value: BLOCKADE_CSP,
          },
        ],
      },
      condition: { resourceTypes: [TYPE('main_frame')] },
    },
  ];
}

/** Toolbar badge colour while Full Blockade is on. */
export const BLOCKADE_BADGE_COLOR: [number, number, number, number] = [180, 35, 24, 255];

/**
 * How the toolbar button shows the mode. [0, 0, 0, 0] is what the browser
 * reports before any colour is set, and setting it brings back the default.
 */
export function actionPresentation(settings: Settings): { badgeColor: [number, number, number, number]; blockadeTitle: boolean } {
  const on = settings.blockade === true;
  return { badgeColor: on ? BLOCKADE_BADGE_COLOR : [0, 0, 0, 0], blockadeTitle: on };
}

/**
 * Trusted sites (network switch off), DESIGN.md section 8: allowAllRequests
 * for the site's documents plus allow for everything under it as top-level
 * site, which also covers its service worker (docs/VERIFIED.md check 2).
 * A subdomain switched back on under a trusted parent is excluded.
 */
export function siteSwitchRules(sites: Sites): Rule[] {
  const keys = Object.keys(sites);
  const off = new Set(keys.filter((k) => sites[k]?.network === false));
  const underOff = (k: string) => parentDomains(k).some((p) => off.has(p));
  const roots = [...off].filter((k) => !underOff(k)).sort();
  if (roots.length === 0) return [];
  const backOn = keys.filter((k) => sites[k]?.network === true && underOff(k)).sort();
  const id = DYNAMIC.SITE_SWITCHES.min;
  return [
    {
      id,
      priority: TRUSTED_SITE,
      action: { type: ACTION('allowAllRequests') },
      condition: { requestDomains: roots, ...(backOn.length ? { excludedRequestDomains: backOn } : {}), resourceTypes: [TYPE('main_frame')] },
    },
    {
      id: id + 1,
      priority: TRUSTED_SITE,
      action: { type: ACTION('allow') },
      condition: { topDomains: roots, ...(backOn.length ? { excludedTopDomains: backOn } : {}) },
    },
  ];
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * Match patterns for hostnames and their subdomains. One hostname a pattern
 * cannot express makes the whole set <all_urls> (the runtime still checks the
 * hostname), because Chrome rejects a registration with an invalid pattern.
 */
export function hostsToMatches(hosts: string[]): string[] {
  const out = new Set<string>();
  for (const h of hosts) {
    if (IPV4.test(h)) out.add(`*://${h}/*`);
    else if (HOST.test(h)) out.add(`*://*.${h}/*`);
    else return ['<all_urls>'];
  }
  return [...out].sort();
}

/** Trusted sites (network switched off) get no content scripts either. */
export function trustedSiteExcludes(sites: Sites): string[] {
  const off = new Set(Object.keys(sites).filter((k) => sites[k]?.network === false));
  const roots = [...off].filter((k) => !parentDomains(k).some((p) => off.has(p)));
  const patterns = roots.filter((h) => IPV4.test(h) || HOST.test(h)).map((h) => (IPV4.test(h) ? `*://${h}/*` : `*://*.${h}/*`));
  return patterns.sort();
}

type ContentScript = chrome.scripting.RegisteredContentScript;

/**
 * Where one list layer runs (section 8). With the layer on in the default
 * mode: everywhere except trusted sites and sites with the layer off. With it
 * off by default: only on sites that switched it on (`matches`).
 */
export interface LayerScope {
  matches?: string[];
  exclude: string[];
}

const patternsFor = (hosts: string[]) => hosts.filter((h) => IPV4.test(h) || HOST.test(h)).map((h) => (IPV4.test(h) ? `*://${h}/*` : `*://*.${h}/*`));

export function layerScope(sites: Sites, settings: Settings, layer: 'cosmetic' | 'generic' | 'scriptlets'): LayerScope {
  const trusted = trustedSiteExcludes(sites);
  const live = Object.keys(sites).filter((k) => sites[k]?.network !== false);
  if (PRESETS[defaultMode(settings)][layer]) {
    const off = live.filter((k) => sites[k]?.[layer] === false);
    return { exclude: [...new Set([...trusted, ...patternsFor(off)])].sort() };
  }
  const on = live.filter((k) => sites[k]?.[layer] === true);
  return { matches: patternsFor(on).sort(), exclude: trusted };
}

/** A registration limited to a layer's scope; undefined if the layer runs nowhere. */
function scoped<T extends { matches?: string[]; excludeMatches?: string[] }>(script: T, scope: LayerScope): T | undefined {
  const matches = scope.matches ?? script.matches ?? [];
  if (!matches.length) return undefined;
  const { excludeMatches: _e, ...rest } = script;
  return { ...rest, matches, ...(scope.exclude.length ? { excludeMatches: scope.exclude } : {}) } as T;
}

/**
 * The content scripts that should be registered (DESIGN.md section 8):
 * - hz-scriptlets-main / hz-scriptlets-isolated: [begin, enabled rulesets…, end]
 *   on the hostnames those rulesets have scriptlets for;
 * - hz-cosmetic: the cosmetic runtime, on every page;
 * - hz-cosmetic-<ruleset>-<n>: one per hostname bucket.
 * All at document_start in every frame, excluding trusted sites.
 */
/**
 * `omitScriptlets`: rulesets whose packaged scriptlet files are left out,
 * because an updated set runs as user scripts instead (section 21.4).
 */
export function desiredContentScripts(index: ContentIndex, enabled: string[], sites: Sites, omitScriptlets: ReadonlySet<string> = new Set(), settings: Settings = { schemaVersion: 1 }): ContentScript[] {
  const exclude = trustedSiteExcludes(sites);
  const common = {
    runAt: 'document_start' as chrome.extensionTypes.RunAt,
    allFrames: true,
    matchOriginAsFallback: true,
    ...(exclude.length ? { excludeMatches: exclude } : {}),
  };
  const scope = { cosmetic: layerScope(sites, settings, 'cosmetic'), generic: layerScope(sites, settings, 'generic'), scriptlets: layerScope(sites, settings, 'scriptlets') };
  const push = (s: ContentScript | undefined) => s && out.push(s);
  const out: ContentScript[] = [];
  for (const world of ['MAIN', 'ISOLATED'] as World[]) {
    const frame = index.scriptlets.worlds[world];
    if (!frame) continue;
    const files = enabled.filter((id) => !omitScriptlets.has(id)).map((id) => index.scriptlets.rulesets[id]?.[world]).filter((f): f is NonNullable<typeof f> => !!f);
    if (files.length === 0) continue;
    const matches = files.some((f) => f.all) ? ['<all_urls>'] : hostsToMatches(files.flatMap((f) => f.hosts));
    push(
      scoped(
        {
          id: `hz-scriptlets-${world.toLowerCase()}`,
          js: [frame.begin, ...files.map((f) => f.file), frame.end],
          matches,
          world: world as chrome.scripting.ExecutionWorld,
          ...common,
        },
        scope.scriptlets,
      ),
    );
  }
  const buckets = enabled.flatMap((id) => (index.cosmetic.rulesets[id]?.buckets ?? []).map((b, i) => ({ id, i, b })));
  // The runtime runs on every page: it also applies the user's filters from
  // storage.session (section 19.3), with or without packaged buckets.
  if (index.cosmetic.runtime) {
    out.push({ id: 'hz-cosmetic', js: [index.cosmetic.runtime], matches: ['<all_urls>'], world: 'ISOLATED' as chrome.scripting.ExecutionWorld, ...common });
    for (const { id, i, b } of buckets) {
      push(
        scoped(
          {
            id: `hz-cosmetic-${id}-${i}`,
            js: [b.file],
            matches: b.all ? ['<all_urls>'] : hostsToMatches(b.hosts),
            world: 'ISOLATED' as chrome.scripting.ExecutionWorld,
            ...common,
          },
          scope.cosmetic,
        ),
      );
    }
    for (const id of enabled) {
      const file = index.cosmetic.rulesets[id]?.genericFile;
      if (!file) continue;
      push(scoped({ id: `hz-generic-${id}`, js: [file], matches: ['<all_urls>'], world: 'ISOLATED' as chrome.scripting.ExecutionWorld, ...common }, scope.generic));
    }
  }
  // Global Privacy Control (section 11): everywhere, trusted sites included (it blocks nothing).
  if (settings.privacy?.gpc) {
    const { excludeMatches: _e, ...all } = common;
    out.push({ id: 'hz-gpc', js: ['content/gpc.js'], matches: ['<all_urls>'], world: 'MAIN' as chrome.scripting.ExecutionWorld, ...all });
  }
  return out;
}

/** The fields that matter when comparing a registration with a desired script. */
export function normalizeContentScript(s: ContentScript): ContentScript {
  return {
    id: s.id,
    js: s.js ?? [],
    matches: s.matches ?? [],
    ...(s.excludeMatches?.length ? { excludeMatches: s.excludeMatches } : {}),
    world: s.world ?? ('ISOLATED' as chrome.scripting.ExecutionWorld),
    runAt: s.runAt ?? ('document_idle' as chrome.extensionTypes.RunAt),
    allFrames: s.allFrames ?? false,
    matchOriginAsFallback: s.matchOriginAsFallback ?? false,
  };
}

/** The static rulesets to enable: the user's choice, or the manifest defaults. */
export function desiredRulesets(settings: Settings, declared: { id: string; enabled: boolean }[]): string[] {
  const known = new Set(declared.map((r) => r.id));
  const wanted = settings.enabledRulesets ?? declared.filter((r) => r.enabled).map((r) => r.id);
  return [...new Set(wanted)].filter((id) => known.has(id)).sort();
}

/** Stable JSON: object keys sorted, undefined dropped. */
export function stableJson(x: unknown): string {
  return JSON.stringify(x, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v,
  );
}

/** FNV-1a over the stable JSON, as 8 hex digits. */
export function hashOf(x: unknown): string {
  let h = 0x811c9dc5;
  for (const ch of stableJson(x)) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
