// Filter list text before the compiler sees it (DESIGN.md section 21.2):
// joining a list's parts, following `!#include`, reading `! Expires:`.
//
// Shared by scripts/fetch-lists.mjs (Node imports this file directly) and the
// extension's list updater, so a list is assembled the same way at build time
// and in the browser. No imports and no I/O: downloads go through the `load`
// function the caller passes in. Only erasable TypeScript syntax (Node strips
// the types).

/** Largest list file accepted, in bytes. */
export const MAX_LIST_BYTES = 32 * 1024 * 1024;

export interface Part {
  url: string;
  text: string;
}

export interface Skipped {
  /** The directive line as written. */
  line: string;
  /** The list file it appeared in. */
  in: string;
  reason: string;
}

export interface Resolved {
  text: string;
  /** URLs of the included files, in order. */
  included: string[];
  /** `!#include` lines that were not followed. */
  skipped: Skipped[];
}

const INCLUDE = /^!#include\s+(\S+)\s*$/;

/**
 * The URL an `!#include` names, or why it is not followed. As in uBO, the
 * included file must come from the same origin as the list that names it, and
 * lie in that list's directory or below it.
 */
export function includeTarget(name: string, parentUrl: string): { url: string } | { reason: string } {
  let parent: URL;
  let target: URL;
  try {
    parent = new URL(parentUrl);
    target = new URL(name, parent);
  } catch {
    return { reason: 'include-bad-url' };
  }
  if (target.origin !== parent.origin) return { reason: 'include-other-origin' };
  const dir = parent.pathname.slice(0, parent.pathname.lastIndexOf('/') + 1);
  if (!target.pathname.startsWith(dir)) return { reason: 'include-outside-directory' };
  target.hash = '';
  return { url: target.href };
}

const lines = (text: string): string[] => text.replace(/\r\n?/g, '\n').split('\n');

/**
 * Replaces every `!#include` line of `text` (the file at `url`) by the text it
 * names, between `! hormuz-include: <url>` and `! hormuz-include-end`. One level
 * only: an `!#include` inside an included file stays as it is (the compiler
 * reports it) and is listed in `skipped`. A failed download fails the whole
 * list: `load` throwing is passed on.
 */
export async function resolveIncludes(text: string, url: string, load: (url: string) => Promise<string>): Promise<Resolved> {
  const out: string[] = [];
  const included: string[] = [];
  const skipped: Skipped[] = [];
  for (const line of lines(text)) {
    const m = INCLUDE.exec(line.trim());
    if (!m) {
      out.push(line);
      continue;
    }
    const t = includeTarget(m[1]!, url);
    if ('reason' in t) {
      skipped.push({ line: line.trim(), in: url, reason: t.reason });
      out.push(line);
      continue;
    }
    const body = lines(await load(t.url));
    for (const inner of body) {
      if (INCLUDE.test(inner.trim())) skipped.push({ line: inner.trim(), in: t.url, reason: 'include-nested' });
    }
    while (body.length && body[body.length - 1]!.trim() === '') body.pop();
    included.push(t.url);
    out.push(`! hormuz-include: ${t.url}`, ...body, '! hormuz-include-end');
  }
  return { text: out.join('\n'), included, skipped };
}

/** Joins a list's parts in order, each after a `! hormuz-source: <url>` line. */
export function joinParts(parts: readonly Part[]): string {
  return parts.map((p) => `! hormuz-source: ${p.url}\n${p.text.replace(/\r\n?/g, '\n').trimEnd()}\n`).join('');
}

/**
 * The `! Expires:` value in the list's header (the first 100 lines), in
 * milliseconds: "5 days", "8 hours", "6 days (update frequency)". A number
 * without a unit means days, as in uBO.
 */
export function expiresMs(text: string): number | undefined {
  const head = lines(text.slice(0, 16_384)).slice(0, 100);
  for (const line of head) {
    const m = /^!\s*Expires\s*:\s*(\d+)\s*(d|day|days|h|hour|hours)?\b/i.exec(line);
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    const hours = (m[2] ?? 'd').toLowerCase().startsWith('h');
    return n * (hours ? 3_600_000 : 86_400_000);
  }
  return undefined;
}
