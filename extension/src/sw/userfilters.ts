// The compile job for the user's own filters (DESIGN.md section 19.2). Run by
// the reconciler. The unit in IndexedDB is reused while its hash matches the
// inputs (text, compiler, limits), so a browser start with unchanged filters
// loads no WASM; a job cut short is simply repeated by the next run.

import { USER_FILTER_LIMITS } from '../shared/budgets.ts';
import { registryFromData, type RegistryData } from '../shared/scriptletGen.ts';
import { compileLists, compilerVersion, loadResources, type CompileOptions, type CompileResult, type Resource, type ScriptletFilter } from '../shared/compiler.ts';
import { idbGet, idbPut } from '../shared/idb.ts';
import { DYNAMIC } from '../shared/ids.ts';
import { USER_OFFSET } from '../shared/priorities.ts';
import { runtimeCosmetic, type Part } from '../shared/runtimeCosmetic.ts';
import { getUserFilters, getUserFiltersStatus, KEYS, type LineInfo, type UserFiltersStatus } from '../shared/storage.ts';
import { sha256Hex } from '../shared/userFilters.ts';

type Rule = chrome.declarativeNetRequest.Rule;

export interface UserUnit {
  hash: string;
  dnr: Rule[];
  map: string[];
  /** Runtime cosmetic data, per key (section 19.3). */
  cs: Record<string, Part>;
  scriptlets: ScriptletFilter[];
  status: UserFiltersStatus;
}

const UNIT_KEY = 'user';
const FORMAT = 1;

export function userCompileOptions(resources: Resource[], rejectedRegex: Record<string, string>): CompileOptions {
  return {
    idBase: DYNAMIC.USER_FILTERS.min,
    priorityOffset: USER_OFFSET,
    maxRules: USER_FILTER_LIMITS.RULES,
    maxRegex: USER_FILTER_LIMITS.REGEX,
    maxUnsafe: USER_FILTER_LIMITS.UNSAFE,
    merge: false,
    trusted: true,
    rejectedRegex,
    resources,
    lines: true,
  };
}

/** The status record of section 19.2, from a compile's per-line results. */
export function statusOf(hash: string, textHash: string, result: Pick<CompileResult, 'dnr'> & { lines?: LineInfo[] }): UserFiltersStatus {
  const lines = result.lines ?? [];
  const on = lines.filter((l) => l.state !== 'off');
  const scopes: Record<string, number[]> = {};
  for (const l of lines) for (const k of l.scope.length ? l.scope : ['*']) (scopes[k] ??= []).push(l.n);
  return {
    hash,
    textHash,
    at: Date.now(),
    ok: true,
    counts: {
      lines: lines.length,
      network: on.filter((l) => l.kind === 'network').length,
      cosmetic: on.filter((l) => l.kind === 'cosmetic').length,
      scriptlet: on.filter((l) => l.kind === 'scriptlet').length,
      off: lines.length - on.length,
      dropped: on.filter((l) => l.state === 'dropped').length,
      pending: on.filter((l) => l.state === 'pending').length,
      overBudget: on.filter((l) => l.state === 'over-budget').length,
      rules: result.dnr.length,
      regex: result.dnr.filter((r) => r.condition.regexFilter !== undefined).length,
      unsafe: result.dnr.filter((r) => r.action.type === 'redirect' || r.action.type === 'modifyHeaders').length,
    },
    problems: on.filter((l) => l.state !== 'ok').map((l) => ({ n: l.n, state: l.state, reason: l.reason ?? '' })),
    scopes,
  };
}

/** Regexes Chromium refuses, with the reason (as the build's validate-regex step). */
export async function refusedRegexes(rules: Rule[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of rules) {
    const regex = r.condition.regexFilter;
    if (regex === undefined || out[regex]) continue;
    const res = await chrome.declarativeNetRequest.isRegexSupported({
      regex,
      isCaseSensitive: r.condition.isUrlFilterCaseSensitive ?? false,
      requireCapturing: !!r.action.redirect?.regexSubstitution,
    });
    if (!res.isSupported) out[regex] = res.reason ?? 'unsupported';
  }
  return out;
}

/** Compiles the user's filters if the stored unit is stale, and returns the unit. */
export async function ensureUserUnit(): Promise<UserUnit> {
  const { text } = await getUserFilters();
  const textHash = await sha256Hex(text);
  const userScripts = !!chrome.userScripts;
  const hash = await sha256Hex(JSON.stringify({ FORMAT, textHash, compiler: await compilerVersion(), limits: USER_FILTER_LIMITS, userScripts }));
  const stored = await idbGet<UserUnit>('listUnits', UNIT_KEY).catch(() => undefined);
  if (stored?.hash === hash) {
    if ((await getUserFiltersStatus())?.hash !== hash) await chrome.storage.local.set({ [KEYS.userFiltersStatus]: stored.status });
    return stored;
  }
  let unit: UserUnit;
  if (!text.trim()) {
    unit = { hash, dnr: [], map: [], cs: {}, scriptlets: [], status: statusOf(hash, textHash, { dnr: [], lines: [] }) };
  } else {
    const resources = await loadResources();
    let result = await compileLists([{ id: 'user', text }], userCompileOptions(resources, {}));
    const refused = await refusedRegexes(result.dnr);
    if (Object.keys(refused).length) result = await compileLists([{ id: 'user', text }], userCompileOptions(resources, refused));
    // With "Allow User Scripts" on, scriptlet lines run (D8): in use, unless the scriptlet is unknown.
    if (userScripts && result.lines) {
      const reg = await loadRegistry();
      const unknown = new Map<number, string>();
      for (const f of result.content.scriptlets) {
        if (f.exception || !f.args.length) continue;
        if (!reg.resolve(f.args[0]!)) unknown.set(Number(f.src.split(':').pop()), `scriptlet-unknown:${f.args[0]}`);
      }
      for (const l of result.lines) {
        if (l.state !== 'pending' || l.reason !== 'needs-user-scripts') continue;
        const why = unknown.get(l.n);
        if (why) Object.assign(l, { state: 'dropped', reason: why });
        else {
          l.state = 'ok';
          delete l.reason;
        }
      }
    }
    unit = {
      hash,
      dnr: result.dnr,
      map: result.map,
      cs: runtimeCosmetic(result.content.hide, result.content.cosmeticOff),
      scriptlets: result.content.scriptlets,
      status: statusOf(hash, textHash, result),
    };
  }
  await idbPut('listUnits', UNIT_KEY, unit);
  await chrome.storage.local.set({ [KEYS.userFiltersStatus]: unit.status });
  return unit;
}

// Rebuildable cache: the packaged scriptlet registry.
let registry: Promise<ReturnType<typeof registryFromData>> | undefined;
function loadRegistry() {
  registry ??= fetch(chrome.runtime.getURL('scriptlets/registry.json'))
    .then((r) => r.json() as Promise<RegistryData>)
    .then(registryFromData);
  registry.catch(() => (registry = undefined));
  return registry;
}

/** Records a failed compile, so the editor and popup can say so. */
export async function recordUserFiltersError(error: string): Promise<void> {
  const prev = await getUserFiltersStatus();
  const { text } = await getUserFilters();
  const base = prev ?? statusOf('', await sha256Hex(text), { dnr: [], lines: [] });
  await chrome.storage.local.set({ [KEYS.userFiltersStatus]: { ...base, ok: false, error, at: Date.now() } });
}
