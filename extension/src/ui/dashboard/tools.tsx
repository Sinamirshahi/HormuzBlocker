// Tools tab (DESIGN.md section 9): the logger and its traffic journal, the
// URL tester, and "Try this list" (a dry run of a list against the journal).

import { useEffect, useRef, useState } from 'preact/hooks';
import { getDomain } from 'tldts';
import { DYNAMIC_RULESET, SESSION_RULESET } from '../../shared/attribution.ts';
import { journalClear, journalEntries, type JournalEntry } from '../../shared/journal.ts';
import { getSettings, updateSettings, type Settings } from '../../shared/storage.ts';
import { appendLines, editUserFilters, toolComment } from '../../shared/userFilters.ts';
import { num, t } from '../i18n.ts';
import { openLogger } from '../openLogger.ts';
import { AnalyzerClient, type DnrResult, type Verdict } from '../logger/analyzerClient.ts';
import { Resolver, type Attribution } from '../logger/resolve.ts';
import { addSubscription, validUrl } from './subscriptions.tsx';

type Rule = chrome.declarativeNetRequest.Rule;
type Journal = NonNullable<Settings['journal']>;

const TYPES = ['main_frame', 'sub_frame', 'script', 'stylesheet', 'image', 'font', 'xmlhttprequest', 'media', 'websocket', 'ping', 'object', 'other'];


// One analyzer worker for the tab, made when first needed.
let client: AnalyzerClient | undefined;
const analyzer = () => (client ??= new AnalyzerClient());
const resolver = new Resolver();

function LoggerSection({ version }: { version: number }) {
  const [journal, setJournal] = useState<Journal>('off');
  const [count, setCount] = useState(0);
  const [message, setMessage] = useState('');
  useEffect(() => {
    void getSettings().then((s) => setJournal(s.journal ?? 'off'));
    void journalEntries().then((e) => setCount(e.length));
  }, [version]);

  const choose = async (value: Journal) => {
    const was = journal;
    setJournal(value);
    if (value === 'always') {
      // The setting first, so the worker that sees the permission arrive starts the observer.
      await updateSettings({ journal: value });
      const ok = await chrome.permissions.request({ permissions: ['webRequest'] }).catch(() => false);
      if (!ok) {
        setJournal(was);
        await updateSettings({ journal: was });
        setMessage(t('toolsJournalDenied'));
      }
      return;
    }
    await updateSettings({ journal: value });
  };

  return (
    <section class="card" data-testid="tools-logger">
      <h2>{t('toolsLoggerTitle')}</h2>
      <p class="muted">{t('toolsLoggerIntro')}</p>
      <button type="button" data-testid="open-logger" onClick={() => void openLogger()}>
        {t('toolsOpenLogger')}
      </button>
      <h3>{t('toolsJournalTitle')}</h3>
      <p class="muted">{t('toolsJournalIntro')}</p>
      <div role="radiogroup" class="choices">
        {(['off', 'logger', 'always'] as Journal[]).map((v) => (
          <label key={v}>
            <input type="radio" name="journal" value={v} data-testid={`journal-${v}`} checked={journal === v} onChange={() => void choose(v)} />
            {t(`toolsJournal_${v}`)}
          </label>
        ))}
      </div>
      <p>
        <span data-testid="journal-count">{t('toolsJournalCount', num(count))}</span>{' '}
        <button
          type="button"
          data-testid="journal-clear"
          onClick={() =>
            void journalClear().then(() => {
              setCount(0);
              setMessage(t('toolsJournalCleared'));
            })
          }
        >
          {t('toolsJournalClear')}
        </button>
      </p>
      {message && <p role="status">{message}</p>}
    </section>
  );
}

// ---------------------------------------------------------------------------
// URL tester.

