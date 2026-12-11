// The logger (DESIGN.md section 9, F2): one row per request, with the rule
// responsible and which of three tiers produced the answer.
//
// The page registers its own listeners (webRequest, onRuleMatchedDebug), so
// the service worker is not involved and nothing runs once the page closes.
// The optional webRequest permission is asked for when the user starts
// recording and given back when the page closes, unless the traffic journal
// is "always" (the background observer holds it then; section 12).
//
//   Tier 1, exact (unpacked builds): onRuleMatchedDebug names request and rule.
//   Tier 2, exact rule: getMatchedRules (no URLs) paired with requests by tab and time.
//   Tier 3, predicted: the Analyzer (adblock-rust) checks the request; shown when
//           there is no exact answer, and next to one it disagrees with.

import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { pairMatches, plausibleFor, type MatchedInfo } from '../../shared/attribution.ts';
import { entryOf, errorOutcome, journalAppend, type JournalEntry, type Outcome } from '../../shared/journal.ts';
import { getSettings, KEYS, type Settings } from '../../shared/storage.ts';
import { appendLines, editUserFilters, toolComment } from '../../shared/userFilters.ts';
import { t } from '../i18n.ts';
import { AnalyzerClient, type Verdict } from './analyzerClient.ts';
import { Resolver, type Attribution } from './resolve.ts';

const scriptAt = performance.now();
const params = new URLSearchParams(location.search);
/** Test flag (section 9's acceptance): run as a packed build would, without tier 1. */
const TIER1 = !!chrome.declarativeNetRequest.onRuleMatchedDebug && !(__HZ_PROFILE__ === 'test' && params.get('tier1') === 'off');
const ORIGIN = chrome.runtime.getURL('').slice(0, -1);
const MAX_ROWS = 5_000;
const SHOWN = 500;
const TIER2_EVERY_MS = 30_000;

type Shown = Outcome | 'pending';

interface Row {
  key: string;
  t: number;
  tabId: number;
  frameId: number;
  type: string;
  method: string;
  url: string;
  initiator?: string;
  outcome: Shown;
  redirectUrl?: string;
  /** Tier 1: every rule the browser said matched. */
  matched: { ruleset: string; ruleId: number }[];
  exact: Attribution[];
  predicted?: Verdict | undefined;
  journaled?: boolean;
}

// The page's state. It lives as long as the page; nothing outlives it.
const rows = new Map<string, Row>();
const resolver = new Resolver();
const analyzer = new AnalyzerClient();
let settings: Settings = { schemaVersion: 1 };
let version = 0;
let notify: (() => void) | undefined;
let debugKey = 0;
const seenMatches = new Set<string>();
const started = Date.now();
const journalQueue: JournalEntry[] = [];
const analyzerState: { state: 'loading' | 'ready' | 'error'; ms?: number; readyAt?: number; cached?: boolean; filters?: number; phases?: Record<string, number>; error?: string } = { state: 'loading' };

function changed(): void {
  version++;
  notify?.();
}

function pageOf(r: Row): string {
  return r.type === 'main_frame' ? r.url : (r.initiator ?? '');
}

function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}

function add(row: Omit<Row, 'matched' | 'exact'>): Row {
  const r: Row = { ...row, matched: [], exact: [] };
  rows.set(r.key, r);
  if (rows.size > MAX_ROWS) {
    const oldest = rows.keys().next().value;
    if (oldest !== undefined) rows.delete(oldest);
  }
  return r;
}

function finish(r: Row, outcome: Outcome): void {
  if (r.outcome !== 'pending') return;
  r.outcome = outcome;
  queuePrediction(r);
  if (settings.journal === 'logger' && !r.journaled) {
    r.journaled = true;
    const e = entryOf({ url: r.url, type: r.type, method: r.method, tabId: r.tabId, ...(r.initiator ? { initiator: r.initiator } : {}), timeStamp: r.t }, outcome, ORIGIN);
    if (e) {
      journalQueue.push(e);
      journalTimer ??= self.setTimeout(flushJournal, 250);
    }
  }
  changed();
}

