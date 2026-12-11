// Service worker of the test build: the production worker plus probes used by
// the end-to-end suite. The probes are reachable from tests as
// `globalThis.__hzProbe` through Playwright's worker.evaluate().

import '../../src/sw/index.ts';
import initWasm, { Analyzer } from '../../generated/wasm/hormuz_wasm.js';

const GATE_KEY = 'probe.gate';

// Optional-permission gate (DESIGN.md section 12, rule 3): the API object exists
// only while the optional webRequest permission is granted.
if (chrome.webRequest) {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      void recordGateHit(details.url);
      return undefined;
    },
    { urls: ['<all_urls>'] },
  );
}

// Stateless user-origin CSS handler, as in DESIGN.md section 8.
chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  const m = msg as { type?: string; css?: string } | null;
  if (m?.type === 'probe:insertCSS' && sender.tab?.id !== undefined && typeof m.css === 'string') {
    chrome.scripting
      .insertCSS({ target: { tabId: sender.tab.id, frameIds: [sender.frameId ?? 0] }, css: m.css, origin: 'USER' })
      .then(
        () => sendResponse({ ok: true }),
        (err: unknown) => sendResponse({ ok: false, error: String(err) }),
      );
    return true;
  }
  if (m?.type === 'probe:ping') {
    sendResponse({ ok: true, at: Date.now() });
  }
  return false;
});

async function recordGateHit(url: string): Promise<void> {
  const stored = (await chrome.storage.session.get(GATE_KEY))[GATE_KEY] as string[] | undefined;
  const hits = stored ?? [];
  hits.push(url);
  await chrome.storage.session.set({ [GATE_KEY]: hits.slice(-200) });
}

const probe = {
  webRequestAvailable(): boolean {
    return typeof chrome.webRequest !== 'undefined';
  },
  async gateHits(): Promise<string[]> {
    return ((await chrome.storage.session.get(GATE_KEY))[GATE_KEY] as string[] | undefined) ?? [];
  },
  /** Instantiates the WASM module; returns milliseconds taken. */
  async loadWasm(): Promise<number> {
    const t0 = performance.now();
    await initWasm({ module_or_path: chrome.runtime.getURL('wasm/hormuz_wasm_bg.wasm') });
    return performance.now() - t0;
  },
  analyze(filters: string, url: string, sourceUrl: string, type: string): unknown {
    return Analyzer.fromFilters(filters).check(url, sourceUrl, type, undefined);
  },
};

Object.assign(globalThis, { __hzProbe: probe });
