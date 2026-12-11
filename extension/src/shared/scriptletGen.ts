// Scriptlet packaging (DESIGN.md sections 8 and 21.4), shared by the build
// (extension/scriptlets.mjs, which Node imports directly) and the worker,
// which builds user scripts from updated lists the same way. Modelled on
// uBlock Origin Lite's: the scriptlet functions are uBO's own, vendored in
// extension/vendor/ubo (GPL-3.0); this file only packages them.
//
// Output per world (MAIN, ISOLATED):
//   begin   every scriptlet function any ruleset uses, plus the hostname keys
//           of the current document, stored under a secret key on `self`
//   <id>    one ruleset: hostname -> scriptlet calls
//   end     removes the secret key
// Only erasable TypeScript syntax (Node strips the types).

export const WORLDS = ['MAIN', 'ISOLATED'] as const;
export type World = (typeof WORLDS)[number];

export interface RegistryEntry {
  name: string;
  /** Source code of the function (the build has `fn` for uBO's own scriptlets). */
  code?: string;
  fn?: { toString(): string };
  dependencies?: string[];
  world?: string;
  requiresTrust?: boolean;
}

export interface Registry {
  byName: Map<string, RegistryEntry>;
  resolve(token: string): RegistryEntry | undefined;
}

/** The registry as packaged data (scriptlets/registry.json): code strings only. */
export interface RegistryData {
  entries: { name: string; code: string; dependencies?: string[]; world?: string; requiresTrust?: boolean }[];
  aliases: [string, string][];
}

export function registryToData(registry: Registry, aliases: Map<string, string>): RegistryData {
  return {
    entries: [...registry.byName.values()].map((e) => ({
      name: e.name,
      code: e.code ?? e.fn!.toString(),
      ...(e.dependencies?.length ? { dependencies: e.dependencies } : {}),
      ...(e.world ? { world: e.world } : {}),
      ...(e.requiresTrust ? { requiresTrust: true } : {}),
    })),
    aliases: [...aliases],
  };
}

export function registryFromData(data: RegistryData): Registry {
  const byName = new Map(data.entries.map((e) => [e.name, e as RegistryEntry]));
  const aliases = new Map(data.aliases);
  return { byName, resolve: (token) => resolveIn(byName, aliases, token) };
}

export function resolveIn(byName: Map<string, RegistryEntry>, aliases: Map<string, string>, token: string): RegistryEntry | undefined {
  const t = token.endsWith('.js') ? token : `${token}.js`;
  const name = byName.has(t) ? t : aliases.get(t);
  return name ? byName.get(name) : undefined;
}

/** The scriptlet filters of a compile unit (`content.scriptlets`). */
export interface ScriptletFilterData {
  hosts: { include?: string[]; exclude?: string[] };
  exception: boolean;
  args: string[];
  src?: string;
}

export interface ContentData {
  trusted: boolean;
  scriptlets: ScriptletFilterData[];
}

export interface ScriptFileInfo {
  file: string;
  all: boolean;
  hosts: string[];
}

export interface Generated {
  files: Map<string, string>;
  index: { secret: string; worlds: Partial<Record<World, { begin: string; end: string }>>; rulesets: Record<string, Partial<Record<World, ScriptFileInfo>>> };
  dropped: { ruleset: string; src: string | undefined; reason: string }[];
}

/** A scriptlet entry and all its dependencies, as code strings keyed by registry name. */
function collectCode(registry: Registry, entry: RegistryEntry, into: Map<string, string>): void {
  const stack = [entry];
  while (stack.length) {
    const e = stack.pop()!;
    if (into.has(e.name)) continue;
    into.set(e.name, e.code ?? e.fn!.toString());
    for (const dep of e.dependencies ?? []) {
      const d = registry.byName.get(dep);
      if (d) stack.push(d);
    }
  }
}