/** Every rule in force, renumbered 1..N for the matcher, with where each came from. */
async function rulesInForce(): Promise<{ json: string; origin: { ruleset: string; ruleId: number }[] }> {
  const resources = chrome.runtime.getManifest().declarative_net_request?.rule_resources ?? [];
  const combined: Rule[] = [];
  const origin: { ruleset: string; ruleId: number }[] = [];
  const push = (ruleset: string, rules: Rule[]) => {
    for (const r of rules) {
      origin.push({ ruleset, ruleId: r.id });
      combined.push({ ...r, id: combined.length + 1 });
    }
  };
  for (const id of await chrome.declarativeNetRequest.getEnabledRulesets()) {
    const path = resources.find((r) => r.id === id)?.path;
    if (!path) continue;
    const rules = (await fetch(chrome.runtime.getURL(path)).then((r) => r.json())) as Rule[];
    const disabled = new Set(await chrome.declarativeNetRequest.getDisabledRuleIds({ rulesetId: id }).catch(() => []));
    push(id, rules.filter((r) => !disabled.has(r.id)));
  }
  push(DYNAMIC_RULESET, await chrome.declarativeNetRequest.getDynamicRules());
  push(SESSION_RULESET, await chrome.declarativeNetRequest.getSessionRules());
  return { json: JSON.stringify(combined), origin };
}

interface TestResult {
  verdict?: Verdict;
  dnr?: DnrResult;
  dnrRules: Record<number, Attribution>;
  browser?: Attribution[];
  error?: string;
}

function AttributionLine({ a, testid }: { a: Attribution; testid: string }) {
  return (
    <li data-testid={testid} data-filter={a.filter} data-list={a.list} data-owner={a.owner}>
      <code>{a.filter}</code> <span class="muted">{a.list}{a.line ? ` · ${t('logLine', a.line)}` : ''}{a.action ? ` · ${a.action}` : ''}</span>
    </li>
  );
}

