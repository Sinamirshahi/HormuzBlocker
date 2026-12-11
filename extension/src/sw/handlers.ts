// Event handlers of the service worker. Registered by index.ts.

import { getSettings, KEYS, migrate, RECONCILE_KEYS, removeTmpKeys, updateSettings } from '../shared/storage.ts';
import { observerSettingsChanged } from './observer.ts';
import { DOCTOR_PREFIX, doctorKey } from '../shared/doctor.ts';
import { ensureRuntimeCosmetic, FIREWALL_ALARM, reconcile } from './reconciler.ts';
import { pruneExpired } from '../shared/firewallStore.ts';
import { readRecords } from './runtimeData.ts';
import { firstRun } from './firstRun.ts';
import { ALARM } from './lists/apply.ts';
import { runUpdate } from './lists/update.ts';
import { PROCEED_KEY, type Proceed } from './strict.ts';
import { endSession, MENU_ID, onToolMessage, startTool, TOOLS, type Hints, type ToolName } from './tools.ts';

async function enableBadge(): Promise<void> {
  // The browser counts blocked requests per tab; no extension code runs for it.
  await chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: true }).catch(() => undefined);
}

export function onInstalled(details: chrome.runtime.InstalledDetails): void {
  void (async () => {
    await removeTmpKeys();
    await migrate();
    // First run: regional lists for the browser's languages (DESIGN.md section 20).
    const first = details.reason === 'install' ? await firstRun().catch(() => undefined) : undefined;
    await enableBadge();
    await reconcile(`installed:${details.reason}`);
    // The welcome panel opens once. Not in the test build, where it would get in every test's way.
    if (first && __HZ_PROFILE__ !== 'test') await chrome.tabs.create({ url: chrome.runtime.getURL('ui/dashboard/index.html#welcome') }).catch(() => undefined);
  })();
}

export function onStartup(): void {
  void (async () => {
    await removeTmpKeys();
    await enableBadge();
    await reconcile('startup');
  })();
}

export function onStorageChanged(changes: Record<string, chrome.storage.StorageChange>, area: string): void {
  if (area !== 'local') return;
  if (KEYS.settings in changes) observerSettingsChanged(changes[KEYS.settings]!);
  // The Breakage Doctor's probes (section 10) are applied by the reconciler too.
  if (Object.keys(changes).some((k) => RECONCILE_KEYS.includes(k) || k.startsWith(DOCTOR_PREFIX))) void reconcile('storage');
}

/**
 * True for a message from one of the extension's own pages (popup, dashboard),
 * also when such a page is open in a tab. Anything else with a tab is a
 * content script, which runs in a web page's process and is not trusted
 * (DESIGN.md section 19.1).
 */
export function fromExtensionPage(sender: chrome.runtime.MessageSender, extensionBase: string): boolean {
  return sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(extensionBase);
}

/** chrome-extension://<id>/ */
const extensionBase = (): string => chrome.runtime.getURL('/');

/**
 * Messages (DESIGN.md section 19.4):
 * - `reconcile` (extension pages only): run the reconciler and answer with its status.
 * - `hz:insertCSS` (cosmetic content script): insert a user-origin stylesheet
 *   into the sender's frame, replacing the one it sent before. Stateless.
 * - `hz:cs` (cosmetic content script): runtime cosmetic data was not ready;
 *   make sure it is filled and answer with the records asked for.
 */
