// Build-time scriptlet packaging (DESIGN.md section 8): loads uBO's vendored
// scriptlet registry. The generator itself is extension/src/shared/scriptletGen.ts,
// which the worker also uses for updated lists (section 21.4).
//
// Output per world (MAIN, ISOLATED):
//   scriptlets/<world>/begin.js   every scriptlet function any ruleset uses
//   scriptlets/<world>/<id>.js    one ruleset: hostname -> scriptlet calls
//   scriptlets/<world>/end.js     removes the secret key
// The reconciler registers one content script per world at document_start
// with js = [begin, enabled rulesets…, end].

import { resolveIn } from './src/shared/scriptletGen.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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
  const resolve = (token) => resolveIn(byName, aliases, token);
  return { byName, resolve, aliases };
}

export { generateScriptlets } from './src/shared/scriptletGen.ts';
