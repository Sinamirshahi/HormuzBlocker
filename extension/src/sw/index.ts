// Service worker entry point (DESIGN.md section 12).
//
// This file only registers event listeners, synchronously, at the top level.
// A listener added after an `await` is missed when its event is what woke the
// worker. Handlers live in handlers.ts; a unit test enforces this shape.

import { onAlarm, onCommand, onInstalled, onMenuClicked, onMessage, onStartup, onStorageChanged, onTabRemoved } from './handlers.ts';

chrome.runtime.onInstalled.addListener(onInstalled);
chrome.runtime.onStartup.addListener(onStartup);
chrome.storage.onChanged.addListener(onStorageChanged);
chrome.runtime.onMessage.addListener(onMessage);
chrome.contextMenus.onClicked.addListener(onMenuClicked);
chrome.commands.onCommand.addListener(onCommand);
chrome.tabs.onRemoved.addListener(onTabRemoved);
chrome.alarms.onAlarm.addListener(onAlarm);
