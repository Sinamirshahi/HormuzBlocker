// Test page builders shared by the end-to-end specs.

import type { Page } from '@playwright/test';
import type { TestServer } from './server.ts';

/**
 * A page on `host` that loads ads.test/hzt/hzasset.gif?t=<tag>-top directly and a
 * cdn.test frame that loads ads.test/hzt/hzasset.gif?t=<tag>-frame.
 */
export function pageWithAdAndFrame(server: TestServer, host: string, tag: string): string {
  return server.html(
    host,
    `/p-${tag}`,
    `<!DOCTYPE html>
     <img src="${server.url('ads.test', `/hzt/hzasset.gif?t=${tag}-top`)}">
     <iframe src="${server.url('cdn.test', `/hzt/hzframe?t=${tag}-frame`)}"></iframe>`,
  );
}

/**
 * Registers a service worker on `host` that fetches a URL on request from the
 * page (a request with no top-level frame). Returns the page URL; after
 * loading it, call swFetch().
 */
export function serviceWorkerPage(server: TestServer, host: string): string {
  server.route(host, '/hzsw.js', {
    type: 'text/javascript',
    body: `
      self.addEventListener('install', () => self.skipWaiting());
      self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
      self.addEventListener('message', (e) => {
        const port = e.ports[0];
        e.waitUntil(
          fetch(e.data.url, { mode: 'no-cors', cache: 'no-store' }).then(
            (r) => port.postMessage({ ok: true, type: r.type }),
            (err) => port.postMessage({ ok: false, error: String(err) }),
          ),
        );
      });`,
  });
  return server.html(
    host,
    '/sw-page',
    `<!DOCTYPE html><script>
       window.swReady = navigator.serviceWorker.register('/hzsw.js').then(() => navigator.serviceWorker.ready);
       window.swFetch = async (url) => {
         const reg = await window.swReady;
         const ch = new MessageChannel();
         const reply = new Promise((resolve) => (ch.port1.onmessage = (e) => resolve(e.data)));
         reg.active.postMessage({ url }, [ch.port2]);
         return reply;
       };
     </script>`,
  );
}

/** Asks the page's service worker to fetch `url`; resolves with its report. */
export function swFetch(page: Page, url: string): Promise<{ ok: boolean; error?: string }> {
  return page.evaluate((u) => (window as unknown as { swFetch(u: string): Promise<{ ok: boolean }> }).swFetch(u), url);
}

/** Navigates and reports whether the navigation was blocked by the client. */
export async function gotoOutcome(page: Page, url: string): Promise<'loaded' | 'blocked' | string> {
  try {
    await page.goto(url);
    return 'loaded';
  } catch (err) {
    const msg = String((err as Error).message);
    return msg.includes('ERR_BLOCKED_BY_CLIENT') ? 'blocked' : msg.split('\n')[0]!;
  }
}

/** Prints an observation for docs/VERIFIED.md. */
export function observe(check: string, data: unknown): void {
  console.log(`OBSERVATION ${check} ${JSON.stringify(data)}`);
}
