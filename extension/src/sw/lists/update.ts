// The list update job (DESIGN.md section 21.2): downloads the due list files
// of every enabled bundled ruleset, checks them, stores the texts in
// IndexedDB and their metadata in `lists.fetch`, and records in `lists.state`
// which texts a ruleset should be compiled from. The reconciler does the rest.
// Run by the `hz-lists` alarm and by "Update now".

import { idbGet, idbPut } from '../../shared/idb.ts';
import { dueAt, intervalFor, refuseDownload } from '../../shared/listSchedule.ts';
import { MAX_LIST_BYTES, resolveIncludes } from '../../shared/listText.ts';
import { getFetchMeta, getListsState, getSubscriptions, getSubscriptionsState, KEYS, updateListsState, withConfigLock, type FetchMeta } from '../../shared/storage.ts';
import { sha256Hex } from '../../shared/userFilters.ts';
import { loadCatalog, type Catalog, type CatalogRuleset } from './catalog.ts';

export interface RulesetUpdateResult {
  /** unchanged: nothing new; changed: new texts recorded; bundled: same as the build; skipped: frozen; error: a file failed. */
  result: 'unchanged' | 'changed' | 'bundled' | 'skipped' | 'error';
  error?: string;
}

export interface UpdateSummary {
  at: number;
  rulesets: Record<string, RulesetUpdateResult>;
  /** Subscribed lists, by URL. */
  subscriptions: Record<string, RulesetUpdateResult>;
}

/** Where a file comes from and what the build knows of it. */
interface FetchContext {
  fetchUrl(url: string): string;
  allowHttp: boolean;
  bundled(url: string): { bytes?: number | null; fetchedAt?: number } | undefined;
}

class DownloadError extends Error {}

/** Runs one update; two at once (alarm and button) wait for each other. */
export function runUpdate(opts: { force: boolean }): Promise<UpdateSummary> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  return locks ? locks.request('hz-lists-update', () => update(opts)) : update(opts);
}

const bundledTime = (rs: CatalogRuleset, url: string): number | undefined => {
  const t = rs.files.get(url)?.fetchedAt;
  return t ? Date.parse(t) : undefined;
};

const rulesetContext = (catalog: Catalog, rs: CatalogRuleset): FetchContext => ({
  fetchUrl: catalog.fetchUrl,
  allowHttp: catalog.allowHttp,
  bundled: (url) => {
    const f = rs.files.get(url);
    if (!f) return undefined;
    const t = bundledTime(rs, url);
    return { bytes: f.bytes, ...(t ? { fetchedAt: t } : {}) };
  },
});

export function rulesetDue(rs: CatalogRuleset, meta: Record<string, FetchMeta>, now: number): boolean {
  const urls = new Set([...rs.lists.flatMap((l) => l.urls), ...rs.files.keys()]);
  for (const url of urls) if (dueAt(meta[url], bundledTime(rs, url)) <= now) return true;
  return false;
}

