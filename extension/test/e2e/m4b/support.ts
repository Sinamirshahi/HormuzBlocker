// Helpers for the page-tool specs (DESIGN.md section 19.5 to 19.8).

import { expect, type BrowserContext, type Page, type Worker } from '../support/fixtures.ts';

/** Runs `fn(arg)` in the extension's isolated world of a frame, as a content script. */
export async function isolated<A, T>(sw: Worker, tabId: number, fn: (arg: A) => T | Promise<T>, arg: A, frameId = 0): Promise<T> {
  return sw.evaluate(
    async ({ tabId, src, arg, frameId }) => {
      const func = new Function(`return (${src})`)() as (a: unknown) => unknown;
      const [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, args: [arg] });
      return r!.result;
    },
    { tabId, src: fn.toString(), arg, frameId },
  ) as Promise<T>;
}

/** Starts a tool as the popup, the menu and the shortcuts do: through the worker's startTool. */
export async function startTool(ext: Page, tabId: number, tool: 'picker' | 'zapper' | 'reveal', hints?: Record<string, unknown>): Promise<{ ok: boolean; reason?: string }> {
  return ext.evaluate(({ tabId, tool, hints }) => chrome.runtime.sendMessage({ type: 'tool.start', tool, tabId, ...(hints ? { hints } : {}) }), { tabId, tool, hints });
}

export interface Inspect {
  tool?: string;
  attr?: string;
  state?: {
    mode?: string;
    selector?: string;
    count?: number;
    candidates?: { kind: string; selector: string; count: number }[];
    index?: number;
    generated?: boolean;
    warnings?: string[];
    network?: string[];
    canHide?: boolean;
    zapped?: number;
  };
}

export function inspect(sw: Worker, tabId: number): Promise<Inspect> {
  return isolated(
    sw,
    tabId,
    () => {
      const i = (self as unknown as { hzTools?: { inspect(): Record<string, unknown> } }).hzTools?.inspect() ?? {};
      return { tool: i['tool'], attr: i['attr'], state: i['state'] } as Record<string, unknown>;
    },
    null,
  ) as Promise<Inspect>;
}

/** Waits until a tool is running in the tab, and returns what it shows. */
export async function waitForTool(sw: Worker, tabId: number, tool: string): Promise<Inspect> {
  await expect.poll(async () => (await inspect(sw, tabId)).tool, { timeout: 10_000 }).toBe(tool);
  return inspect(sw, tabId);
}

/** Clicks a control of the tool's panel with a real mouse click (the panel is in a closed shadow root). */
export async function clickControl(page: Page, sw: Worker, tabId: number, name: string): Promise<void> {
  const rect = await isolated(
    sw,
    tabId,
    (n) => (self as unknown as { hzTools?: { inspect(): { rect?(x: string): unknown } } }).hzTools?.inspect().rect?.(n) ?? null,
    name,
  );
  if (!rect) throw new Error(`no control ${name}`);
  const r = rect as { x: number; y: number; width: number; height: number };
  await page.bringToFront();
  await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
}

export function userFiltersText(sw: Worker): Promise<string> {
  return sw.evaluate(async () => ((await chrome.storage.local.get('userFilters'))['userFilters'] as { text?: string } | undefined)?.text ?? '');
}

export function toolSession(sw: Worker, tabId: number): Promise<{ nonce: string; host: string } | undefined> {
  return sw.evaluate(async (k) => (await chrome.storage.local.get(k))[k] as { nonce: string; host: string } | undefined, `tmp.tool:${tabId}`);
}

export async function extensionPage(context: BrowserContext, extensionId: string): Promise<Page> {
  const p = await context.newPage();
  await p.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  return p;
}
