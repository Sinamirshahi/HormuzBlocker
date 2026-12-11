// Page side of the Analyzer worker (analyzer.ts): gathers what the worker
// cannot read itself (enabled rulesets, disabled rule ids, which compile units
// are in force) and sends requests to it.

import { getListsStatus, getStatus, getSubscriptions } from '../../shared/storage.ts';
import type { CheckRequest, NeedInput, OpenInput, OpenResult, Verdict, WorkerRequest } from './analyzer.ts';

export type { CheckRequest, OpenResult, Verdict };

type DnrRequest = Extract<WorkerRequest, { op: 'dnr' }>['request'];
export interface DnrResult {
  outcome: 'blocked' | 'redirected' | 'upgraded' | 'allowed' | 'rewritten' | 'none';
  deciding?: number;
  target?: string;
  rewrittenBy: number[];
  matching: number[];
  headers: number[];
  skipped: number;
}

type Body<T> = T extends unknown ? Omit<T, 'id'> : never;

/**
 * The cache key: the reconciler's last status, which names the build and
 * hashes the desired state (enabled rulesets, the user's filters, list
 * updates and subscriptions by their compile units' hashes; section 12). One
 * storage read, so a cached open does not wait for the rule queries below.
 */
export async function analyzerKey(): Promise<string> {
  const status = await getStatus();
  if (!status?.build) return `none:${Date.now()}`;
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ v: 2, build: status.build, desired: status.desiredHash, enabled: [...status.enabledRulesets].sort() })));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** What the Analyzer is built from, right now: the source maps of what is in force. */
export async function analyzerInput(): Promise<OpenInput> {
  const [build, enabled, status, subs] = await Promise.all([
    fetch(chrome.runtime.getURL('build.json'))
      .then((r) => r.text())
      .catch(() => 'unknown'),
    chrome.declarativeNetRequest.getEnabledRulesets(),
    getListsStatus(),
    getSubscriptions(),
  ]);
  const rulesets = await Promise.all(
    enabled.sort().map(async (id) => ({ id, disabled: (await chrome.declarativeNetRequest.getDisabledRuleIds({ rulesetId: id }).catch(() => [])).sort((a, b) => a - b) })),
  );
  const units = ['user', ...subs.filter((s) => s.enabled).map((s) => `sub:${s.url}`), ...enabled.filter((id) => status[id]?.state === 'updated').map((id) => `bundled:${id}`)];
  return { build, rulesets, units };
}

/** Message id of boot.js's first `open`; the client's own ids start at 1. */
export const BOOT_OPEN_ID = 0;

/** What boot.js started before the page's own script (the logger only). */
export interface BootState {
  worker: Worker;
  opened: Promise<{ key: string; result: unknown }>;
  /** When the logger's first script ran (page time). */
  startedAt: number;
}

function takeBoot(): BootState | undefined {
  const g = globalThis as { __hzAnalyzerBoot?: BootState | undefined };
  const b = g.__hzAnalyzerBoot;
  g.__hzAnalyzerBoot = undefined;
  return b;
}

export class AnalyzerClient {
  private boot = takeBoot();
  /** When this page's first script ran: boot.js, or the client's creation. */
  readonly startedAt = this.boot?.startedAt ?? performance.now();
  private worker = this.boot?.worker ?? new Worker(chrome.runtime.getURL('ui/logger/analyzer.js'), { type: 'module' });
  private next = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private opened?: Promise<OpenResult> | undefined;

  constructor() {
    this.worker.onmessage = (e: MessageEvent<{ id: number; ok: boolean; result?: unknown; error?: string }>) => {
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      if (e.data.ok) p.resolve(e.data.result);
      else p.reject(new Error(e.data.error));
    };
    this.worker.onerror = (e) => {
      for (const p of this.pending.values()) p.reject(new Error(e.message || 'analyzer worker failed'));
      this.pending.clear();
    };
  }

  private call<T>(body: Body<WorkerRequest>): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ ...body, id });
    });
  }

  /** Builds or loads the engine for the configuration in force. */
  open(): Promise<OpenResult> {
    this.opened ??= (async () => {
      const boot = this.boot?.opened;
      this.boot = undefined;
      const { key, result } = boot ? await boot : await analyzerKey().then(async (k) => ({ key: k, result: await this.call<OpenResult | NeedInput>({ op: 'open', key: k }) }));
      const r = result as OpenResult | NeedInput;
      return 'need' in r ? this.call<OpenResult>({ op: 'build', key, input: await analyzerInput() }) : r;
    })();
    this.opened.catch(() => (this.opened = undefined));
    return this.opened;
  }

  /** Builds the engine again (the configuration changed). */
  reopen(): Promise<OpenResult> {
    this.opened = undefined;
    return this.open();
  }

  async check(requests: CheckRequest[]): Promise<Verdict[]> {
    await this.open();
    return this.call<Verdict[]>({ op: 'check', requests });
  }

  dryRun(text: string, requests: CheckRequest[]): Promise<Verdict[]> {
    return this.call<Verdict[]>({ op: 'dryRun', text, requests });
  }

  dnr(rules: string, request: DnrRequest): Promise<DnrResult> {
    return this.call<DnrResult>({ op: 'dnr', rules, request });
  }

  close(): void {
    this.worker.terminate();
  }
}
