// When a list file is checked again, and whether a download is acceptable
// (DESIGN.md section 21.2). Pure functions, unit-tested.

import { UPDATE_SCHEDULE } from './budgets.ts';
import { expiresMs } from './listText.ts';
import type { FetchMeta } from './storage.ts';

/** The file's `! Expires:` clamped to 4 hours .. 7 days; 1 day without one. */
export function intervalFor(text: string): number {
  const e = expiresMs(text) ?? UPDATE_SCHEDULE.DEFAULT;
  return Math.min(UPDATE_SCHEDULE.MAX, Math.max(UPDATE_SCHEDULE.MIN, e));
}

/** When a file is due: 1 hour after a first failure, 4 hours after a second, then its interval. */
export function dueAt(meta: FetchMeta | undefined, bundledFetchedAt: number | undefined): number {
  if (!meta) return (bundledFetchedAt ?? 0) + UPDATE_SCHEDULE.DEFAULT;
  const wait = meta.failures > 0 ? (UPDATE_SCHEDULE.BACKOFF[meta.failures - 1] ?? meta.interval) : meta.interval;
  return meta.checkedAt + wait;
}

/**
 * Why a download is refused, or undefined: an HTML page (a captive portal or
 * an error page), an empty file, or one under half the size of the version in
 * the build.
 */
export function refuseDownload(text: string, contentType: string | null, bundledBytes: number | null | undefined, bytes: number): string | undefined {
  if (/text\/html/i.test(contentType ?? '')) return 'html';
  const first = /\S/.exec(text);
  if (!first) return 'empty';
  if (first[0] === '<') return 'html';
  if (bundledBytes && bytes < bundledBytes * UPDATE_SCHEDULE.MIN_SIZE_RATIO) return 'too-small';
  return undefined;
}
