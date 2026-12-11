import { describe, expect, it } from 'vitest';
import { dueAt, intervalFor, refuseDownload } from '../../src/shared/listSchedule.ts';
import type { FetchMeta } from '../../src/shared/storage.ts';

const H = 3_600_000;
const D = 24 * H;
const meta = (m: Partial<FetchMeta>): FetchMeta => ({ sha256: 'x', bytes: 1, fetchedAt: 0, checkedAt: 1_000, interval: 5 * D, failures: 0, ...m });

describe('list schedule (DESIGN.md 21.2)', () => {
  it('uses ! Expires:, clamped to 4 hours .. 7 days, 1 day without it', () => {
    expect(intervalFor('! Expires: 8 hours\n')).toBe(8 * H);
    expect(intervalFor('! Expires: 1 hours\n')).toBe(4 * H);
    expect(intervalFor('! Expires: 30 days\n')).toBe(7 * D);
    expect(intervalFor('||a.example^\n')).toBe(D);
  });
  it('backs off after failures: 1 hour, 4 hours, then the interval', () => {
    expect(dueAt(meta({}), undefined)).toBe(1_000 + 5 * D);
    expect(dueAt(meta({ failures: 1 }), undefined)).toBe(1_000 + H);
    expect(dueAt(meta({ failures: 2 }), undefined)).toBe(1_000 + 4 * H);
    expect(dueAt(meta({ failures: 3 }), undefined)).toBe(1_000 + 5 * D);
  });
  it('a file never checked is due a day after the build fetched it', () => {
    expect(dueAt(undefined, 50)).toBe(50 + D);
  });
});

describe('download checks', () => {
  it('refuses HTML, empty files and files under half the bundled size', () => {
    expect(refuseDownload('<!DOCTYPE html><p>portal', 'text/plain', null, 30)).toBe('html');
    expect(refuseDownload('! Title: x', 'text/html; charset=utf-8', null, 10)).toBe('html');
    expect(refuseDownload('  \n\n', 'text/plain', null, 4)).toBe('empty');
    expect(refuseDownload('! Title: x\n||a^', 'text/plain', 1_000, 400)).toBe('too-small');
    expect(refuseDownload('! Title: x\n||a^', 'text/plain', 1_000, 600)).toBeUndefined();
  });
});
