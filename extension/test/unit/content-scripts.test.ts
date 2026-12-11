import { describe, expect, it } from 'vitest';
import type { ContentIndex } from '../../src/shared/content.ts';
import { hostnameKeys, isSameOrSub } from '../../src/content/keys.ts';
import { desiredContentScripts, hostsToMatches, normalizeContentScript, trustedSiteExcludes } from '../../src/sw/desired.ts';

const index: ContentIndex = {
  scriptlets: {
    worlds: { MAIN: { begin: 'scriptlets/main/begin.js', end: 'scriptlets/main/end.js' }, ISOLATED: { begin: 'scriptlets/isolated/begin.js', end: 'scriptlets/isolated/end.js' } },
    rulesets: {
      core: { MAIN: { file: 'scriptlets/main/core.js', all: false, hosts: ['youtube.com', 'example.org'] } },
      extra: { MAIN: { file: 'scriptlets/main/extra.js', all: true, hosts: [] }, ISOLATED: { file: 'scriptlets/isolated/extra.js', all: false, hosts: ['a.example'] } },
    },
  },
  cosmetic: {
    runtime: 'content/cosmetic.js',
    rulesets: {
      core: {
        buckets: [
          { file: 'cosmetic/core/all.js', all: true, hosts: [] },
          { file: 'cosmetic/core/0.js', all: false, hosts: ['youtube.com', '1.2.3.4'] },
        ],
        generic: 10,
        specific: 2,
      },
    },
  },
};

describe('hostsToMatches', () => {
  it('covers each host and its subdomains', () => {
    expect(hostsToMatches(['youtube.com', '1.2.3.4', 'youtube.com'])).toEqual(['*://*.youtube.com/*', '*://1.2.3.4/*']);
  });
  it('falls back to <all_urls> when a host cannot be a match pattern', () => {
    expect(hostsToMatches(['example.com', 'google.*'])).toEqual(['<all_urls>']);
    expect(hostsToMatches(['bad_host.example'])).toEqual(['<all_urls>']);
  });
});

describe('desiredContentScripts', () => {
  it('registers the scriptlet framework around the enabled rulesets only', () => {
    const scripts = desiredContentScripts(index, ['core'], {});
    const main = scripts.find((s) => s.id === 'hz-scriptlets-main')!;
    expect(main.js).toEqual(['scriptlets/main/begin.js', 'scriptlets/main/core.js', 'scriptlets/main/end.js']);
    expect(main.matches).toEqual(['*://*.example.org/*', '*://*.youtube.com/*']);
    expect(main.world).toBe('MAIN');
    expect(main.runAt).toBe('document_start');
    expect(main.allFrames).toBe(true);
    expect(scripts.find((s) => s.id === 'hz-scriptlets-isolated')).toBeUndefined();
  });

  it('uses <all_urls> when any enabled ruleset has generic or entity scriptlets', () => {
    const scripts = desiredContentScripts(index, ['core', 'extra'], {});
    expect(scripts.find((s) => s.id === 'hz-scriptlets-main')!.matches).toEqual(['<all_urls>']);
    expect(scripts.find((s) => s.id === 'hz-scriptlets-isolated')!.js).toEqual(['scriptlets/isolated/begin.js', 'scriptlets/isolated/extra.js', 'scriptlets/isolated/end.js']);
  });

  it('registers the cosmetic runtime and one script per bucket', () => {
    const scripts = desiredContentScripts(index, ['core'], {});
    expect(scripts.map((s) => s.id)).toEqual(['hz-scriptlets-main', 'hz-cosmetic', 'hz-cosmetic-core-0', 'hz-cosmetic-core-1']);
    expect(scripts.find((s) => s.id === 'hz-cosmetic-core-1')!.matches).toEqual(['*://*.youtube.com/*', '*://1.2.3.4/*']);
    expect(scripts.find((s) => s.id === 'hz-cosmetic-core-0')!.matches).toEqual(['<all_urls>']);
  });

  it('registers only the cosmetic runtime when no ruleset is enabled (it applies the user filters)', () => {
    expect(desiredContentScripts(index, [], {}).map((s) => s.id)).toEqual(['hz-cosmetic']);
  });

  it('excludes trusted sites from every content script', () => {
    const scripts = desiredContentScripts(index, ['core'], { 'site.example': { network: false }, 'www.site.example': { network: false }, 'other.example': { network: true } });
    for (const s of scripts) expect(s.excludeMatches).toEqual(['*://*.site.example/*']);
  });
});

describe('helpers', () => {
  it('trustedSiteExcludes keeps only the top trusted sites', () => {
    expect(trustedSiteExcludes({ 'a.example': { network: false }, 'b.a.example': { network: false }, '10.0.0.1': { network: false } })).toEqual(['*://*.a.example/*', '*://10.0.0.1/*']);
  });
  it('normalizes registrations for comparison', () => {
    expect(normalizeContentScript({ id: 'x', js: ['a.js'], matches: ['<all_urls>'], excludeMatches: [] })).toEqual({
      id: 'x',
      js: ['a.js'],
      matches: ['<all_urls>'],
      world: 'ISOLATED',
      runAt: 'document_idle',
      allFrames: false,
      matchOriginAsFallback: false,
    });
  });
  it('builds hostname keys with parents and entities', () => {
    const { hosts, entities } = hostnameKeys('www.google.co.uk');
    expect(hosts).toEqual(['www.google.co.uk', 'google.co.uk', 'co.uk', 'uk']);
    expect(entities).toContain('google.*');
    expect(entities).toContain('www.google.co.*');
    expect(isSameOrSub('a.b.example', 'b.example')).toBe(true);
    expect(isSameOrSub('ab.example', 'b.example')).toBe(false);
  });
});
