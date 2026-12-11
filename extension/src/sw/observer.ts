// The background observer (DESIGN.md sections 9 and 12, decision D10): when
// the user keeps the traffic journal "always", the worker records finished
// requests into the journal through observe-only webRequest listeners.
//
// The optional webRequest permission is the gate: index.ts registers these
// listeners at the top level only while `chrome.webRequest` exists. The
// logger page asks for the same permission and gives it back when it closes,
// unless the journal is "always" (ui/logger/main.tsx), so the permission is
// held only while the observer is on or a logger is open. A worker that
// started while only a logger held it removes its own listeners at the first
// event, and gives the permission back if no logger is open any more.

import { entryOf, errorOutcome, journalAppend, type Outcome } from '../shared/journal.ts';
import { getSettings, type Settings } from '../shared/storage.ts';

export const OBSERVE_FILTER: chrome.webRequest.RequestFilter = { urls: ['<all_urls>'] };
export const LOGGER_PATH = 'ui/logger/index.html';

type Done = { url: string; type: string; method: string; tabId: number; initiator?: string; timeStamp: number };

export function onObservedCompleted(d: chrome.webRequest.OnCompletedDetails): void {
  void record(d, 'allowed');
}

export function onObservedError(d: chrome.webRequest.OnErrorOccurredDetails): void {
  void record(d, errorOutcome(d.error));
}

export function onObservedRedirect(d: chrome.webRequest.OnBeforeRedirectDetails): void {
  // A redirect to one of the extension's resources is a filter's redirect=; others continue and finish later.
  if (d.redirectUrl.startsWith(chrome.runtime.getURL(''))) void record(d, 'redirected');
}

async function record(d: Done, outcome: Outcome): Promise<void> {
  if ((await getSettings()).journal !== 'always') {
    await stopObserver();
    return;
  }
  const e = entryOf(d, outcome, chrome.runtime.getURL('').slice(0, -1));
  if (e) await journalAppend([e]);
}

/** Registers the listeners in this worker instance (the permission was granted after it started). */
export function startObserver(): void {
  const wr = chrome.webRequest;
  if (!wr || wr.onCompleted.hasListener(onObservedCompleted)) return;
  wr.onCompleted.addListener(onObservedCompleted, OBSERVE_FILTER);
  wr.onErrorOccurred.addListener(onObservedError, OBSERVE_FILTER);
  wr.onBeforeRedirect.addListener(onObservedRedirect, OBSERVE_FILTER);
}

/** Removes the listeners, and gives the permission back unless a logger page is open. */
export async function stopObserver(): Promise<void> {
  const wr = chrome.webRequest;
  if (wr) {
    wr.onCompleted.removeListener(onObservedCompleted);
    wr.onErrorOccurred.removeListener(onObservedError);
    wr.onBeforeRedirect.removeListener(onObservedRedirect);
  }
  if (!(await chrome.permissions.contains({ permissions: ['webRequest'] }))) return;
  if (await loggerOpen()) return;
  await chrome.permissions.remove({ permissions: ['webRequest'] }).catch(() => undefined);
}

async function loggerOpen(): Promise<boolean> {
  const url = chrome.runtime.getURL(LOGGER_PATH);
  const contexts = await chrome.runtime.getContexts({}).catch(() => []);
  return contexts.some((c) => c.documentUrl?.startsWith(url));
}

export function onPermissionsAdded(p: chrome.permissions.Permissions): void {
  if (!p.permissions?.includes('webRequest')) return;
  void getSettings().then((s) => {
    if (s.journal === 'always') startObserver();
  });
}

export function observerSettingsChanged(change: chrome.storage.StorageChange): void {
  const was = (change.oldValue as Settings | undefined)?.journal;
  const now = (change.newValue as Settings | undefined)?.journal;
  if (was === now) return;
  if (now === 'always') startObserver();
  else if (was === 'always') void stopObserver();
}
