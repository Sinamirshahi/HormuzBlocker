// Event handlers of the service worker. Registered by index.ts.

import { migrate, RECONCILE_KEYS } from '../shared/storage.ts';
import { reconcile } from './reconciler.ts';

async function enableBadge(): Promise<void> {
  // The browser counts blocked requests per tab; no extension code runs for it.
  await chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: true }).catch(() => undefined);
}

export function onInstalled(details: chrome.runtime.InstalledDetails): void {
  void (async () => {
    await migrate();
    await enableBadge();
    await reconcile(`installed:${details.reason}`);
  })();
}

export function onStartup(): void {
  void (async () => {
    await enableBadge();
    await reconcile('startup');
  })();
}

export function onStorageChanged(changes: Record<string, chrome.storage.StorageChange>, area: string): void {
  if (area !== 'local') return;
  if (Object.keys(changes).some((k) => RECONCILE_KEYS.includes(k))) void reconcile('storage');
}

/**
 * Messages:
 * - `reconcile` (UI pages): run the reconciler and answer with its status.
 * - `hz:insertCSS` (cosmetic content script): insert a user-origin stylesheet
 *   into the sender's frame, replacing the one it sent before. Stateless.
 */
export function onMessage(msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void): boolean {
  const m = msg as { type?: string; css?: unknown; previous?: unknown } | null;
  if (m?.type === 'reconcile') {
    reconcile('ui').then(sendResponse, (e: unknown) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (m?.type === 'hz:insertCSS' && typeof m.css === 'string' && sender.tab?.id !== undefined) {
    const target = { tabId: sender.tab.id, frameIds: [sender.frameId ?? 0] };
    void (async () => {
      try {
        if (typeof m.previous === 'string' && m.previous) {
          await chrome.scripting.removeCSS({ target, css: m.previous, origin: 'USER' }).catch(() => undefined);
        }
        await chrome.scripting.insertCSS({ target, css: m.css as string, origin: 'USER' });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }
  return false;
}
