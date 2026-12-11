// Procedural cosmetic filtering (uBlock Origin operators), DESIGN.md section 8.
//
// A procedural selector is a CSS prefix followed by operators, e.g.
//   div.post:has-text(Sponsored):upward(2)
// It is compiled once into a list of steps and re-run when the DOM changes.
// Supported: :has-text / :-abp-contains / :contains, :has / :-abp-has / :if,
// :not / :if-not (with procedural arguments), :upward, :nth-ancestor,
// :matches-css(-before|-after), :min-text-length, :matches-attr,
// :matches-path, :matches-media, :xpath, :spath, :watch-attr.
// Anything else (e.g. :others, :matches-prop, :shadow) makes the filter skip.

export type Action =
  | { type: 'remove' }
  | { type: 'style'; declarations: string }
  | { type: 'removeAttr'; name: string }
  | { type: 'removeClass'; name: string };

export interface Task {
  selector: string;
  /** Hide when absent. */
  action?: Action;
}

type Step = (nodes: Element[]) => Element[];

interface Compiled {
  prefix: string;
  steps: Step[];
}

const OPERATORS = new Set([
  'has-text',
  '-abp-contains',
  'contains',
  'has',
  '-abp-has',
  'if',
  'not',
  'if-not',
  'upward',
  'nth-ancestor',
  'matches-css',
  'matches-css-before',
  'matches-css-after',
  'min-text-length',
  'matches-attr',
  'matches-path',
  'matches-media',
  'xpath',
  'spath',
  'watch-attr',
  'others',
  'matches-prop',
  'shadow',
]);
const ALWAYS_PROCEDURAL = new Set([...OPERATORS].filter((o) => !['has', 'not', 'if', 'if-not'].includes(o)));