function UrlTester() {
  const initial = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const [url, setUrl] = useState(initial.get('url') ?? '');
  const [page, setPage] = useState(initial.get('page') ?? '');
  const [type, setType] = useState(initial.get('type') ?? 'script');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TestResult | undefined>();

  const run = async (e?: Event) => {
    e?.preventDefault();
    setBusy(true);
    try {
      const target = new URL(url.trim()).href;
      const pageUrl = page.trim() ? new URL(page.trim()).href : '';
      const initiator = pageUrl ? new URL(pageUrl).origin : undefined;
      const out: TestResult = { dnrRules: {} };
      const [verdict] = await analyzer().check([{ url: target, page: pageUrl, type }]);
      if (verdict) out.verdict = verdict;
      const rules = await rulesInForce();
      const dnr = await analyzer().dnr(rules.json, { url: target, ...(initiator ? { initiator, topUrl: pageUrl } : {}), type });
      out.dnr = dnr;
      for (const id of new Set([...dnr.matching, ...dnr.headers, ...dnr.rewrittenBy, ...(dnr.deciding ? [dnr.deciding] : [])])) {
        const o = rules.origin[id - 1];
        if (o) out.dnrRules[id] = await resolver.resolve(o.ruleset, o.ruleId, target, pageUrl, 1);
      }
      // Unpacked builds: the browser's own answer.
      if (chrome.declarativeNetRequest.testMatchOutcome) {
        const r = await chrome.declarativeNetRequest
          .testMatchOutcome({ url: target, type: type as chrome.declarativeNetRequest.ResourceType, ...(initiator ? { initiator } : {}), method: 'get' as chrome.declarativeNetRequest.RequestMethod })
          .catch(() => undefined);
        if (r) out.browser = await Promise.all(r.matchedRules.map((m) => resolver.resolve(m.rulesetId, m.ruleId, target, pageUrl, 1)));
      }
      setResult(out);
    } catch (err) {
      setResult({ dnrRules: {}, error: String((err as Error)?.message ?? err) });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (initial.get('url')) void run();
  }, []);

  const v = result?.verdict;
  const d = result?.dnr;
  return (
    <section class="card" data-testid="url-tester">
      <h2>{t('testerTitle')}</h2>
      <p class="muted">{t('testerIntro')}</p>
      <form class="tester" onSubmit={(e) => void run(e)}>
        <label>
          {t('testerUrl')}
          <input type="url" data-testid="tester-url" required value={url} onInput={(e) => setUrl((e.target as HTMLInputElement).value)} />
        </label>
        <label>
          {t('testerPage')}
          <input type="url" data-testid="tester-page" value={page} onInput={(e) => setPage((e.target as HTMLInputElement).value)} />
        </label>
        <label>
          {t('testerType')}
          <select data-testid="tester-type" value={type} onChange={(e) => setType((e.target as HTMLSelectElement).value)}>
            {TYPES.map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" data-testid="tester-run" disabled={busy}>
          {t('testerRun')}
        </button>
      </form>
      {result?.error && (
        <p class="error" role="alert">
          {result.error}
        </p>
      )}
      {v && (
        <div data-testid="tester-analyzer" data-blocked={String(v.blocked)} data-filter={v.exception ?? v.filter ?? ''}>
          <h3>{t('testerAnalyzer')}</h3>
          <p>
            {v.error ? v.error : v.blocked ? t('logPredictedBlocked') : t('logPredictedAllowed')}
            {v.filter && (
              <>
                {' · '}
                <code>{v.filter}</code>
              </>
            )}
            {v.exception && (
              <>
                {' · '}
                {t('testerException')} <code>{v.exception}</code>
              </>
            )}
            {v.important ? ` · $important` : ''}
          </p>
        </div>
      )}
      {d && (
        <div data-testid="tester-dnr" data-outcome={d.outcome}>
          <h3>{t('testerDnr')}</h3>
          <p>
            {t(`testerOutcome_${d.outcome}`)}
            {d.target ? ` → ${d.target}` : ''}
          </p>
          {d.deciding !== undefined && result.dnrRules[d.deciding] && (
            <ul>
              <AttributionLine a={result.dnrRules[d.deciding]!} testid="tester-deciding" />
            </ul>
          )}
          {d.matching.length > 1 && (
            <details>
              <summary>{t('testerMatching', d.matching.length)}</summary>
              <ul>
                {d.matching.map((id) => result.dnrRules[id] && <AttributionLine key={id} a={result.dnrRules[id]!} testid="tester-matching" />)}
              </ul>
            </details>
          )}
        </div>
      )}
      {result?.browser && (
        <div data-testid="tester-browser">
          <h3>{t('testerBrowser')}</h3>
          {result.browser.length === 0 ? (
            <p>{t('testerBrowserNone')}</p>
          ) : (
            <ul>
              {result.browser.map((a) => (
                <AttributionLine key={`${a.ruleset}:${a.ruleId}`} a={a} testid="tester-browser-rule" />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Try this list.

interface Hit {
  e: JournalEntry;
  v: Verdict;
  hints: string[];
}

function siteOf(url: string): string {
  try {
    const h = new URL(url).hostname;
    return getDomain(h) ?? h;
  } catch {
    return '';
  }
}

function hintsFor(e: JournalEntry): string[] {
  const out: string[] = [];
  if (e.type === 'main_frame' || e.type === 'sub_frame') out.push('document');
  if (e.type === 'xmlhttprequest') out.push('xhr');
  if (e.type === 'script' && siteOf(e.url) === siteOf(e.page || e.url)) out.push('first_party_script');
  return out;
}

function TryList() {
  const [source, setSource] = useState('');
  const [text, setText] = useState('');
  const [listUrl, setListUrl] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [hits, setHits] = useState<Hit[] | undefined>();
  const [total, setTotal] = useState(0);
  const [message, setMessage] = useState('');
  const textRef = useRef(text);
  textRef.current = text;

  const fetchList = async () => {
    const url = validUrl(source);
    if (!url) {
      setMessage(t('subInvalid'));
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(url, { credentials: 'omit', cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setText(await res.text());
      setListUrl(url);
      setMessage('');
    } catch (err) {
      setMessage(t('tryFetchFailed', String((err as Error)?.message ?? err)));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    setBusy(true);
    setMessage('');
    try {
      const entries = await journalEntries();
      setTotal(entries.length);
      const verdicts = await analyzer().dryRun(textRef.current, entries.map((e) => ({ url: e.url, page: e.page, type: e.type, ...(e.method ? { method: e.method } : {}) })));
      setHits(entries.flatMap((e, i) => (verdicts[i]?.blocked ? [{ e, v: verdicts[i]!, hints: hintsFor(e) }] : [])));
    } catch (err) {
      setMessage(String((err as Error)?.message ?? err));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (listUrl) {
      const refused = await addSubscription(listUrl);
      setMessage(refused || t('trySubscribed'));
    } else {
      await editUserFilters((cur) => appendLines(cur, text.split('\n').map((l) => l.trimEnd()).filter(Boolean), toolComment(new Date(), 'try-list')), { what: 'try-list' });
      setMessage(t('tryAddedToFilters'));
    }
  };

  const bySite = new Map<string, number>();
  const byFilter = new Map<string, number>();
  for (const h of hits ?? []) {
    const s = siteOf(h.e.page || h.e.url) || '–';
    bySite.set(s, (bySite.get(s) ?? 0) + 1);
    byFilter.set(h.v.filter ?? '', (byFilter.get(h.v.filter ?? '') ?? 0) + 1);
  }
  const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const already = (hits ?? []).filter((h) => h.e.outcome === 'blocked' || h.e.outcome === 'redirected').length;
  const risky = (hits ?? []).filter((h) => h.hints.length > 0).length;

  return (
    <section class="card" data-testid="try-list">
      <h2>{t('tryTitle')}</h2>
      <p class="muted">{t('tryIntro')}</p>
      <div class="row">
        <input type="url" data-testid="try-url" placeholder="https://…" value={source} onInput={(e) => setSource((e.target as HTMLInputElement).value)} />
        <button type="button" data-testid="try-fetch" disabled={busy} onClick={() => void fetchList()}>
          {t('tryFetch')}
        </button>
      </div>
      <textarea
        data-testid="try-text"
        rows={6}
        spellcheck={false}
        placeholder={t('tryTextPlaceholder')}
        value={text}
        onInput={(e) => {
          setText((e.target as HTMLTextAreaElement).value);
          setListUrl(undefined);
          setHits(undefined);
        }}
      />
      <button type="button" data-testid="try-run" disabled={busy || !text.trim()} onClick={() => void run()}>
        {t('tryRun')}
      </button>
      {message && <p role="status" data-testid="try-message">{message}</p>}
      {hits && (
        <div data-testid="try-result" data-hits={hits.length} data-total={total}>
          <p data-testid="try-summary">{t('trySummary', num(hits.length), num(total), num(already), num(risky))}</p>
          {hits.length > 0 && (
            <div class="try-groups">
              <div>
                <h3>{t('tryBySite')}</h3>
                <ul>
                  {top(bySite).map(([s, n]) => (
                    <li key={s}>
                      {s}: {num(n)}
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <h3>{t('tryByFilter')}</h3>
                <ul>
                  {top(byFilter).map(([f, n]) => (
                    <li key={f}>
                      <code>{f}</code>: {num(n)}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          {hits.length > 0 && (
            <table class="try-hits">
              <tbody>
                {hits.slice(0, 300).map((h, i) => (
                  <tr key={i} data-testid="try-hit" data-url={h.e.url} data-filter={h.v.filter ?? ''} data-hints={h.hints.join(' ')}>
                    <td>{h.e.type}</td>
                    <td class="url">{h.e.url}</td>
                    <td>
                      <code>{h.v.filter}</code>
                    </td>
                    <td>
                      {h.hints.map((x) => (
                        <span key={x} class="hint">
                          {t(`tryHint_${x}`)}
                        </span>
                      ))}
                      {(h.e.outcome === 'blocked' || h.e.outcome === 'redirected') && <span class="muted">{t('tryAlready')}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p class="muted">{t('tryNothingEnabled')}</p>
          <button type="button" data-testid="try-confirm" onClick={() => void confirm()}>
            {listUrl ? t('trySubscribe') : t('tryAddToFilters')}
          </button>
        </div>
      )}
    </section>
  );
}

export function ToolsTab({ version }: { version: number }) {
  useEffect(() => () => {
    client?.close();
    client = undefined;
  }, []);
  return (
    <div class="tools">
      <LoggerSection version={version} />
      <UrlTester />
      <TryList />
    </div>
  );
}