export function generateScriptlets(registry: Registry, rulesets: { id: string; content: ContentData }[], secret = `hz${crypto.randomUUID().replaceAll('-', '')}`): Generated {
  const files = new Map<string, string>();
  const dropped: Generated['dropped'] = [];
  const framework = Object.fromEntries(WORLDS.map((w) => [w, { fnIndex: new Map<string, number>(), code: new Map<string, string>() }])) as Record<
    World,
    { fnIndex: Map<string, number>; code: Map<string, string> }
  >;
  const perRuleset: Generated['index']['rulesets'] = {};

  for (const { id, content } of rulesets) {
    const worlds = Object.fromEntries(WORLDS.map((w) => [w, { args: new Map<string, number>(), lists: new Map<string, number>(), hosts: new Map<string, Set<number>>(), all: false }])) as Record<
      World,
      { args: Map<string, number>; lists: Map<string, number>; hosts: Map<string, Set<number>>; all: boolean }
    >;
    const ref = (w: World, key: string, value: number) => {
      const set = worlds[w].hosts.get(key) ?? new Set<number>();
      set.add(value);
      worlds[w].hosts.set(key, set);
    };
    // Generic exceptions with arguments remove that call everywhere.
    const genericExceptions = new Set(content.scriptlets.filter((s) => s.exception && !s.hosts.include?.length && s.args.length).map((s) => JSON.stringify(s.args)));
    const disableAll = content.scriptlets.filter((s) => s.exception && s.args.length === 0);
    // Host-specific exceptions for exactly one call: args -> hosts.
    const exceptionHosts = new Map<string, string[]>();
    for (const e of content.scriptlets) {
      if (!e.exception || e.args.length === 0 || !e.hosts.include?.length) continue;
      const k = JSON.stringify(e.args);
      exceptionHosts.set(k, [...(exceptionHosts.get(k) ?? []), ...e.hosts.include]);
    }

    for (const s of content.scriptlets) {
      if (s.exception) continue;
      const entry = registry.resolve(s.args[0] ?? '');
      if (!entry || entry.name.endsWith('.fn')) {
        dropped.push({ ruleset: id, src: s.src, reason: `scriptlet-unknown:${s.args[0]}` });
        continue;
      }
      if (entry.requiresTrust && !content.trusted) {
        dropped.push({ ruleset: id, src: s.src, reason: `scriptlet-untrusted:${s.args[0]}` });
        continue;
      }
      if (genericExceptions.has(JSON.stringify(s.args))) continue;
      const w: World = entry.world === 'ISOLATED' ? 'ISOLATED' : 'MAIN';
      const fw = framework[w];
      if (!fw.fnIndex.has(entry.name)) {
        fw.fnIndex.set(entry.name, fw.fnIndex.size);
        collectCode(registry, entry, fw.code);
      }
      const W = worlds[w];
      const argIdx = s.args.slice(1).map((a) => {
        if (!W.args.has(a)) W.args.set(a, W.args.size);
        return W.args.get(a)!;
      });
      const listKey = JSON.stringify([entry.name, ...argIdx]);
      if (!W.lists.has(listKey)) W.lists.set(listKey, W.lists.size + 1); // 0 means "disable all"
      const li = W.lists.get(listKey)!;
      const include = s.hosts.include?.length ? s.hosts.include : ['*'];
      for (const h of include) {
        ref(w, h, li);
        if (h === '*' || h.endsWith('.*')) W.all = true;
      }
      for (const h of s.hosts.exclude ?? []) ref(w, h, -li);
      for (const h of exceptionHosts.get(JSON.stringify(s.args)) ?? []) ref(w, h, -li);
    }
    for (const w of WORLDS) {
      for (const e of disableAll) for (const h of e.hosts.include ?? []) if (worlds[w].lists.size) ref(w, h, 0);
    }

    perRuleset[id] = {};
    for (const w of WORLDS) {
      const W = worlds[w];
      if (W.lists.size === 0) continue;
      const fw = framework[w];
      const lists = [...W.lists.keys()].map((k) => {
        const [name, ...args] = JSON.parse(k) as [string, ...number[]];
        return [fw.fnIndex.get(name)!, ...args];
      });
      const hosts = Object.fromEntries([...W.hosts].sort(([a], [b]) => a.localeCompare(b)).map(([h, set]) => [h, [...set]]));
      const file = `scriptlets/${w.toLowerCase()}/${id}.js`;
      files.set(file, rulesetCode(id, secret, { args: [...W.args.keys()], lists, hosts }));
      const matchHosts = Object.keys(hosts).filter((h) => [...W.hosts.get(h)!].some((v) => v > 0));
      perRuleset[id]![w] = { file, all: W.all, hosts: matchHosts.filter((h) => h !== '*' && !h.endsWith('.*')) };
    }
  }

  const worldsIndex: Generated['index']['worlds'] = {};
  for (const w of WORLDS) {
    const fw = framework[w];
    if (fw.fnIndex.size === 0) continue;
    const begin = `scriptlets/${w.toLowerCase()}/begin.js`;
    const end = `scriptlets/${w.toLowerCase()}/end.js`;
    files.set(begin, beginCode(secret, fw));
    files.set(end, endCode(secret));
    worldsIndex[w] = { begin, end };
  }
  return { files, index: { secret, worlds: worldsIndex, rulesets: perRuleset }, dropped };
}

