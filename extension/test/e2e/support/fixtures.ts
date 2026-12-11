// Playwright fixtures for testing the extension in Playwright's bundled
// Chromium. Branded Chrome no longer accepts --load-extension; the bundled
// Chromium does, also in headless mode when channel is 'chromium'.

import { test as base, expect, chromium, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TestServer } from './server.ts';

export { expect };
export type { BrowserContext, Page, Worker };

export const DIST_TEST = path.resolve(import.meta.dirname, '..', '..', '..', '..', 'dist-test');

export interface LaunchOptions {
  channel?: string;
  executablePath?: string;
  headless?: boolean;
  extraArgs?: string[];
  /** Reuse a profile (e.g. to test a browser restart); it is not deleted on close. */
  userDataDir?: string;
  /**
   * Load `extensionPath` as given instead of from a private copy. Use with a
   * copy from copyExtension() when two launches must see the same extension id.
   */
  noCopy?: boolean;
}

/**
 * A private copy of an extension directory. Chrome writes indexed rulesets into
 * an unpacked extension's own folder (_metadata/) when it loads it, so browsers
 * running in parallel must not share one folder: on Windows the writes collide
 * and the extension fails to load.
 */
export async function copyExtension(extensionPath: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hz-extcopy-'));
  await cp(extensionPath, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}_metadata`) });
  return dir;
}

export async function launchWithExtension(
  extensionPath: string,
  server: TestServer,
  opts: LaunchOptions = {},
): Promise<BrowserContext> {
  const ownCopy = opts.noCopy ? undefined : await copyExtension(extensionPath);
  if (ownCopy) extensionPath = ownCopy;
  const userDataDir = opts.userDataDir ?? (await mkdtemp(path.join(os.tmpdir(), 'hz-e2e-')));
  const context = await chromium.launchPersistentContext(userDataDir, {
    // HZ_BROWSER=<path>: run the suite in another Chromium build (the M8 smoke run on the minimum version, 145).
    ...(opts.executablePath ? { executablePath: opts.executablePath } : process.env['HZ_BROWSER'] && !opts.channel ? { executablePath: process.env['HZ_BROWSER'] } : { channel: opts.channel ?? 'chromium' }),
    headless: opts.headless ?? process.env['HZ_HEADED'] !== '1',
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      '--host-resolver-rules=MAP *.test 127.0.0.1',
      `--unsafely-treat-insecure-origin-as-secure=${server.secureOrigins().join(',')}`,
      ...(opts.extraArgs ?? []),
    ],
  });
  context.once('close', () => {
    if (!opts.userDataDir) void rm(userDataDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    if (ownCopy) void rm(ownCopy, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  });
  return context;
}

/** The tab showing `pageUrl` (match patterns ignore the port). */
export async function tabIdOf(sw: Worker, pageUrl: string): Promise<number> {
  return sw.evaluate(async (u) => {
    const [tab] = await chrome.tabs.query({ url: u.replace(/:\d+\//, '/').split('?')[0] });
    return tab!.id!;
  }, pageUrl);
}

/** Waits until the reconciler has run since `since` and returns its status. */
export async function waitForReconcile(sw: Worker, since = 0, timeout = 10_000): Promise<{ ok: boolean; at: number; refused: unknown[]; error?: string }> {
  return sw.evaluate(
    async ({ since, timeout }) => {
      const end = Date.now() + timeout;
      for (;;) {
        const s = (await chrome.storage.local.get('reconciler'))['reconciler'] as { at: number; ok: boolean; refused: unknown[] } | undefined;
        if (s && s.at > since) return s;
        if (Date.now() > end) throw new Error('reconciler did not run');
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    { since, timeout },
  );
}

const isExtensionWorker = (w: Worker) => w.url().startsWith('chrome-extension://');

/**
 * The extension's service worker, waiting for it to start if needed. Polls as
 * well as listening, so a worker that appears between the two is not missed.
 */
export async function getServiceWorker(context: BrowserContext, timeout = 30_000): Promise<Worker> {
  const end = Date.now() + timeout;
  for (;;) {
    const sw = context.serviceWorkers().find(isExtensionWorker);
    if (sw) return sw;
    const remaining = end - Date.now();
    if (remaining <= 0) throw new Error(`extension service worker did not start within ${timeout} ms`);
    await context.waitForEvent('serviceworker', { predicate: isExtensionWorker, timeout: Math.min(1_000, remaining) }).catch(() => undefined);
  }
}

/**
 * Follows and controls the extension's service worker through the DevTools
 * ServiceWorker domain. Playwright does not report a stopped worker as closed
 * and keeps one Worker handle across restarts; evaluate() on it reaches the
 * current instance. So status comes from DevTools, not from Playwright.
 */
export class WorkerMonitor {
  readonly statuses: string[] = [];
  private versionId = '';

  private constructor(
    private readonly page: Page,
    private readonly cdp: import('@playwright/test').CDPSession,
  ) {}

  static async attach(context: BrowserContext, extensionId: string): Promise<WorkerMonitor> {
    const page = await context.newPage();
    await page.goto('about:blank');
    const cdp = await context.newCDPSession(page);
    const monitor = new WorkerMonitor(page, cdp);
    cdp.on('ServiceWorker.workerVersionUpdated', (e) => {
      for (const v of (e as { versions: { versionId: string; scriptURL: string; runningStatus: string }[] }).versions) {
        if (!v.scriptURL.startsWith(`chrome-extension://${extensionId}/`)) continue;
        monitor.versionId = v.versionId;
        if (monitor.statuses.at(-1) !== v.runningStatus) monitor.statuses.push(v.runningStatus);
      }
    });
    await cdp.send('ServiceWorker.enable');
    await monitor.waitUntil(() => monitor.versionId !== '', 5_000, 'no service worker version reported');
    return monitor;
  }

  get status(): string | undefined {
    return this.statuses.at(-1);
  }

  /** Stops the worker, the way the browser does after it has been idle. */
  async stop(): Promise<void> {
    await this.cdp.send('ServiceWorker.stopWorker', { versionId: this.versionId });
    await this.waitUntil(() => this.status === 'stopped', 10_000, 'service worker did not stop');
  }

  /** True if the worker started (again) after statuses[mark]. */
  startedSince(mark: number): boolean {
    return this.statuses.slice(mark).some((s) => s === 'starting' || s === 'running');
  }

  async waitUntil(cond: () => boolean, timeout: number, message: string): Promise<void> {
    const end = Date.now() + timeout;
    while (!cond()) {
      if (Date.now() > end) throw new Error(message);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async detach(): Promise<void> {
    await this.cdp.detach().catch(() => undefined);
    await this.page.close().catch(() => undefined);
  }
}

export type Rule = chrome.declarativeNetRequest.Rule;

/**
 * Waits until the static rulesets the manifest enables are reported enabled.
 * getEnabledRulesets() does not wait for loading: right after startup it can
 * return [] (observed in M0). Resolves with the enabled ids; gives up after
 * `timeout` and returns what is enabled then (a ruleset may legitimately be
 * left disabled, e.g. over the regex limit).
 */
export async function waitForRulesets(sw: Worker, timeout = 5_000): Promise<string[]> {
  return sw.evaluate(async (ms) => {
    const wanted = (chrome.runtime.getManifest().declarative_net_request?.rule_resources ?? []).filter((r) => r.enabled).map((r) => r.id);
    const end = Date.now() + ms;
    let enabled: string[] = [];
    for (;;) {
      enabled = await chrome.declarativeNetRequest.getEnabledRulesets();
      if (wanted.every((id) => enabled.includes(id)) || Date.now() > end) return enabled;
      await new Promise((r) => setTimeout(r, 50));
    }
  }, timeout);
}

/** Replaces all session rules. */
export async function setSessionRules(sw: Worker, rules: Rule[]): Promise<void> {
  await sw.evaluate(async (addRules) => {
    const old = await chrome.declarativeNetRequest.getSessionRules();
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old.map((r) => r.id), addRules });
  }, rules);
}

