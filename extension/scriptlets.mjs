// Build-time generator for scriptlet injection (DESIGN.md section 8), modelled
// on uBlock Origin Lite's: the scriptlet functions are uBO's own, vendored in
// extension/vendor/ubo (GPL-3.0); this file only packages them.
//
// Output per world (MAIN, ISOLATED):
//   scriptlets/<world>/begin.js   every scriptlet function any ruleset uses, plus
//                                 the hostname keys of the current document,
//                                 stored under a secret key on `self`
//   scriptlets/<world>/<id>.js    one ruleset: hostname -> scriptlet calls
//   scriptlets/<world>/end.js     removes the secret key
// The reconciler registers one content script per world at document_start
// with js = [begin, enabled rulesets…, end].

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WORLDS = ['MAIN', 'ISOLATED'];

/**
 * Loads uBO's scriptlet registry from the vendored library, plus the
 * redirect-resource scripts (war/*.js) that filters may also inject as
 * scriptlets, e.g. ##+js(noeval) or ##+js(popads-dummy), as uBO Lite does.
 */
export async function loadRegistry(vendorDir, warDir) {
  const mod = await import(pathToFileURL(path.join(vendorDir, 'js', 'resources', 'scriptlets.js')).href);
  const byName = new Map();
  const aliases = new Map();
  for (const s of mod.builtinScriptlets) {
    byName.set(s.name, s);
    for (const a of s.aliases ?? []) aliases.set(a, s.name);
  }
  if (warDir) {
    const war = JSON.parse(readFileSync(path.join(warDir, 'resources.json'), 'utf8'));
    for (const r of war.resources) {
      if (!r.name.endsWith('.js') || byName.has(r.name)) continue;
      const body = readFileSync(path.join(warDir, r.file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').trim();
      const fnName = `hzWar_${r.name.replace(/\W/g, '_')}`;
      const code = /^function\s+[\w$]+\s*\([^)]*\)\s*\{[\s\S]*\}$/.test(body)
        ? `function ${fnName}(...args) { // ${r.name}\n(${body})(...args);\n}`
        : `function ${fnName}() { // ${r.name}\n${body}\n}`;
      byName.set(r.name, { name: r.name, code, world: 'MAIN' });
      for (const a of r.aliases) aliases.set(a.endsWith('.js') ? a : `${a}.js`, r.name);
    }
  }
  const resolve = (token) => {
    const t = token.endsWith('.js') ? token : `${token}.js`;
    const name = byName.has(t) ? t : aliases.get(t);
    return name ? byName.get(name) : undefined;
  };
  return { byName, resolve };
}

/** A scriptlet entry and all its dependencies, as code strings keyed by registry name. */
function collectCode(registry, entry, into) {
  const stack = [entry];
  while (stack.length) {
    const e = stack.pop();
    if (into.has(e.name)) continue;
    into.set(e.name, e.code ?? e.fn.toString());
    for (const dep of e.dependencies ?? []) {
      const d = registry.byName.get(dep);
      if (d) stack.push(d);
    }
  }
}

/**
 * @param registry  from loadRegistry()
 * @param rulesets  [{ id, content }] where content is rulesets/content/<id>.json
 * @returns { files: Map<path, code>, index: { secret, worlds: { MAIN: { begin, end }, … }, rulesets: { id: { MAIN?: { file, hosts, all }, … } } }, dropped: [{ ruleset, src, reason }] }
 */
export function generateScriptlets(registry, rulesets) {
  const secret = `hz${randomUUID().replaceAll('-', '')}`;
  const files = new Map();
  const dropped = [];
  const framework = Object.fromEntries(WORLDS.map((w) => [w, { fnIndex: new Map(), code: new Map() }]));
  const perRuleset = {};

  for (const { id, content } of rulesets) {
    const worlds = Object.fromEntries(WORLDS.map((w) => [w, { args: new Map(), lists: new Map(), hosts: new Map(), all: false }]));
    const ref = (w, key, value) => {
      const set = worlds[w].hosts.get(key) ?? new Set();
      set.add(value);
      worlds[w].hosts.set(key, set);
    };
    // Generic exceptions with arguments remove that call everywhere.
    const genericExceptions = new Set(content.scriptlets.filter((s) => s.exception && !s.hosts.include?.length && s.args.length).map((s) => JSON.stringify(s.args)));
    const disableAll = content.scriptlets.filter((s) => s.exception && s.args.length === 0);
    // Host-specific exceptions for exactly one call: args -> hosts.
    const exceptionHosts = new Map();
    for (const e of content.scriptlets) {
      if (!e.exception || e.args.length === 0 || !e.hosts.include?.length) continue;
      const k = JSON.stringify(e.args);
      exceptionHosts.set(k, [...(exceptionHosts.get(k) ?? []), ...e.hosts.include]);
    }

    for (const s of content.scriptlets) {
      if (s.exception) continue;
      const entry = registry.resolve(s.args[0]);
      if (!entry || entry.name.endsWith('.fn')) {
        dropped.push({ ruleset: id, src: s.src, reason: `scriptlet-unknown:${s.args[0]}` });
        continue;
      }
      if (entry.requiresTrust && !content.trusted) {
        dropped.push({ ruleset: id, src: s.src, reason: `scriptlet-untrusted:${s.args[0]}` });
        continue;
      }
      if (genericExceptions.has(JSON.stringify(s.args))) continue;
      const w = entry.world === 'ISOLATED' ? 'ISOLATED' : 'MAIN';
      const fw = framework[w];
      if (!fw.fnIndex.has(entry.name)) {
        fw.fnIndex.set(entry.name, fw.fnIndex.size);
        collectCode(registry, entry, fw.code);
      }
      const W = worlds[w];
      const argIdx = s.args.slice(1).map((a) => {
        if (!W.args.has(a)) W.args.set(a, W.args.size);
        return W.args.get(a);
      });
      const listKey = JSON.stringify([entry.name, ...argIdx]);
      if (!W.lists.has(listKey)) W.lists.set(listKey, W.lists.size + 1); // 0 means "disable all"
      const li = W.lists.get(listKey);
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
        const [name, ...args] = JSON.parse(k);
        return [fw.fnIndex.get(name), ...args];
      });
      const hosts = Object.fromEntries([...W.hosts].sort(([a], [b]) => a.localeCompare(b)).map(([h, set]) => [h, [...set]]));
      const file = `scriptlets/${w.toLowerCase()}/${id}.js`;
      files.set(file, rulesetCode(id, secret, { args: [...W.args.keys()], lists, hosts }));
      const matchHosts = Object.keys(hosts).filter((h) => [...W.hosts.get(h)].some((v) => v > 0));
      perRuleset[id][w] = { file, all: W.all, hosts: matchHosts.filter((h) => h !== '*' && !h.endsWith('.*')) };
    }
  }

  const worldsIndex = {};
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

const HEADER = `// Generated by extension/scriptlets.mjs. Scriptlet functions: uBlock Origin
// (https://github.com/gorhill/uBlock), GPL-3.0-or-later, vendored unchanged.
`;

function beginCode(secret, fw) {
  const functions = [...fw.code.values()].join('\n\n');
  const refs = [...fw.fnIndex.keys()].map((name) => {
    // The registry entry's function name (fn.name) is what the code declares.
    const decl = fw.code.get(name).match(/^(?:async\s+)?(?:function\s*\*?\s*|class\s+)([\w$]+)/);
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

function rulesetCode(id, secret, data) {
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

function endCode(secret) {
  return `${HEADER}(function hzScriptletsEnd(secret) {
delete self[secret];
})(${JSON.stringify(secret)});
`;
}
