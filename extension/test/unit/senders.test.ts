import { beforeAll, describe, expect, it } from 'vitest';

beforeAll(() => {
  (globalThis as unknown as { chrome: unknown }).chrome = { runtime: { id: 'extid', getURL: (p: string) => `chrome-extension://extid${p}` } };
});

describe('fromExtensionPage (DESIGN.md section 19.1)', () => {
  it('accepts the extension own pages, also in a tab, and nothing else', async () => {
    const { fromExtensionPage } = await import('../../src/sw/handlers.ts');
    const origin = 'chrome-extension://extid/';
    expect(fromExtensionPage({ id: 'extid', url: 'chrome-extension://extid/ui/popup/index.html' }, origin)).toBe(true);
    expect(fromExtensionPage({ id: 'extid', url: 'chrome-extension://extid/ui/dashboard/index.html#filters', tab: { id: 3 } as chrome.tabs.Tab }, origin)).toBe(true);
    expect(fromExtensionPage({ id: 'extid', url: 'https://site.example/', tab: { id: 3 } as chrome.tabs.Tab, frameId: 0 }, origin)).toBe(false);
    expect(fromExtensionPage({ id: 'other', url: 'chrome-extension://extid/ui/popup/index.html' }, origin)).toBe(false);
    expect(fromExtensionPage({ id: 'extid' }, origin)).toBe(false);
    expect(fromExtensionPage({ id: 'extid', url: 'chrome-extension://extid.evil.example/x' }, origin)).toBe(false);
  });
});