/** Finds the index of the parenthesis closing the one at `open`. */
function closingParen(s: string, open: number): number {
  let depth = 0;
  let quote = '';
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

/** True if `s` uses a procedural operator anywhere. */
export function isProcedural(s: string): boolean {
  for (const m of s.matchAll(/:([-a-z]+)\(/g)) if (ALWAYS_PROCEDURAL.has(m[1]!)) return true;
  return false;
}

function textMatcher(arg: string): (s: string) => boolean {
  const m = /^\/(.+)\/([imsu]*)$/s.exec(arg);
  if (m) {
    const re = new RegExp(m[1]!, m[2]);
    return (s) => re.test(s);
  }
  return (s) => s.includes(arg);
}

const uniq = (els: Element[]) => [...new Set(els)];

/** Compiles a procedural selector; null if it uses something unsupported. */
export function compile(selector: string, watched: Set<string>): Compiled | null {
  const s = selector.trim();
  let prefixEnd = -1;
  // Find the first operator that makes the selector procedural.
  for (const m of s.matchAll(/:([-a-z]+)\(/g)) {
    const op = m[1]!;
    if (!OPERATORS.has(op)) continue;
    const open = m.index! + m[0].length - 1;
    const close = closingParen(s, open);
    if (close < 0) return null;
    const arg = s.slice(open + 1, close);
    if (ALWAYS_PROCEDURAL.has(op) || isProcedural(arg)) {
      prefixEnd = m.index!;
      break;
    }
  }
  if (prefixEnd < 0) return { prefix: s, steps: [] };
  const prefix = s.slice(0, prefixEnd).trim();
  const steps: Step[] = [];
  let i = prefixEnd;
  while (i < s.length) {
    const rest = s.slice(i);
    const m = /^:([-a-z]+)\(/.exec(rest);
    if (!m) {
      // CSS after an operator, e.g. ":upward(2) > .x": a relative selector.
      let j = 0;
      while (j < rest.length && !(rest[j] === ':' && /^:([-a-z]+)\(/.test(rest.slice(j)) && OPERATORS.has(/^:([-a-z]+)\(/.exec(rest.slice(j))![1]!))) j++;
      const rel = rest.slice(0, j).trim();
      if (rel) steps.push(spath(rel));
      i += j;
      continue;
    }
    const op = m[1]!;
    const open = i + m[0].length - 1;
    const close = closingParen(s, open);
    if (close < 0) return null;
    const step = makeStep(op, s.slice(open + 1, close).trim(), watched);
    if (!step) return null;
    steps.push(step);
    i = close + 1;
  }
  return { prefix, steps };
}

function spath(rel: string): Step {
  return (nodes) =>
    uniq(
      nodes.flatMap((n) => {
        try {
          return [...n.querySelectorAll(`:scope ${rel}`)];
        } catch {
          return [];
        }
      }),
    );
}

function run(c: Compiled, root: ParentNode, includeRoot = false): Element[] {
  let nodes: Element[];
  if (c.prefix) {
    try {
      nodes = [...root.querySelectorAll(root === document ? c.prefix : `:scope ${c.prefix}`)];
      if (includeRoot && root instanceof Element && root.matches(c.prefix)) nodes.unshift(root);
    } catch {
      return [];
    }
  } else {
    nodes = root instanceof Element ? [root] : [document.documentElement];
  }
  for (const step of c.steps) {
    if (nodes.length === 0) break;
    nodes = step(nodes);
  }
  return nodes;
}

function makeStep(op: string, arg: string, watched: Set<string>): Step | null {
  switch (op) {
    case 'has-text':
    case '-abp-contains':
    case 'contains': {
      const test = textMatcher(arg);
      return (nodes) => nodes.filter((n) => test(n.textContent ?? ''));
    }
    case 'has':
    case '-abp-has':
    case 'if': {
      const inner = compile(arg.startsWith('>') || arg.startsWith('+') || arg.startsWith('~') ? arg : arg, watched);
      if (!inner) return null;
      if (/^[+~]/.test(arg)) {
        // Sibling combinators: test the following siblings.
        const sel = arg.slice(1).trim();
        const innerSib = compile(sel, watched);
        if (!innerSib) return null;
        const adjacent = arg.startsWith('+');
        return (nodes) =>
          nodes.filter((n) => {
            for (let sib = n.nextElementSibling; sib; sib = adjacent ? null : sib.nextElementSibling) {
              if (run(innerSib, sib, true).includes(sib)) return true;
            }
            return false;
          });
      }
      return (nodes) => nodes.filter((n) => run(inner, n).length > 0);
    }
    case 'not':
    case 'if-not': {
      const inner = compile(arg, watched);
      if (!inner) return null;
      return (nodes) => nodes.filter((n) => !run(inner, n, true).includes(n));
    }
    case 'upward':
    case 'nth-ancestor': {
      if (/^\d+$/.test(arg)) {
        const k = Number(arg);
        if (k < 1 || k > 256) return null;
        return (nodes) =>
          uniq(
            nodes.flatMap((n) => {
              let e: Element | null = n;
              for (let j = 0; j < k && e; j++) e = e.parentElement;
              return e ? [e] : [];
            }),
          );
      }
      if (op === 'nth-ancestor') return null;
      return (nodes) => uniq(nodes.flatMap((n) => {
        try {
          const e = n.parentElement?.closest(arg);
          return e ? [e] : [];
        } catch {
          return [];
        }
      }));
    }
    case 'matches-css':
    case 'matches-css-before':
    case 'matches-css-after': {
      const colon = arg.indexOf(':');
      if (colon < 0) return null;
      const prop = arg.slice(0, colon).trim();
      const test = textMatcher(arg.slice(colon + 1).trim());
      const exact = !/^\/.+\/[imsu]*$/s.test(arg.slice(colon + 1).trim());
      const value = arg.slice(colon + 1).trim();
      const pseudo = op === 'matches-css-before' ? '::before' : op === 'matches-css-after' ? '::after' : null;
      return (nodes) =>
        nodes.filter((n) => {
          const v = getComputedStyle(n, pseudo).getPropertyValue(prop);
          return exact ? v === value : test(v);
        });
    }
    case 'min-text-length': {
      const k = Number(arg);
      if (!Number.isFinite(k)) return null;
      return (nodes) => nodes.filter((n) => (n.textContent ?? '').length >= k);
    }
    case 'matches-attr': {
      const m = /^(\/.+?\/[imsu]*|[^=]+?)\s*(?:=\s*(.+))?$/s.exec(arg);
      if (!m) return null;
      const nameTest = textMatcher(m[1]!.replace(/^"(.*)"$/, '$1'));
      const valueRaw = m[2]?.replace(/^"(.*)"$/s, '$1');
      const valueTest = valueRaw === undefined ? null : textMatcher(valueRaw);
      const nameExact = !m[1]!.startsWith('/');
      const name = m[1]!.replace(/^"(.*)"$/, '$1');
      return (nodes) =>
        nodes.filter((n) =>
          [...n.attributes].some((a) => (nameExact ? a.name === name : nameTest(a.name)) && (valueTest === null || (valueRaw!.startsWith('/') ? valueTest(a.value) : a.value === valueRaw))),
        );
    }
    case 'matches-path': {
      const test = textMatcher(arg);
      return (nodes) => (test(location.pathname + location.search) ? nodes : []);
    }
    case 'matches-media': {
      return (nodes) => (matchMedia(arg).matches ? nodes : []);
    }
    case 'xpath': {
      return (nodes) =>
        uniq(
          nodes.flatMap((n) => {
            const out: Element[] = [];
            try {
              const r = document.evaluate(arg, n, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
              for (let j = 0; j < r.snapshotLength; j++) {
                const node = r.snapshotItem(j);
                if (node instanceof Element) out.push(node);
              }
            } catch {
              /* invalid expression */
            }
            return out;
          }),
        );
    }
    case 'spath':
      return spath(arg);
    case 'watch-attr':
      for (const a of arg.split(',')) if (a.trim()) watched.add(a.trim());
      return (nodes) => nodes;
    default:
      return null;
  }
}

/** Runs procedural tasks against the page and keeps them applied as it changes. */
export class ProceduralEngine {
  private readonly tasks: { compiled: Compiled; action?: Action; styleAttr?: string }[] = [];
  /** By selector, for reveal (DESIGN.md 19.9): which elements a procedural filter matches now. */
  private readonly bySelector = new Map<string, Compiled>();
  private readonly watched = new Set<string>();
  private readonly hideAttr: string;
  private styleCount = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private observer: MutationObserver | undefined;

  constructor(
    private readonly addCss: (css: string) => void,
    token: string,
  ) {
    this.hideAttr = `data-hz-${token}`;
    this.addCss(`[${this.hideAttr}]{display:none!important}`);
  }

  add(tasks: Task[]): void {
    for (const t of tasks) {
      const compiled = compile(t.selector, this.watched);
      if (!compiled) continue;
      this.bySelector.set(t.selector, compiled);
      const entry: { compiled: Compiled; action?: Action; styleAttr?: string } = { compiled };
      if (t.action) entry.action = t.action;
      if (t.action?.type === 'style') {
        entry.styleAttr = `${this.hideAttr}-s${this.styleCount++}`;
        this.addCss(`[${entry.styleAttr}]{${t.action.declarations}}`);
      }
      this.tasks.push(entry);
    }
  }

  start(): void {
    if (this.tasks.length === 0) return;
    const go = () => {
      this.apply();
      this.observer = new MutationObserver(() => this.schedule());
      this.observer.observe(document, {
        childList: true,
        subtree: true,
        ...(this.watched.size ? { attributes: true, attributeFilter: [...this.watched] } : {}),
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true });
    else go();
  }

  /** The elements a procedural filter matches now. */
  matches(selector: string): Element[] {
    const c = this.bySelector.get(selector);
    return c ? [...run(c, document)] : [];
  }

  private schedule(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.apply();
    }, 100);
  }

  private apply(): void {
    for (const t of this.tasks) {
      for (const el of run(t.compiled, document)) {
        const a = t.action;
        if (!a) el.setAttribute(this.hideAttr, '');
        else if (a.type === 'remove') el.remove();
        else if (a.type === 'style') el.setAttribute(t.styleAttr!, '');
        else if (a.type === 'removeAttr') for (const n of a.name.split('|')) el.removeAttribute(n.trim());
        else if (a.type === 'removeClass') for (const n of a.name.split('|')) el.classList.remove(n.trim());
      }
    }
  }
}
