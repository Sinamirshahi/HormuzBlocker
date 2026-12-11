// Opens the logger (DESIGN.md section 9). Called from a click, which lets it
// ask for the observe-only webRequest permission first; the permission has
// no warning, so there is no prompt.

export async function openLogger(tabId?: number): Promise<void> {
  await chrome.permissions.request({ permissions: ['webRequest'] }).catch(() => false);
  await chrome.tabs.create({ url: chrome.runtime.getURL(`ui/logger/index.html${tabId !== undefined ? `?tab=${tabId}` : ''}`) });
}
