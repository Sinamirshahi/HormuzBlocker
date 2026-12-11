// M0 check 12 (browser part): which installed Chromium-based browsers accept
// the unpacked build, and which APIs they expose. Opt-in, because it depends on
// what is installed:
//   HZ_CROSS_BROWSER=1 npx playwright test cross-browser --workers=1
//   HZ_EXT_DIR=dist    (to check the production build instead of the test build)
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test, expect, DIST_TEST, launchWithExtension, getServiceWorker, waitForRulesets } from '../support/fixtures.ts';
import { observe } from '../support/pages.ts';

const EXT = process.env['HZ_EXT_DIR'] ? path.resolve(process.env['HZ_EXT_DIR']) : DIST_TEST;

const WINDOWS = process.platform === 'win32';
const LOCAL = process.env['LOCALAPPDATA'] ?? '';
/** Install locations; a browser that is not installed is skipped. */
const PATHS: Record<string, string> = WINDOWS
  ? {
      chrome: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
      edge: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      brave: 'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
      opera: `${LOCAL}/Programs/Opera/opera.exe`,
      vivaldi: `${LOCAL}/Vivaldi/Application/vivaldi.exe`,
    }
  : {
      chrome: '/usr/bin/google-chrome-stable',
      edge: '/usr/bin/microsoft-edge-stable',
      brave: '/usr/bin/brave-browser',
      opera: '/usr/bin/opera',
      vivaldi: '/usr/bin/vivaldi-stable',
    };

const BROWSERS: { name: string; executablePath?: string; channel?: string; extraArgs?: string[] }[] = [
  { name: 'Playwright Chromium', channel: 'chromium' },
  { name: 'Google Chrome', executablePath: PATHS['chrome']! },
  // Branded Chrome ignores --load-extension unless this feature is switched off.
  { name: 'Google Chrome (switch re-enabled)', executablePath: PATHS['chrome']!, extraArgs: ['--disable-features=DisableLoadExtensionCommandLineSwitch'] },
  { name: 'Microsoft Edge', executablePath: PATHS['edge']! },
  { name: 'Brave', executablePath: PATHS['brave']! },
  { name: 'Opera', executablePath: PATHS['opera']! },
  { name: 'Vivaldi', executablePath: PATHS['vivaldi']! },
];

test.skip(process.env['HZ_CROSS_BROWSER'] !== '1', 'set HZ_CROSS_BROWSER=1 to run');

for (const b of BROWSERS) {
  test(`cross-browser: ${b.name}`, async ({ server }) => {
    if (b.executablePath && !existsSync(b.executablePath)) {
      observe('12c', { browser: b.name, installed: false });
      test.skip(true, 'not installed');
      return;
    }
    const context = await launchWithExtension(EXT, server, b);
    try {
      const version = await (async () => {
        const p = await context.newPage();
        const ua = await p.evaluate(() => navigator.userAgent);
        await p.close();
        return ua.match(/Chrome\/([\d.]+)/)?.[1] ?? ua;
      })();
      let sw;
      try {
        sw = await getServiceWorker(context, 10_000);
      } catch {
        observe('12c', { browser: b.name, chromium: version, extensionLoaded: false });
        return;
      }
      const enabledRulesets = await waitForRulesets(sw);
      const apis = await sw.evaluate(async () => {
        let topDomains = 'ok';
        try {
          await chrome.declarativeNetRequest.updateSessionRules({
            addRules: [{ id: 1, priority: 1, action: { type: 'block' as chrome.declarativeNetRequest.RuleActionType }, condition: { topDomains: ['a.test'] } }],
          });
        } catch (e) {
          topDomains = String((e as Error).message);
        }
        const ad = await chrome.declarativeNetRequest.testMatchOutcome({
          url: 'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
          initiator: 'https://news.example',
          type: 'script' as chrome.declarativeNetRequest.ResourceType,
        });
        for (let i = 0; i < 100 && !(await chrome.storage.local.get('reconciler'))['reconciler']; i++) await new Promise((r) => setTimeout(r, 100));
        const contentScripts = (await chrome.scripting.getRegisteredContentScripts()).filter((s) => s.id.startsWith('hz-')).length;
        return {
          sidePanel: typeof chrome.sidePanel,
          userScripts: typeof chrome.userScripts,
          scripting: typeof chrome.scripting,
          topDomains,
          availableStaticRules: await chrome.declarativeNetRequest.getAvailableStaticRuleCount(),
          adScriptBlockedBy: ad.matchedRules.map((r) => r.rulesetId),
          contentScripts,
        };
      });
      observe('12c', { browser: b.name, chromium: version, extensionLoaded: true, enabledRulesets, ...apis });
      expect(apis.topDomains).toBe('ok');
      expect(apis.adScriptBlockedBy).toContain('core');
      expect(apis.contentScripts).toBeGreaterThan(2);
    } finally {
      await context.close();
    }
  });
}
