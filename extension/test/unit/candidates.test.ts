import { describe, expect, it } from 'vitest';
import { byPosition, candidates, isStableName, networkCandidates, type Described, type Probe } from '../../src/content/tools/candidates.ts';

describe('isStableName (DESIGN.md 19.7)', () => {
  it('rejects names that look generated', () => {
    for (const n of ['css-1dbjc4n', 'sc-bdVaJa', 'jsx-3287463', 'r-1awozwy', '_3xk2a', 'x1lliihq', 'post-98231', 'svelte-1tky8bj', ':r1a:', 'Card_wrapper__3hP9x', 'a'.repeat(41)]) {
      expect(isStableName(n), n).toBe(false);
    }
  });
  it('keeps names a person would write', () => {
    for (const n of ['ad-banner', 'sidebar', 'promo', 'col-12', 'mainContent', 'btn-primary', 'site-header', 'top10', 'h2', 'sponsored']) {
      expect(isStableName(n), n).toBe(true);
    }
  });
});

/** A tiny fake page: each element has an index; selectors map to sets of indices. */
function page(sets: Record<string, number[]>, target: number): Probe {
  return (sel) => {
    const s = sets[sel];
    if (!s) return null;
    return { count: s.length, key: s.join(','), includesTarget: s.includes(target), matchesRoot: s.includes(-1) };
  };
}

const card = (extra: Partial<Described> = {}): Described => ({ tag: 'div', classes: ['promo-card', 'sponsored'], attrs: [], nthOfType: 2, sameTagSiblings: 4, ...extra });
const list: Described = { tag: 'section', id: 'feed', classes: ['feed'], attrs: [], nthOfType: 1, sameTagSiblings: 1 };
const rarity = (c: string) => ({ sponsored: 4, 'promo-card': 6 })[c] ?? 1;

describe('candidates', () => {
  it('offers only this one, all like it, and broader, with their counts', () => {
    const chain = [card(), list];
    const probe = page(
      {
        'div.sponsored.promo-card': [1, 2, 3, 4],
        '.sponsored': [1, 2, 3, 4, 9],
        '#feed div.sponsored.promo-card': [1, 2, 3, 4],
        '#feed > div:nth-of-type(2)': [2],
      },
      2,
    );
    const { list: got, generated } = candidates(chain, 0, probe, rarity);
    expect(generated).toBe(false);
    expect(got).toEqual([
      { kind: 'one', selector: '#feed > div:nth-of-type(2)', count: 1 },
      { kind: 'like', selector: 'div.sponsored.promo-card', count: 4 },
      { kind: 'broader', selector: '.sponsored', count: 5 },
    ]);
  });

  it('prefers a stable id for only this one', () => {
    const chain = [card({ id: 'taboola-below' }), list];
    const probe = page({ '#taboola-below': [2], 'div.sponsored.promo-card': [1, 2], '.sponsored': [1, 2] }, 2);
    const got = candidates(chain, 0, probe, rarity).list;
    expect(got[0]).toEqual({ kind: 'one', selector: '#taboola-below', count: 1 });
    // .sponsored matches the same elements as the class selector: merged, shorter text kept.
    expect(got.map((c) => c.selector)).toEqual(['#taboola-below', '.sponsored']);
  });

  it('falls back to position and says the names were generated', () => {
    const chain: Described[] = [{ tag: 'div', classes: ['css-1dbjc4n', 'r-1awozwy'], attrs: [], nthOfType: 3, sameTagSiblings: 5 }, list];
    const probe = page({ '#feed > div:nth-of-type(3)': [3] }, 3);
    expect(candidates(chain, 0, probe, rarity)).toEqual({ list: [{ kind: 'one', selector: '#feed > div:nth-of-type(3)', count: 1 }], generated: true });
  });

  it('never offers a selector that matches html or body, or that misses the target', () => {
    const chain = [card(), list];
    const probe = page({ 'div.sponsored.promo-card': [-1, 2], '.sponsored': [7], '#feed > div:nth-of-type(2)': [2] }, 2);
    expect(candidates(chain, 0, probe, rarity).list.map((c) => c.selector)).toEqual(['#feed > div:nth-of-type(2)']);
  });

  it('builds position paths from the nearest stable ancestor, or body', () => {
    const a: Described = { tag: 'a', classes: [], attrs: [], nthOfType: 1, sameTagSiblings: 1 };
    const li: Described = { tag: 'li', classes: [], attrs: [], nthOfType: 2, sameTagSiblings: 3 };
    expect(byPosition([a, li, list], 0, rarity)).toBe('#feed > li:nth-of-type(2) > a');
    expect(byPosition([a, li], 0, rarity)).toBe('body > li:nth-of-type(2) > a');
  });
});

describe('networkCandidates', () => {
  it('goes from the file to its directories to the host, all limited to the site', () => {
    expect(networkCandidates('https://ads.example.net/embed/v2/banner.js?x=1', 'image', 'site.example', 'https://site.example/article')).toEqual([
      '||ads.example.net/embed/v2/banner.js$image,domain=site.example',
      '||ads.example.net/embed/v2/$image,domain=site.example',
      '||ads.example.net/embed/$image,domain=site.example',
      '||ads.example.net^$image,domain=site.example',
    ]);
  });
  it('never offers a filter that would match the page itself', () => {
    expect(networkCandidates('https://site.example/media/a.png', 'image', 'site.example', 'https://site.example/media/page.html')).toEqual(['||site.example/media/a.png$image,domain=site.example']);
  });
  it('keeps a port in the path candidates', () => {
    expect(networkCandidates('http://cdn.example:8080/a/b.png', 'image', 's.example', 'http://s.example/')).toEqual([
      '||cdn.example:8080/a/b.png$image,domain=s.example',
      '||cdn.example:8080/a/$image,domain=s.example',
      '||cdn.example^$image,domain=s.example',
    ]);
  });
  it('cuts the path before characters with a meaning in filter syntax', () => {
    expect(networkCandidates('https://cdn.example/a$b/c.png', 'image', 's.example', 'https://s.example/')[0]).toBe('||cdn.example/a$image,domain=s.example');
  });
});
