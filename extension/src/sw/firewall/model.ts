// The per-site firewall's rule model (DESIGN.md section 7): uBlock Origin's
// dynamic filtering syntax, `<scope> <destination> <type> <action>`, one rule
// per line. Pure functions.

export type Action = 'block' | 'allow' | 'noop';
export type Party = 'any' | '1p' | '3p';
export type Kind = 'any' | 'script' | 'frame' | 'image' | 'media' | 'font' | 'css' | 'xhr' | 'inline-script';

export interface FwRule {
  scope: string;
  dest: string;
  type: string;
  action: Action;
  /** A temporary rule may expire (section 7, "allow this site for 15 minutes"). */
  expiresAt?: number;
}

const KINDS: readonly Kind[] = ['script', 'frame', 'image', 'media', 'font', 'css', 'xhr', 'inline-script'];
const HOST = /^(?:\*|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])$/;

/** `3p-script` -> { party: 3p, kind: script }; undefined for a type this firewall does not know. */
export function parseType(type: string): { party: Party; kind: Kind } | undefined {
  if (type === '*') return { party: 'any', kind: 'any' };
  if (type === '1p' || type === '3p') return { party: type, kind: 'any' };
  if (type === 'inline-script') return { party: 'any', kind: 'inline-script' };
  const m = /^(?:(1p|3p)-)?([a-z-]+)$/.exec(type);
  if (!m) return undefined;
  const kind = m[2] as Kind;
  if (!KINDS.includes(kind) || kind === 'inline-script') return undefined;
  return { party: (m[1] as Party | undefined) ?? 'any', kind };
}

export function typeOf(party: Party, kind: Kind): string {
  if (kind === 'any') return party === 'any' ? '*' : party;
  return party === 'any' ? kind : `${party}-${kind}`;
}

/** Parses one rule line; returns why not, for lines that are not rules this firewall can hold. */
export function parseLine(line: string): FwRule | { error: string } {
  const t = line.trim();
  const parts = t.split(/\s+/);
  if (parts.length !== 4) return { error: 'not-a-rule' };
  const [scope, dest, type, action] = parts as [string, string, string, string];
  // uBO's pseudo-site for requests without a page: Chrome gives the firewall no such scope.
  if (scope === 'behind-the-scene') return { error: 'behind-the-scene' };
  if (!HOST.test(scope.toLowerCase())) return { error: 'bad-scope' };
  if (!HOST.test(dest.toLowerCase())) return { error: 'bad-destination' };
  if (!parseType(type)) return { error: `type-unsupported:${type}` };
  if (dest !== '*' && type !== '*') return { error: 'destination-needs-type-*' };
  if (action !== 'block' && action !== 'allow' && action !== 'noop') return { error: 'bad-action' };
  return { scope: scope.toLowerCase(), dest: dest.toLowerCase(), type, action };
}

export function formatRule(r: FwRule): string {
  return `${r.scope} ${r.dest} ${r.type} ${r.action}`;
}

/** Parses a rules text (uBO "My rules" too): the rules, and the lines it could not take, with why. */
export function parseRules(text: string): { rules: FwRule[]; skipped: { line: string; reason: string }[] } {
  const rules: FwRule[] = [];
  const skipped: { line: string; reason: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    // uBO's per-site switches (`no-popups: example.com true`) are not firewall rules.
    if (/^[a-z-]+:\s/.test(line)) {
      skipped.push({ line, reason: 'switch' });
      continue;
    }
    const r = parseLine(line);
    if ('error' in r) skipped.push({ line, reason: r.error });
    else rules.push(r);
  }
  return { rules, skipped };
}

export const cellKey = (r: Pick<FwRule, 'scope' | 'dest' | 'type'>): string => `${r.scope} ${r.dest} ${r.type}`;

/** Permanent rules overridden cell by cell by temporary ones; expired rules left out. */
export function effective(permanent: readonly FwRule[], temporary: readonly FwRule[], now = Date.now()): FwRule[] {
  const out = new Map<string, FwRule>();
  for (const r of [...permanent, ...temporary]) {
    if (r.expiresAt !== undefined && r.expiresAt <= now) continue;
    out.set(cellKey(r), r);
  }
  return [...out.values()];
}

/** Sets one cell in a rule set (undefined action: removes it). */
export function setCell(rules: readonly FwRule[], cell: Pick<FwRule, 'scope' | 'dest' | 'type'>, action: Action | undefined, expiresAt?: number): FwRule[] {
  const key = cellKey(cell);
  const rest = rules.filter((r) => cellKey(r) !== key);
  return action ? [...rest, { ...cell, action, ...(expiresAt ? { expiresAt } : {}) }] : rest;
}