let journalTimer: number | undefined;
function flushJournal(): void {
  journalTimer = undefined;
  if (journalQueue.length) void journalAppend(journalQueue.splice(0));
}

// ---------------------------------------------------------------------------
// webRequest: every request, with its outcome.

const own = (d: { url: string; initiator?: string }) => d.url.startsWith(ORIGIN) || !!d.initiator?.startsWith(ORIGIN);

function onBefore(d: chrome.webRequest.OnBeforeRequestDetails): undefined {
  if (own(d) || rows.has(d.requestId)) return undefined;
  add({ key: d.requestId, t: d.timeStamp, tabId: d.tabId, frameId: d.frameId, type: d.type, method: d.method, url: d.url, ...(d.initiator ? { initiator: d.initiator } : {}), outcome: 'pending' });
  changed();
  return undefined;
}

function onRedirect(d: chrome.webRequest.OnBeforeRedirectDetails): void {
  const r = rows.get(d.requestId);
  if (!r) return;
  r.redirectUrl = d.redirectUrl;
  if (d.redirectUrl.startsWith(ORIGIN)) finish(r, 'redirected');
}

function onCompleted(d: chrome.webRequest.OnCompletedDetails): void {
  const r = rows.get(d.requestId);
  if (r) finish(r, 'allowed');
}

function onError(d: chrome.webRequest.OnErrorOccurredDetails): void {
  const r = rows.get(d.requestId);
  if (r) finish(r, errorOutcome(d.error));
}

const FILTER = { urls: ['<all_urls>'] };

