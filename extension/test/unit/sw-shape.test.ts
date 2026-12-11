// DESIGN.md section 12, rule 1: the service worker entry registers every
// event listener synchronously at the top level, and holds no logic.
import { parse } from 'acorn';
import { transformSync } from 'esbuild';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ENTRY = path.resolve(import.meta.dirname, '..', '..', 'src', 'sw', 'index.ts');

type Node = { type: string; [k: string]: unknown };

function walk(node: unknown, visit: (n: Node, depth: number) => void, depth = 0): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit, depth);
    return;
  }
  const n = node as Node;
  if (typeof n.type === 'string') visit(n, depth);
  for (const [k, v] of Object.entries(n)) {
    if (k !== 'type' && v && typeof v === 'object') walk(v, visit, depth + 1);
  }
}

describe('service worker entry', () => {
  const js = transformSync(readFileSync(ENTRY, 'utf8'), { loader: 'ts', format: 'esm' }).code;
  const ast = parse(js, { ecmaVersion: 'latest', sourceType: 'module' }) as unknown as { body: Node[] };

  const expectAddListener = (stmt: Node) => {
    expect(stmt.type, 'only expression statements besides imports').toBe('ExpressionStatement');
    const call = stmt['expression'] as Node;
    expect(call.type).toBe('CallExpression');
    const callee = call['callee'] as Node;
    expect(callee.type).toBe('MemberExpression');
    expect((callee['property'] as Node)['name']).toBe('addListener');
  };

  it('contains only imports and top-level addListener calls', () => {
    for (const stmt of ast.body) {
      if (stmt.type === 'ImportDeclaration') continue;
      if (stmt.type === 'IfStatement') continue; // the permission gate, checked below
      expectAddListener(stmt);
    }
  });

  it('gates only on an optional permission, with addListener calls only (rule 3)', () => {
    const gates = ast.body.filter((s) => s.type === 'IfStatement');
    for (const gate of gates) {
      // `if (chrome.webRequest) { … }`: the API object exists only while the permission is granted.
      const test = gate['test'] as Node;
      expect(test.type).toBe('MemberExpression');
      expect(((test['object'] as Node)['name'] as string) + '.' + ((test['property'] as Node)['name'] as string)).toBe('chrome.webRequest');
      expect(gate['alternate']).toBeNull();
      const body = gate['consequent'] as Node;
      expect(body.type).toBe('BlockStatement');
      for (const stmt of body['body'] as Node[]) expectAddListener(stmt);
    }
    expect(gates.length).toBeLessThanOrEqual(1);
  });

  it('has no await, no function bodies and no nested addListener', () => {
    walk(ast.body, (n) => {
      expect(n.type).not.toBe('AwaitExpression');
      expect(n.type).not.toBe('FunctionExpression');
      expect(n.type).not.toBe('ArrowFunctionExpression');
      expect(n.type).not.toBe('FunctionDeclaration');
    });
  });
});
