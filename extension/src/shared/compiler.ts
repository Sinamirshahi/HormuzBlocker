// The filter compiler in the browser (hormuz-wasm, decision D3). Loaded only
// for a compile job or by the My filters editor, never on the message path
// content scripts use (DESIGN.md section 12, rule 4).

import init, { compile, validateFilter } from '../../generated/wasm/hormuz_wasm.js';
import type { CosmeticOff, HideFilter } from './runtimeCosmetic.ts';
import type { LineInfo } from './storage.ts';

export interface Resource {
  name: string;
  aliases?: string[];
  file: string;
  types: string[];
}

export interface CompileOptions {
  idBase: number;
  priorityOffset?: number;
  maxRules?: number | null;
  maxRegex?: number | null;
  maxUnsafe?: number | null;
  merge?: boolean;
  trusted?: boolean;
  rejectedRegex?: Record<string, string>;
  resources?: Resource[];
  lines?: boolean;
}

export interface ScriptletFilter {
  hosts: { include?: string[]; exclude?: string[] };
  exception: boolean;
  args: string[];
  src: string;
}

export interface Dropped {
  list: string;
  line: number;
  text: string;
  reason: string;
  exception: boolean;
}

export interface CompileResult {
  dnr: chrome.declarativeNetRequest.Rule[];
  map: string[];
  content: {
    trusted: boolean;
    hide: (HideFilter & { src: string })[];
    scriptlets: ScriptletFilter[];
    cosmeticOff: (CosmeticOff & { src: string })[];
  };
  report: {
    lines: number;
    networkIn: number;
    cosmeticIn: number;
    scriptletIn: number;
    rulesOut: number;
    regexOut: number;
    unsafeOut: number;
    dropped: Dropped[];
  };
  lines?: LineInfo[];
}

export interface Validation {
  kind: 'network' | 'cosmetic' | 'scriptlet' | 'html' | 'comment';
  status: 'ok' | 'dropped' | 'over-budget' | 'pending' | 'off';
  reason?: string;
  scope: string[];
  preview?: {
    dnr: chrome.declarativeNetRequest.Rule[];
    hide: HideFilter[];
    scriptlets: ScriptletFilter[];
    cosmeticOff: CosmeticOff[];
  };
}

// Rebuildable caches, one per context.
let ready: Promise<void> | undefined;
let resources: Promise<Resource[]> | undefined;

/** Loads the WASM module once per context. */
export function loadCompiler(): Promise<void> {
  ready ??= init({ module_or_path: chrome.runtime.getURL('wasm/hormuz_wasm_bg.wasm') }).then(() => {
    if (__HZ_PROFILE__ === 'test') {
      const g = globalThis as { __hzCompilerLoads?: number };
      g.__hzCompilerLoads = (g.__hzCompilerLoads ?? 0) + 1;
    }
  });
  ready.catch(() => (ready = undefined));
  return ready;
}

/** The redirect resources the compiler needs for `redirect=` (packaged by the build). */
export function loadResources(): Promise<Resource[]> {
  resources ??= fetch(chrome.runtime.getURL('rulesets/resources.json'))
    .then((r) => (r.ok ? (r.json() as Promise<{ resources: Resource[] }>) : { resources: [] }))
    .then((f) => f.resources)
    .catch(() => []);
  return resources;
}

export async function compileLists(lists: { id: string; text: string }[], options: CompileOptions): Promise<CompileResult> {
  await loadCompiler();
  return JSON.parse(compile(lists.map((l) => l.id), lists.map((l) => l.text), JSON.stringify(options))) as CompileResult;
}

export async function validateLine(line: string, options: CompileOptions): Promise<Validation> {
  await loadCompiler();
  return JSON.parse(validateFilter(line, JSON.stringify(options))) as Validation;
}

// Rebuildable cache: build.json does not change while the extension runs.
let buildJson: Promise<string> | undefined;

/** build.json as text: the identity of this build (compiler and rulesets). */
export function buildText(): Promise<string> {
  buildJson ??= fetch(chrome.runtime.getURL('build.json'))
    .then((r) => r.text())
    .then((t) => t.trim())
    .catch(() => 'unknown');
  return buildJson;
}

/** Identity of the packaged compiler, so a new build recompiles stored units (build.json). */
export async function compilerVersion(): Promise<string> {
  try {
    const r = await fetch(chrome.runtime.getURL('build.json'));
    const b = (await r.json()) as { compiler?: string };
    return b.compiler ?? 'unknown';
  } catch {
    return 'unknown';
  }
}