async function update({ force }: { force: boolean }): Promise<UpdateSummary> {
  const catalog = await loadCatalog();
  const enabled = await chrome.declarativeNetRequest.getEnabledRulesets();
  const state = await getListsState();
  const meta = await getFetchMeta();
  const now = Date.now();
  const summary: UpdateSummary = { at: now, rulesets: {}, subscriptions: {} };

  for (const rs of catalog.rulesets) {
    if (!enabled.includes(rs.id)) continue;
    const st = state[rs.id];
    if (st?.frozen) {
      summary.rulesets[rs.id] = { result: 'skipped' };
      continue;
    }
    const otherBuild = !!st && st.build !== catalog.buildId;
    if (!force && !otherBuild && !rulesetDue(rs, meta, now)) continue;

    const texts: Record<string, string> = {};
    try {
      for (const list of rs.lists) {
        for (const url of list.urls) {
          const ctx = rulesetContext(catalog, rs);
          const text = await fetchFile(ctx, url, meta, now, force || otherBuild);
          texts[url] = meta[url]!.sha256;
          await resolveIncludes(text, url, async (inc) => {
            const t = await fetchFile(ctx, inc, meta, now, force || otherBuild);
            texts[inc] = meta[inc]!.sha256;
            return t;
          });
        }
      }
    } catch (err) {
      summary.rulesets[rs.id] = { result: 'error', error: String((err as Error)?.message ?? err) };
      await chrome.storage.local.set({ [KEYS.listsFetch]: meta });
      continue;
    }
    await chrome.storage.local.set({ [KEYS.listsFetch]: meta });

    // The same files as the build: the bundled version, no delta needed.
    const sameAsBuild = Object.keys(texts).length === rs.files.size && Object.entries(texts).every(([u, sha]) => rs.files.get(u)?.sha256 === sha);
    const before = JSON.stringify([st?.build ?? null, st?.texts ?? null]);
    const nextTexts = sameAsBuild ? undefined : texts;
    await updateListsState(rs.id, (cur) => ({ build: catalog.buildId, ...(nextTexts ? { texts: nextTexts } : {}), ...(cur?.frozen ? { frozen: true } : {}) }));
    summary.rulesets[rs.id] = { result: sameAsBuild ? 'bundled' : JSON.stringify([catalog.buildId, nextTexts ?? null]) === before ? 'unchanged' : 'changed' };
  }

  // Subscribed lists (DESIGN.md section 12): the same fetcher, the same checks.
  const subState = await getSubscriptionsState();
  const subCtx: FetchContext = { fetchUrl: (u) => u, allowHttp: catalog.allowHttp, bundled: () => undefined };
  for (const sub of (await getSubscriptions()).filter((x) => x.enabled)) {
    const st = subState[sub.url];
    const due = force || !st?.texts || Object.keys(st.texts).some((u) => dueAt(meta[u], undefined) <= now);
    if (!due) continue;
    const texts: Record<string, string> = {};
    try {
      const text = await fetchFile(subCtx, sub.url, meta, now, force);
      texts[sub.url] = meta[sub.url]!.sha256;
      await resolveIncludes(text, sub.url, async (inc) => {
        const t = await fetchFile(subCtx, inc, meta, now, force);
        texts[inc] = meta[inc]!.sha256;
        return t;
      });
    } catch (err) {
      summary.subscriptions[sub.url] = { result: 'error', error: String((err as Error)?.message ?? err) };
      await chrome.storage.local.set({ [KEYS.listsFetch]: meta });
      continue;
    }
    await chrome.storage.local.set({ [KEYS.listsFetch]: meta });
    const changed = JSON.stringify(texts) !== JSON.stringify(st?.texts ?? null);
    if (changed) {
      await withConfigLock(async () => {
        const all = await getSubscriptionsState();
        all[sub.url] = { texts };
        await chrome.storage.local.set({ [KEYS.subscriptionsState]: all });
      });
    }
    summary.subscriptions[sub.url] = { result: changed ? 'changed' : 'unchanged' };
  }
  await chrome.storage.local.set({ [KEYS.listsChecked]: now });
  return summary;
}

/**
 * One list file: the stored text while it is not due, else a conditional
 * request. A refused or failed download throws, and the ruleset keeps its
 * previous state (section 21.2).
 */
async function fetchFile(ctx: FetchContext, url: string, meta: Record<string, FetchMeta>, now: number, force: boolean): Promise<string> {
  const m = meta[url];
  const stored = m ? await idbGet<string>('listText', url).catch(() => undefined) : undefined;
  if (!force && m && stored !== undefined && dueAt(m, ctx.bundled(url)?.fetchedAt) > now) return stored;

  const fail = (error: string): never => {
    meta[url] = { ...(m ?? { sha256: '', bytes: 0, fetchedAt: 0, interval: intervalFor('') }), checkedAt: now, failures: (m?.failures ?? 0) + 1, error };
    throw new DownloadError(`${url}: ${error}`);
  };

  const headers: Record<string, string> = {};
  if (m && stored !== undefined) {
    if (m.etag) headers['If-None-Match'] = m.etag;
    else if (m.lastModified) headers['If-Modified-Since'] = m.lastModified;
  }
  const target = ctx.fetchUrl(url);
  if (!target.startsWith('https:') && !(ctx.allowHttp && target.startsWith('http:'))) fail('not-https');
  let res: Response;
  try {
    res = await fetch(target, { credentials: 'omit', cache: 'no-store', redirect: 'follow', headers, signal: AbortSignal.timeout(60_000) });
  } catch (err) {
    return fail(`network: ${String((err as Error)?.message ?? err)}`);
  }
  if (!res.url.startsWith('https:') && !(ctx.allowHttp && res.url.startsWith('http:'))) fail('not-https');
  if (res.status === 304 && stored !== undefined && m) {
    const { error: _e, ...rest } = m;
    meta[url] = { ...rest, checkedAt: now, failures: 0 };
    return stored;
  }
  if (!res.ok) fail(`http-${res.status}`);
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_LIST_BYTES) fail('too-large');
  const text = new TextDecoder().decode(buf);
  const why = refuseDownload(text, res.headers.get('content-type'), ctx.bundled(url)?.bytes, buf.byteLength);
  if (why) fail(why);
  const sha256 = await sha256Hex(text);
  await idbPut('listText', url, text);
  const etag = res.headers.get('etag');
  const lastModified = res.headers.get('last-modified');
  meta[url] = { ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}), sha256, bytes: buf.byteLength, fetchedAt: now, checkedAt: now, interval: intervalFor(text), failures: 0 };
  return text;
}