export function onMessage(msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void): boolean {
  const m = msg as { type?: string; css?: unknown; previous?: unknown; keys?: unknown } | null;
  const trusted = fromExtensionPage(sender, extensionBase());
  if (m?.type === 'reconcile') {
    if (!trusted) return false;
    reconcile('ui').then(sendResponse, (e: unknown) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (m?.type === 'lists.update') {
    if (!trusted) return false;
    const force = (msg as { force?: unknown }).force === true;
    void (async () => {
      try {
        // First bring the rules up to date, so the list-download rule covers a list just subscribed.
        await reconcile('lists-prepare');
        const summary = await runUpdate({ force });
        const status = await reconcile('lists');
        sendResponse({ ok: true, summary, status });
      } catch (e) {
        sendResponse({ ok: false, error: String((e as Error)?.message ?? e) });
      }
    })();
    return true;
  }
  if (m?.type === 'strict.proceed' || m?.type === 'strict.exempt') {
    if (!trusted) return false;
    const tabId = sender.tab?.id;
    let host = '';
    try {
      const u = new URL(String((msg as { url?: unknown }).url));
      if (u.protocol === 'http:' || u.protocol === 'https:') host = u.hostname;
    } catch {
      /* not a URL */
    }
    if (!host || (m.type === 'strict.proceed' && tabId === undefined)) return false;
    void (async () => {
      if (m.type === 'strict.proceed') {
        const cur = ((await chrome.storage.local.get(PROCEED_KEY))[PROCEED_KEY] as Proceed[] | undefined) ?? [];
        if (!cur.some((p) => p.tabId === tabId && p.host === host)) await chrome.storage.local.set({ [PROCEED_KEY]: [...cur, { tabId: tabId!, host }] });
      } else {
        const s = await getSettings();
        await updateSettings({ strictExempt: [...new Set([...(s.strictExempt ?? []), host])].sort() });
      }
      const status = await reconcile('strict');
      sendResponse({ ok: !status.error, ...(status.error ? { error: status.error } : {}) });
    })();
    return true;
  }
  if (m?.type === 'tool.start') {
    if (!trusted) return false;
    const t = msg as { tool?: unknown; tabId?: unknown; hints?: Hints };
    if (!TOOLS.includes(t.tool as ToolName) || typeof t.tabId !== 'number') return false;
    startTool(t.tool as ToolName, t.tabId, t.hints).then(sendResponse, (e: unknown) => sendResponse({ ok: false, reason: String(e) }));
    return true;
  }
  if (typeof m?.type === 'string' && m.type.startsWith('hz:tool.')) {
    onToolMessage(m as { type: string }, sender).then(
      (r) => sendResponse(r ?? { ok: false }),
      (e: unknown) => sendResponse({ ok: false, reason: String((e as Error)?.message ?? e) }),
    );
    return true;
  }
  if (m?.type === 'hz:cs') {
    void (async () => {
      await ensureRuntimeCosmetic().catch(() => undefined);
      sendResponse((await readRecords(m.keys)) ?? {});
    })();
    return true;
  }
  if (m?.type === 'hz:removeCSS' && typeof m.css === 'string' && sender.tab?.id !== undefined) {
    // Reveal lifts the frame's user-origin sheet (section 19.9).
    void chrome.scripting
      .removeCSS({ target: senderDocument(sender, sender.tab.id), css: m.css, origin: 'USER' })
      .then(() => sendResponse({ ok: true }), (e: unknown) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (m?.type === 'hz:insertCSS' && typeof m.css === 'string' && sender.tab?.id !== undefined) {
    const target = senderDocument(sender, sender.tab.id);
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

/**
 * The sender's own document. Not its tab and frame: a worker woken by the
 * message may answer after the tab has moved on to another page, and the
 * stylesheet must not land there (found in M6).
 */
function senderDocument(sender: chrome.runtime.MessageSender, tabId: number): chrome.scripting.InjectionTarget {
  return sender.documentId ? { tabId, documentIds: [sender.documentId] } : { tabId, frameIds: [sender.frameId ?? 0] };
}

/** "Block element…" in the page's right-click menu (DESIGN.md section 19.5). */
export function onMenuClicked(info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab): void {
  if (info.menuItemId !== MENU_ID || tab?.id === undefined) return;
  const hints: Hints = {
    ...(info.frameId !== undefined ? { frameId: info.frameId } : {}),
    ...(info.frameUrl ? { frameUrl: info.frameUrl } : {}),
    ...(info.srcUrl ? { srcUrl: info.srcUrl } : {}),
    ...(info.linkUrl ? { linkUrl: info.linkUrl } : {}),
    ...(info.mediaType ? { mediaType: info.mediaType } : {}),
  };
  void startTool('picker', tab.id, hints);
}

/** Keyboard shortcuts, assigned by the user at chrome://extensions/shortcuts. */
export function onCommand(command: string, tab?: chrome.tabs.Tab): void {
  const tool = ({ 'tool-picker': 'picker', 'tool-zapper': 'zapper', 'tool-reveal': 'reveal' } as Record<string, ToolName>)[command];
  if (tool && tab?.id !== undefined) void startTool(tool, tab.id);
}

/** A closed tab's session and its "Proceed" exceptions go with it. */
export function onTabRemoved(tabId: number): void {
  void endSession(tabId);
  // A Doctor run on the tab ends with it; the reconciler then lifts its probes.
  void chrome.storage.local.remove(doctorKey(tabId));
  void (async () => {
    const cur = ((await chrome.storage.local.get(PROCEED_KEY))[PROCEED_KEY] as Proceed[] | undefined) ?? [];
    if (cur.some((p) => p.tabId === tabId)) {
      await chrome.storage.local.set({ [PROCEED_KEY]: cur.filter((p) => p.tabId !== tabId) });
      await reconcile('tab-closed');
    }
  })();
}

/** The list-update alarm (DESIGN.md section 21.2). */
export function onAlarm(alarm: chrome.alarms.Alarm): void {
  if (alarm.name === FIREWALL_ALARM) {
    // An expiring firewall rule ended (section 7); the storage change runs the reconciler.
    void pruneExpired();
    return;
  }
  if (alarm.name !== ALARM) return;
  void (async () => {
    await runUpdate({ force: false }).catch(() => undefined);
    // The schedule changed even if no list did.
    await reconcile('lists-alarm');
  })();
}