function attachWebRequest(): boolean {
  const wr = chrome.webRequest;
  if (!wr) return false;
  if (!wr.onBeforeRequest.hasListener(onBefore)) {
    wr.onBeforeRequest.addListener(onBefore, FILTER);
    wr.onBeforeRedirect.addListener(onRedirect, FILTER);
    wr.onCompleted.addListener(onCompleted, FILTER);
    wr.onErrorOccurred.addListener(onError, FILTER);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Tier 1.

const DECIDING = ['block', 'redirect', 'upgradeScheme', 'allow', 'allowAllRequests'];

/** The answer to show first: the rule that decided the outcome. */
function primary(r: Row): Attribution | undefined {
  const want = r.outcome === 'blocked' ? ['block'] : r.outcome === 'redirected' ? ['redirect'] : r.outcome === 'allowed' ? ['allow', 'allowAllRequests', 'redirect', 'upgradeScheme'] : DECIDING;
  return r.exact.find((a) => a.action && want.includes(a.action)) ?? r.exact.find((a) => a.action && DECIDING.includes(a.action)) ?? r.exact[0];
}

function outcomeFromAction(action: string | undefined): Outcome | undefined {
  if (action === 'block') return 'blocked';
  if (action === 'redirect' || action === 'upgradeScheme' || action === 'modifyHeaders') return 'modified';
  if (action === 'allow' || action === 'allowAllRequests') return 'allowed';
  return undefined;
}

function onRuleMatched(info: chrome.declarativeNetRequest.MatchedRuleInfoDebug): void {
  const q = info.request;
  if (own(q)) return;
  let r = rows.get(q.requestId);
  if (!r) {
    r = add({ key: q.requestId || `debug-${++debugKey}`, t: Date.now(), tabId: q.tabId, frameId: q.frameId, type: q.type, method: q.method, url: q.url, ...(q.initiator ? { initiator: q.initiator } : {}), outcome: 'pending' });
  }
  const row = r;
  row.matched.push({ ruleset: info.rule.rulesetId, ruleId: info.rule.ruleId });
  void resolver.resolve(info.rule.rulesetId, info.rule.ruleId, row.url, pageOf(row), 1).then((a) => {
    row.exact.push(a);
    // Without webRequest, the rule's action is all there is to go by.
    if (!chrome.webRequest && row.outcome === 'pending') {
      const o = outcomeFromAction(a.action);
      if (o) finish(row, o === 'modified' && a.action === 'redirect' && row.type !== 'main_frame' ? 'redirected' : o);
    }
    changed();
  });
}

// ---------------------------------------------------------------------------
// Tier 2: getMatchedRules on a click (no quota) and at most every 30 s.

function fits(action: string | undefined, outcome: Shown): boolean {
  if (outcome === 'pending' || outcome === 'failed') return false;
  if (action === 'block') return outcome === 'blocked';
  if (action === 'redirect') return outcome === 'redirected' || outcome === 'allowed';
  if (action === 'allow' || action === 'allowAllRequests' || action === 'modifyHeaders' || action === 'upgradeScheme') return outcome !== 'blocked';
  return true;
}

async function matchNow(): Promise<void> {
  let infos: chrome.declarativeNetRequest.MatchedRuleInfo[];
  try {
    infos = (await chrome.declarativeNetRequest.getMatchedRules({ minTimeStamp: started })).rulesMatchedInfo;
  } catch {
    return; // over the quota; the next round will catch up
  }
  const fresh = infos.filter((m) => {
    const k = `${m.rule.rulesetId}:${m.rule.ruleId}:${m.tabId}:${m.timeStamp}`;
    if (seenMatches.has(k)) return false;
    seenMatches.add(k);
    return m.tabId >= 0;
  });
  if (fresh.length === 0) return;
  const known = new Map<string, Awaited<ReturnType<Resolver['sources']>>>();
  for (const m of fresh) {
    const k = `${m.rule.rulesetId}:${m.rule.ruleId}`;
    if (!known.has(k)) known.set(k, await resolver.sources(m.rule.rulesetId, m.rule.ruleId));
  }
  const matches: MatchedInfo[] = fresh.map((m) => ({ ruleset: m.rule.rulesetId, ruleId: m.rule.ruleId, tabId: m.tabId, timeStamp: m.timeStamp }));
  const candidates = [...rows.values()].filter((r) => r.exact.length === 0 && r.outcome !== 'pending');
  const byKey = new Map(candidates.map((r) => [r.key, r]));
  const pairs = pairMatches(
    matches,
    candidates.map((r) => ({ key: r.key, tabId: r.tabId, t: r.t, url: r.url, outcome: r.outcome })),
    (m, req) => {
      const s = known.get(`${m.ruleset}:${m.ruleId}`)!;
      if (!fits(s.action, req.outcome as Shown)) return -1;
      return plausibleFor(s.sources, req.url) ? 0 : 1;
    },
  );
  for (const [key, m] of pairs) {
    const r = byKey.get(key)!;
    r.exact.push(await resolver.resolve(m.ruleset, m.ruleId, r.url, pageOf(r), 2));
  }
  changed();
}

// ---------------------------------------------------------------------------
// Tier 3: the Analyzer, in batches.

let predictQueue: Row[] = [];
let predictTimer: number | undefined;

function queuePrediction(r: Row): void {
  predictQueue.push(r);
  predictTimer ??= self.setTimeout(() => void flushPredictions(), 150);
}

async function flushPredictions(): Promise<void> {
  predictTimer = undefined;
  const batch = predictQueue;
  predictQueue = [];
  if (batch.length === 0) return;
  try {
    const verdicts = await analyzer.check(batch.map((r) => ({ url: r.url, page: pageOf(r), type: r.type, method: r.method })));
    batch.forEach((r, i) => (r.predicted = verdicts[i]));
    changed();
  } catch {
    // The analyzer failed to open; its status says so.
  }
}

// ---------------------------------------------------------------------------
// Row actions.

async function addFilter(line: string, page: string): Promise<void> {
  await editUserFilters((text) => appendLines(text, [line], toolComment(new Date(), hostOf(page) || 'logger')), { what: 'logger' });
}

function exceptionFor(r: Row): string {
  const host = hostOf(r.url);
  if (r.type === 'main_frame') return `@@||${host}^$document`;
  const page = hostOf(pageOf(r));
  return page ? `@@||${host}^$domain=${page}` : `@@||${host}^`;
}

function blockFor(r: Row): string {
  const host = hostOf(r.url);
  const page = hostOf(pageOf(r));
  return page && page !== host ? `||${host}^$domain=${page}` : `||${host}^`;
}

function openTester(r: Row): void {
  const q = new URLSearchParams({ url: r.url, page: pageOf(r), type: r.type });
  void chrome.tabs.create({ url: chrome.runtime.getURL(`ui/dashboard/index.html#tools?${q}`) });
}

// ---------------------------------------------------------------------------
// The page.

const LIST_OWNERS = ['static', 'user', 'subscription', 'update'];

/** True when the Analyzer's verdict contradicts what happened, where it is supposed to know. */
function disagrees(r: Row, exact: Attribution | undefined): boolean {
  if (!r.predicted || r.predicted.error || r.outcome === 'pending' || r.outcome === 'failed') return false;
  if (exact && !LIST_OWNERS.includes(exact.owner)) return false;
  const observed = r.outcome === 'blocked' || r.outcome === 'redirected';
  return observed !== r.predicted.blocked;
}

function shownOutcome(r: Row, exact: Attribution | undefined): Shown {
  if (r.outcome === 'allowed' && exact && (exact.action === 'modifyHeaders' || exact.action === 'redirect' || exact.action === 'upgradeScheme')) return 'modified';
  return r.outcome;
}

function TierBadge({ tier }: { tier: 1 | 2 | 3 }) {
  return (
    <span class={`tier tier${tier}`} data-testid="tier">
      {t(`logTier${tier}`)}
    </span>
  );
}

function RuleCell({ r }: { r: Row }) {
  const exact = primary(r);
  const more = r.exact.length - 1;
  const p = r.predicted;
  const showPrediction = p && !p.error && (!exact || disagrees(r, exact)) && (p.filter || p.exception || disagrees(r, exact));
  return (
    <td class="rule">
      {exact && (
        <div class="answer" data-testid="exact" data-tier={exact.tier} data-filter={exact.filter} data-list={exact.list} data-owner={exact.owner}>
          <TierBadge tier={exact.tier} />
          <code>{exact.filter}</code>
          <span class="where">
            {exact.list}
            {exact.line ? ` · ${t('logLine', exact.line)}` : ''}
            {exact.merged ? ` · ${t('logMerged', exact.merged)}` : ''}
            {more > 0 ? ` · ${t('logMoreRules', more)}` : ''}
          </span>
        </div>
      )}
      {showPrediction && (
        <div class="answer predicted" data-testid="predicted" data-tier="3" data-blocked={String(p.blocked)} data-filter={p.exception ?? p.filter ?? ''}>
          <TierBadge tier={3} />
          {p.exception ? (
            <code>{p.exception}</code>
          ) : p.filter ? (
            <code>{p.filter}</code>
          ) : (
            <span class="muted">{t('logPredictedNone')}</span>
          )}
          <span class="where">{p.blocked ? t('logPredictedBlocked') : t('logPredictedAllowed')}</span>
          {disagrees(r, exact) && (
            <span class="disagree" data-testid="disagree" title={t('logDisagreeHelp')}>
              {t('logDisagree')}
            </span>
          )}
        </div>
      )}
    </td>
  );
}

function RowView({ r, onAdded }: { r: Row; onAdded: (line: string) => void }) {
  const exact = primary(r);
  const outcome = shownOutcome(r, exact);
  const act = (line: string) => void addFilter(line, pageOf(r)).then(() => onAdded(line));
  return (
    <tr data-testid="log-row" data-url={r.url} data-outcome={outcome} data-type={r.type} class={`o-${outcome}`}>
      <td class="time">{new Date(r.t).toLocaleTimeString()}</td>
      <td class="tab">{r.tabId >= 0 ? r.tabId : '–'}</td>
      <td class="type">{r.type}</td>
      <td class="outcome">{t(`logOutcome_${outcome}`)}</td>
      <td class="url" title={r.url}>
        <span class="method">{r.method !== 'GET' ? `${r.method} ` : ''}</span>
        {r.url}
        {r.initiator && <div class="initiator">{r.initiator}</div>}
      </td>
      <RuleCell r={r} />
      <td class="actions">
        {(outcome === 'blocked' || outcome === 'redirected') && (
          <button type="button" data-testid="act-exception" onClick={() => act(exceptionFor(r))}>
            {t('logActException')}
          </button>
        )}
        {(outcome === 'allowed' || outcome === 'modified') && r.type !== 'main_frame' && (
          <button type="button" data-testid="act-block" onClick={() => act(blockFor(r))}>
            {t('logActBlock')}
          </button>
        )}
        <button type="button" data-testid="act-test" onClick={() => openTester(r)}>
          {t('logActTest')}
        </button>
      </td>
    </tr>
  );
}

function Logger() {
  const [, setV] = useState(0);
  const [recording, setRecording] = useState(!!chrome.webRequest);
  const [tab, setTab] = useState(params.get('tab') ?? 'all');
  const [outcome, setOutcome] = useState('all');
  const [type, setType] = useState('all');
  const [text, setText] = useState('');
  const [toast, setToast] = useState('');

  useEffect(() => {
    let frame = 0;
    notify = () => {
      if (!frame) frame = requestAnimationFrame(() => ((frame = 0), setV(version)));
    };
    return () => (notify = undefined);
  }, []);

  useEffect(() => {
    const onRemoved = (p: chrome.permissions.Permissions) => {
      if (p.permissions?.includes('webRequest')) setRecording(false);
    };
    chrome.permissions.onRemoved.addListener(onRemoved);
    return () => chrome.permissions.onRemoved.removeListener(onRemoved);
  }, []);

  const start = () => {
    void chrome.permissions.request({ permissions: ['webRequest'] }).then((ok) => {
      if (ok) setRecording(attachWebRequest());
    });
  };

  const list = [...rows.values()];
  const tabs = [...new Set(list.map((r) => r.tabId))].sort((a, b) => a - b);
  const types = [...new Set(list.map((r) => r.type))].sort();
  const needle = text.trim().toLowerCase();
  const filtered = list.filter((r) => {
    if (tab !== 'all' && String(r.tabId) !== tab) return false;
    if (type !== 'all' && r.type !== type) return false;
    if (outcome !== 'all' && shownOutcome(r, primary(r)) !== outcome) return false;
    if (needle && !r.url.toLowerCase().includes(needle) && !r.exact.some((a) => a.filter.toLowerCase().includes(needle)) && !(r.predicted?.filter ?? '').toLowerCase().includes(needle)) return false;
    return true;
  });
  const shown = filtered.slice(-SHOWN).reverse();
  const a = analyzerState;

  return (
    <div class="page logger">
      <header>
        <h1 class="brand">
          <img src="../../icons/logo.svg" alt="" width="28" height="28" />
          {t('logTitle')}
        </h1>
        <span class="analyzer" data-testid="analyzer-status" data-state={a.state} data-cached={String(!!a.cached)} data-ms={a.ms?.toFixed(0) ?? ''} data-ready-ms={a.readyAt?.toFixed(0) ?? ''} data-start-ms={analyzer.startedAt.toFixed(0)} data-phases={JSON.stringify({ ...(a.phases ?? {}), page_script: Math.round(scriptAt) })}>
          {a.state === 'loading' ? t('logAnalyzerLoading') : a.state === 'error' ? t('logAnalyzerError', a.error ?? '') : t('logAnalyzerReady', a.filters ?? 0, Math.round(a.ms ?? 0))}
        </span>
      </header>
      <p class="tiers muted">{TIER1 ? t('logTiersUnpacked') : t('logTiersPacked')}</p>
      {!recording && (
        <div class="banner" role="status" data-testid="log-not-recording">
          <p>{TIER1 ? t('logNotRecordingTier1') : t('logNotRecording')}</p>
          <button type="button" data-testid="log-start" onClick={start}>
            {t('logStart')}
          </button>
        </div>
      )}
      <div class="toolbar">
        <select aria-label={t('logFilterTab')} data-testid="filter-tab" value={tab} onChange={(e) => setTab((e.target as HTMLSelectElement).value)}>
          <option value="all">{t('logAllTabs')}</option>
          {tabs.map((id) => (
            <option key={id} value={String(id)}>
              {id >= 0 ? t('logTabN', id) : t('logNoTab')}
            </option>
          ))}
          {tab !== 'all' && !tabs.map(String).includes(tab) && <option value={tab}>{t('logTabN', tab)}</option>}
        </select>
        <select aria-label={t('logFilterOutcome')} data-testid="filter-outcome" value={outcome} onChange={(e) => setOutcome((e.target as HTMLSelectElement).value)}>
          <option value="all">{t('logAllOutcomes')}</option>
          {['blocked', 'allowed', 'redirected', 'modified', 'failed'].map((o) => (
            <option key={o} value={o}>
              {t(`logOutcome_${o}`)}
            </option>
          ))}
        </select>
        <select aria-label={t('logFilterType')} data-testid="filter-type" value={type} onChange={(e) => setType((e.target as HTMLSelectElement).value)}>
          <option value="all">{t('logAllTypes')}</option>
          {types.map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </select>
        <input type="search" data-testid="filter-text" placeholder={t('logFilterText')} value={text} onInput={(e) => setText((e.target as HTMLInputElement).value)} />
        {!TIER1 && (
          <button type="button" data-testid="log-match-now" onClick={() => void matchNow()}>
            {t('logMatchNow')}
          </button>
        )}
        <button
          type="button"
          data-testid="log-clear"
          onClick={() => {
            rows.clear();
            changed();
          }}
        >
          {t('logClear')}
        </button>
        <span class="muted count">{t('logCount', filtered.length, list.length)}</span>
      </div>
      {toast && (
        <p class="toast" role="status" data-testid="log-toast">
          {toast}
        </p>
      )}
      <table class="log">
        <thead>
          <tr>
            <th>{t('logColTime')}</th>
            <th>{t('logColTab')}</th>
            <th>{t('logColType')}</th>
            <th>{t('logColOutcome')}</th>
            <th>{t('logColUrl')}</th>
            <th>{t('logColRule')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <RowView key={r.key} r={r} onAdded={(line) => setToast(t('logAdded', line))} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Start.

if (TIER1) chrome.declarativeNetRequest.onRuleMatchedDebug.addListener(onRuleMatched);
attachWebRequest();

void getSettings().then((s) => (settings = s));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (KEYS.settings in changes) settings = (changes[KEYS.settings]!.newValue as Settings | undefined) ?? settings;
  resolver.changed(Object.keys(changes));
  if (KEYS.reconciler in changes) void openAnalyzer(true);
});

async function openAnalyzer(again = false): Promise<void> {
  analyzerState.state = 'loading';
  changed();
  try {
    const r = await (again ? analyzer.reopen() : analyzer.open());
    Object.assign(analyzerState, { state: 'ready', ms: r.ms, cached: r.cached, filters: r.filters, phases: r.phases, readyAt: again ? analyzerState.readyAt : performance.now() });
    // After a change, predict again what was recorded.
    if (again) for (const r of rows.values()) if (r.outcome !== 'pending') queuePrediction(r);
  } catch (err) {
    Object.assign(analyzerState, { state: 'error', error: String((err as Error)?.message ?? err) });
  }
  changed();
}
void openAnalyzer();

if (!TIER1) self.setInterval(() => void matchNow(), TIER2_EVERY_MS);
addEventListener('pagehide', () => {
  flushJournal();
  analyzer.close();
  // Give the permission back: held only while a logger is open or the journal is "always".
  if (settings.journal !== 'always') void chrome.permissions.remove({ permissions: ['webRequest'] });
});

document.title = `HormuzBlocker: ${t('logTitle')}`;
const root = document.getElementById('app');
if (root) render(<Logger />, root);
