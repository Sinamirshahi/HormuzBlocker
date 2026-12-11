// The user's own filters (DESIGN.md section 19.2): edits of the filter text as
// pure functions, and the one writer every caller goes through (popup,
// dashboard, the worker on behalf of a page tool). Storage is the source of
// truth; the reconciler compiles and applies whatever text is stored.

import { USER_FILTER_LIMITS } from './budgets.ts';
import { getUserFilters, getUserFiltersUndo, KEYS, withConfigLock, type UserFiltersUndo } from './storage.ts';

/** A line the user switched off is kept as this comment followed by the filter. */
export const OFF_PREFIX = '!~ ';

const split = (text: string): string[] => (text === '' ? [] : text.replace(/\r\n?/g, '\n').split('\n'));
const join = (lines: string[]): string => {
  const body = lines.join('\n').replace(/\n+$/, '');
  return body.trim() ? `${body}\n` : '';
};

/** SHA-256 of a text, as hex. */
export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** `! 2026-12-11 https://example.com`: the comment above lines a page tool made. */
export function toolComment(date: Date, origin: string): string {
  return `! ${date.toISOString().slice(0, 10)} ${origin}`;
}

/**
 * Appends filter lines. With `comment`, the lines go under it; as in uBO the
 * comment is written only if it differs from the last comment in the text.
 */
export function appendLines(text: string, lines: string[], comment?: string): string {
  const cur = split(text);
  while (cur.length && cur[cur.length - 1]!.trim() === '') cur.pop();
  const add: string[] = [];
  if (comment) {
    const lastComment = [...cur].reverse().find((l) => l.startsWith('! ') && !l.startsWith(OFF_PREFIX));
    if (lastComment !== comment) add.push(comment);
  }
  add.push(...lines.map((l) => l.trim()).filter(Boolean));
  return join([...cur, ...add]);
}

/** Removes lines by 1-based number. */
export function removeLines(text: string, ns: readonly number[]): string {
  const drop = new Set(ns);
  return join(split(text).filter((_l, i) => !drop.has(i + 1)));
}

/** Switches lines off (kept as `!~ filter`) or on again, by 1-based number. */
export function setOff(text: string, ns: readonly number[], off: boolean): string {
  const which = new Set(ns);
  return join(
    split(text).map((l, i) => {
      if (!which.has(i + 1)) return l;
      const isOff = l.startsWith(OFF_PREFIX);
      if (off && !isOff && l.trim() && !l.trim().startsWith('!')) return OFF_PREFIX + l.trim();
      if (!off && isOff) return l.slice(OFF_PREFIX.length).trim();
      return l;
    }),
  );
}

/** Line `n` (1-based) of a text. */
export function lineAt(text: string, n: number): string | undefined {
  return split(text)[n - 1];
}

export class UserFiltersChanged extends Error {
  constructor() {
    super('The filters changed in the meantime. Try again.');
  }
}

export class UserFiltersTooLong extends Error {
  constructor() {
    super(`The filters would be longer than ${USER_FILTER_LIMITS.TEXT} characters.`);
  }
}

export interface EditOptions {
  /** Refuse unless the stored text still hashes to this (callers that name line numbers). */
  expectHash?: string;
  /** What the edit did, for the undo record. */
  what: string;
  /** The page-tool session that made the edit (section 19.4). */
  nonce?: string;
}

/**
 * Applies `edit` to the stored text under the configuration lock, keeps the
 * previous text as the undo copy, and writes. Returns the new text.
 */
export function editUserFilters(edit: (text: string) => string, opts: EditOptions): Promise<string> {
  return withConfigLock(async () => {
    const cur = (await getUserFilters()).text;
    if (opts.expectHash !== undefined && (await sha256Hex(cur)) !== opts.expectHash) throw new UserFiltersChanged();
    const next = edit(cur);
    if (next === cur) return cur;
    if (next.length > USER_FILTER_LIMITS.TEXT) throw new UserFiltersTooLong();
    const undo: UserFiltersUndo = {
      text: cur,
      resultHash: await sha256Hex(next),
      what: opts.what,
      ...(opts.nonce ? { nonce: opts.nonce } : {}),
      at: Date.now(),
    };
    await chrome.storage.local.set({
      [KEYS.userFilters]: { text: next, updatedAt: Date.now() },
      [KEYS.userFiltersUndo]: undo,
    });
    return next;
  });
}

/** The undo copy, if it still fits the stored text. */
export async function availableUndo(): Promise<UserFiltersUndo | undefined> {
  const undo = await getUserFiltersUndo();
  if (!undo) return undefined;
  return (await sha256Hex((await getUserFilters()).text)) === undo.resultHash ? undo : undefined;
}

/**
 * Restores the text before the last edit, if nothing changed since. With
 * `nonce`, only an edit made by that page-tool session. Returns whether it did.
 */
export function undoUserFilters(nonce?: string): Promise<boolean> {
  return withConfigLock(async () => {
    const undo = await getUserFiltersUndo();
    if (!undo) return false;
    if (nonce !== undefined && undo.nonce !== nonce) return false;
    if ((await sha256Hex((await getUserFilters()).text)) !== undo.resultHash) return false;
    await chrome.storage.local.set({ [KEYS.userFilters]: { text: undo.text, updatedAt: Date.now() } });
    await chrome.storage.local.remove(KEYS.userFiltersUndo);
    return true;
  });
}
