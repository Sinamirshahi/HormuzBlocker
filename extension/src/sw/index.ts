// Service worker entry point (DESIGN.md section 12).
//
// This file only registers event listeners, synchronously, at the top level.
// A listener added after an `await` is missed when its event is what woke the
// worker. Handlers live in handlers.ts; a unit test enforces this shape.

import { onAlarm, onCommand, onInstalled, onMenuClicked, onMessage, onStartup, onStorageChanged, onTabRemoved } from './handlers.ts';
import { OBSERVE_FILTER, onObservedCompleted, onObservedError, onObservedRedirect, onPermissionsAdded } from './observer.ts';

chrome.runtime.onInstalled.addListener(onInstalled);
chrome.runtime.onStartup.addListener(onStartup);
chrome.storage.onChanged.addListener(onStorageChanged);
chrome.runtime.onMessage.addListener(onMessage);
chrome.contextMenus.onClicked.addListener(onMenuClicked);
chrome.commands.onCommand.addListener(onCommand);
chrome.tabs.onRemoved.addListener(onTabRemoved);
chrome.alarms.onAlarm.addListener(onAlarm);
chrome.permissions.onAdded.addListener(onPermissionsAdded);

// Rule 3, the optional-permission gate: the background observer (section 9).
// chrome.webRequest exists only while the optional permission is granted.
if (chrome.webRequest) {
  chrome.webRequest.onCompleted.addListener(onObservedCompleted, OBSERVE_FILTER);
  chrome.webRequest.onErrorOccurred.addListener(onObservedError, OBSERVE_FILTER);
  chrome.webRequest.onBeforeRedirect.addListener(onObservedRedirect, OBSERVE_FILTER);
}