/**
 * One ruleset's scriptlets as a single script per world (begin, ruleset, end
 * in one), for registration as a user script (section 21.4).
 */
export function userScriptCode(registry: Registry, id: string, content: ContentData): Partial<Record<World, { code: string; all: boolean; hosts: string[] }>> {
  const g = generateScriptlets(registry, [{ id, content }]);
  const out: Partial<Record<World, { code: string; all: boolean; hosts: string[] }>> = {};
  for (const w of WORLDS) {
    const info = g.index.rulesets[id]?.[w];
    const frame = g.index.worlds[w];
    if (!info || !frame) continue;
    out[w] = { code: [g.files.get(frame.begin), g.files.get(info.file), g.files.get(frame.end)].join('\n'), all: info.all, hosts: info.hosts };
  }
  return out;
}

const HEADER = `// Generated by HormuzBlocker (src/shared/scriptletGen.ts). Scriptlet functions: uBlock Origin
// (https://github.com/gorhill/uBlock), GPL-3.0-or-later, vendored unchanged.
`;

function beginCode(secret: string, fw: { fnIndex: Map<string, number>; code: Map<string, string> }): string {
  const functions = [...fw.code.values()].join('\n\n');
  const refs = [...fw.fnIndex.keys()].map((name) => {
    // The registry entry's function name (fn.name) is what the code declares.
    const decl = fw.code.get(name)!.match(/^(?:async\s+)?(?:function\s*\*?\s*|class\s+)([\w$]+)/);
    return decl ? decl[1] : 'undefined';
  });
  return `${HEADER}(function hzScriptletsBegin(secret) {
const scriptletGlobals = self[secret] = {};

${functions}

scriptletGlobals.functionRefs = [${refs.join(', ')}];
scriptletGlobals.keys = (() => {
  let hn = document.location.hostname;
  if (!hn && document.location.ancestorOrigins?.length) {
    try { hn = new URL(document.location.ancestorOrigins[0]).hostname; } catch {}
  }
  if (!hn) return [];
  const hns = [hn];
  for (let p = hn.indexOf('.'); p !== -1; p = hn.indexOf('.', p + 1)) hns.push(hn.slice(p + 1));
  const keys = [...hns, '*'];
  for (const h of hns) {
    let s = h;
    for (let p = s.lastIndexOf('.'); p !== -1; p = s.lastIndexOf('.')) {
      s = s.slice(0, p);
      keys.push(s + '.*');
    }
  }
  return keys;
})();
})(${JSON.stringify(secret)});
`;
}

function rulesetCode(id: string, secret: string, data: unknown): string {
  return `${HEADER}// ruleset: ${id}
(function hzScriptletsRuleset(secret) {
const g = self[secret];
if (g === undefined || g.keys.length === 0) return;
const data = ${JSON.stringify(data)};
const todo = new Set();
for (const key of g.keys) {
  const refs = data.hosts[key];
  if (refs !== undefined) for (const r of refs) todo.add(r);
}
if (todo.size === 0 || todo.has(0)) return;
for (const r of todo) {
  if (r < 0 || todo.has(-r)) continue;
  const [fn, ...args] = data.lists[r - 1];
  try { g.functionRefs[fn](...args.map((a) => data.args[a])); } catch {}
}
})(${JSON.stringify(secret)});
`;
}

function endCode(secret: string): string {
  return `${HEADER}(function hzScriptletsEnd(secret) {
delete self[secret];
})(${JSON.stringify(secret)});
`;
}