/** Replaces all dynamic rules. */
export async function setDynamicRules(sw: Worker, rules: Rule[]): Promise<void> {
  await sw.evaluate(async (addRules) => {
    const old = await chrome.declarativeNetRequest.getDynamicRules();
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old.map((r) => r.id), addRules });
  }, rules);
}

export async function openExtensionPage(context: BrowserContext, extensionId: string, pagePath = 'ui/popup/index.html'): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/${pagePath}`);
  return page;
}

/**
 * Runs `window.__hzOnGesture()` (installed by the caller with page.evaluate)
 * from a real click, so it has transient user activation. Returns
 * `{ ok, value }` or `{ ok: false, error }`.
 */
export async function runWithUserGesture(page: Page): Promise<{ ok: boolean; value?: unknown; error?: string }> {
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    if (document.getElementById('hz-gesture')) return;
    const button = document.createElement('button');
    button.id = 'hz-gesture';
    button.textContent = 'gesture';
    button.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483647';
    button.onclick = () => {
      const fn = w['__hzOnGesture'] as () => Promise<unknown>;
      w['__hzGestureResult'] = fn().then(
        (value) => ({ ok: true, value }),
        (err: unknown) => ({ ok: false, error: String((err as Error)?.message ?? err) }),
      );
    };
    document.body.append(button);
  });
  await page.click('#hz-gesture');
  return page.evaluate(() => (window as unknown as Record<string, unknown>)['__hzGestureResult'] as Promise<{ ok: boolean }>);
}

/** Writes an ad-hoc extension (file name -> content) to a temp dir; returns its path. */
export async function makeExtension(files: Record<string, string | Buffer | object>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hz-ext-'));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    const data = typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2);
    await writeFile(file, data);
  }
  return dir;
}

/**
 * Launches an ad-hoc extension in its own browser and returns its context and
 * worker (or the error if the worker never started: the extension failed to load).
 */
export async function launchAdHoc(
  server: TestServer,
  files: Record<string, string | Buffer | object>,
  opts: LaunchOptions = {},
): Promise<{ context: BrowserContext; sw?: Worker; error?: string; extensionId?: string }> {
  const dir = await makeExtension(files);
  const context = await launchWithExtension(dir, server, opts);
  context.once('close', () => void rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined));
  try {
    const sw = await getServiceWorker(context, 10_000);
    return { context, sw, extensionId: new URL(sw.url()).host };
  } catch (err) {
    return { context, error: String((err as Error).message) };
  }
}

interface TestFixtures {
  extensionPath: string;
  context: BrowserContext;
  sw: Worker;
  extensionId: string;
}

interface WorkerFixtures {
  server: TestServer;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  server: [
    async ({}, use) => {
      const server = await TestServer.start();
      await use(server);
      await server.close();
    },
    { scope: 'worker' },
  ],
  extensionPath: [DIST_TEST, { option: true }],
  // The context is handed out only once the extension's worker runs, its
  // static rulesets are loaded and the install-time reconciler run is done, so
  // a test's first navigation is filtered and its own changes are not raced.
  context: async ({ extensionPath, server }, use) => {
    server.reset();
    const context = await launchWithExtension(extensionPath, server);
    const sw = await getServiceWorker(context);
    await waitForRulesets(sw);
    if (extensionPath === DIST_TEST) await waitForReconcile(sw);
    await use(context);
    await context.close();
  },
  sw: async ({ context }, use) => {
    await use(await getServiceWorker(context));
  },
  extensionId: async ({ sw }, use) => {
    await use(new URL(sw.url()).host);
  },
});
