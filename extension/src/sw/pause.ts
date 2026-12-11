// "Pause on this tab" (DESIGN.md section 11): nothing is blocked in a paused
// tab. The tab ids are under `tmp.tabs.paused` (a session-long state that
// decisions depend on, section 19.1); the reconciler gives each an `allow`
// for every request at TAB_OVERRIDE priority, and the worker's stylesheet
// handler inserts no hiding for it. Packaged scriptlets still run there
// (content scripts cannot be told apart by tab); the popup says so.

import { SESSION } from '../shared/ids.ts';
import { TAB_OVERRIDE } from '../shared/priorities.ts';

type Rule = chrome.declarativeNetRequest.Rule;
type RT = chrome.declarativeNetRequest.ResourceType;

export const PAUSED_KEY = 'tmp.tabs.paused';

const EVERY = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'] as RT[];

export function pausedRules(tabIds: readonly number[]): Rule[] {
  return [...new Set(tabIds)]
    .sort((a, b) => a - b)
    .slice(0, SESSION.TAB_OVERRIDES.max - SESSION.TAB_OVERRIDES.min + 1)
    .map((tabId, i) => ({ id: SESSION.TAB_OVERRIDES.min + i, priority: TAB_OVERRIDE, action: { type: 'allow' as chrome.declarativeNetRequest.RuleActionType }, condition: { tabIds: [tabId], resourceTypes: EVERY } }));
}

export async function isPaused(tabId: number): Promise<boolean> {
  return (((await chrome.storage.local.get(PAUSED_KEY))[PAUSED_KEY] as number[] | undefined) ?? []).includes(tabId);
}
