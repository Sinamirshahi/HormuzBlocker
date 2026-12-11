// Opens the Breakage Doctor for a tab (DESIGN.md section 10): in the side
// panel, which stays open while the tab reloads, or else in a small window.
// Called from a click: sidePanel.open() needs the user's gesture, so both
// calls are made at once, without awaiting the first.

export async function openDoctor(tabId: number): Promise<void> {
  const path = `ui/doctor/index.html?tabId=${tabId}`;
  if (chrome.sidePanel?.open) {
    try {
      void chrome.sidePanel.setOptions({ tabId, path, enabled: true });
      await chrome.sidePanel.open({ tabId });
      return;
    } catch {
      // No side panel here (or it refused): a window instead.
    }
  }
  await chrome.windows.create({ url: chrome.runtime.getURL(path), type: 'popup', width: 440, height: 640 });
}
