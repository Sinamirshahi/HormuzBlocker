// The Breakage Doctor (DESIGN.md section 10). Runs in the side panel, or in
// a small window, for one tab (?tabId=N): it collects the rules and filters
// that act on the page, switches everything off for one reload, then
// neutralises half of the suspects per reload until one is left, and offers
// the exception. Its state is in storage.local under `tmp.doctor:<tabId>`;
// the reconciler applies the probes (shared/doctor.ts).

import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { DYNAMIC_RULESET } from '../../shared/attribution.ts';
import { answer, BREAKING_ACTIONS, doctorKey, entryText, exceptionFor, patternMatches, running, startState, type DoctorState, type Suspect } from '../../shared/doctor.ts';
import { getFirewall, setPermanent } from '../../shared/firewallStore.ts';
import { getSites, getStatus, setSite } from '../../shared/storage.ts';
import { appendLines, editUserFilters, toolComment } from '../../shared/userFilters.ts';
import { parseLine, type FwRule } from '../../sw/firewall/model.ts';
import type { Entry } from '../../shared/runtimeCosmetic.ts';
import { t } from '../i18n.ts';
import { Resolver, type Attribution } from '../logger/resolve.ts';

type Rule = chrome.declarativeNetRequest.Rule;

const tabId = Number(new URLSearchParams(location.search).get('tabId'));
const KEY = doctorKey(tabId);
const resolver = new Resolver();

// ---------------------------------------------------------------------------
// Suspects: what acts on the page now.

/** Rules the browser matched for the tab, with their conditions (a click: no quota). */
async function networkSuspects(): Promise<Suspect[]> {
  const matched = (await chrome.declarativeNetRequest.getMatchedRules({ tabId })).rulesMatchedInfo;
  const resources = chrome.runtime.getManifest().declarative_net_request?.rule_resources ?? [];
  const staticRules = new Map<string, Promise<Map<number, Rule>>>();
  const ruleset = (id: string) => {
    let p = staticRules.get(id);
    if (!p) {
      const path = resources.find((r) => r.id === id)?.path;
      p = (path ? fetch(chrome.runtime.getURL(path)).then((r) => r.json() as Promise<Rule[]>) : Promise.resolve([] as Rule[])).then((rs) => new Map(rs.map((r) => [r.id, r])));
      staticRules.set(id, p);
    }
    return p;
  };
  const dynamic = new Map((await chrome.declarativeNetRequest.getDynamicRules()).map((r) => [r.id, r]));
  const seen = new Set<string>();
  const out: Suspect[] = [];
  for (const m of matched) {
    const k = `${m.rule.rulesetId}:${m.rule.ruleId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    // Session rules are the extension's own per-tab overrides, never a culprit.
    if (m.rule.rulesetId === '_session') continue;
    const rule = m.rule.rulesetId === DYNAMIC_RULESET ? dynamic.get(m.rule.ruleId) : (await ruleset(m.rule.rulesetId)).get(m.rule.ruleId);
    if (!rule || !BREAKING_ACTIONS.includes(rule.action.type)) continue;
    out.push({ kind: 'rule', ruleset: m.rule.rulesetId, ruleId: m.rule.ruleId, action: rule.action.type, condition: rule.condition });
  }
  return out;
}

/** Cosmetic filters that hide (or change) at least one element, in every frame. */
async function cosmeticSuspects(): Promise<Suspect[]> {
  const results = await chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const tools = (self as unknown as { hzCosmetic?: { tools?: { applied(): { entry: unknown; sources: string[]; elements: Element[] }[] } } }).hzCosmetic?.tools;
        return (tools?.applied() ?? []).filter((a) => a.elements.length > 0).map((a) => ({ entry: a.entry, sources: a.sources }));
      },
    })
    .catch(() => []);
  const seen = new Set<string>();
  const out: Suspect[] = [];
  for (const r of results) {
    for (const a of (r.result as { entry: Entry; sources: string[] }[] | undefined) ?? []) {
      const k = JSON.stringify(a.entry);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ kind: 'cosmetic', entry: a.entry, sources: a.sources });
    }
  }
  return out;
}

/** Whether any scriptlet set is registered for the page (packaged or as user scripts). */
async function scriptletsApply(url: string): Promise<boolean> {
  const covers = (s: { matches?: string[] | undefined; excludeMatches?: string[] | undefined }) => (s.matches ?? []).some((p) => patternMatches(p, url)) && !(s.excludeMatches ?? []).some((p) => patternMatches(p, url));
  const registered = await chrome.scripting.getRegisteredContentScripts().catch(() => []);
  if (registered.some((s) => s.id.startsWith('hz-scriptlets') && covers(s))) return true;
  const user = chrome.userScripts ? await chrome.userScripts.getScripts().catch(() => []) : [];
  return user.some((s) => s.id.startsWith('hz-us-') && covers(s));
}

/** Scriptlets first, then cosmetic filters, then network rules: halves tend to split along layers. */
async function collectSuspects(url: string): Promise<Suspect[]> {
  const [scriptlets, cosmetic, network] = await Promise.all([scriptletsApply(url), cosmeticSuspects(), networkSuspects()]);
  return [...(scriptlets ? [{ kind: 'scriptlets' } as Suspect] : []), ...cosmetic, ...network];
}

// ---------------------------------------------------------------------------
// Applying a state: storage, the reconciler, a reload.

async function waitForReconcile(since: number): Promise<void> {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    if (((await getStatus())?.at ?? 0) >= since) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

function reloadTab(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
    };
    const onUpdated = (id: number, info: { status?: string }) => {
      if (id === tabId && info.status === 'complete') {
        done();
        resolve();
      }
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, 30_000);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.reload(tabId, { bypassCache: true }).catch((e: unknown) => {
      done();
      reject(e instanceof Error ? e : new Error(String(e)));
    });
  });
}

/** Writes the state (or removes it), waits until the reconciler applied it, and reloads the tab. */
async function apply(next: DoctorState | null, reload = true): Promise<void> {
  const since = Date.now();
  if (next) await chrome.storage.local.set({ [KEY]: next });
  else await chrome.storage.local.remove(KEY);
  await waitForReconcile(since);
  if (reload) await reloadTab();
}

// ---------------------------------------------------------------------------
// The culprit and the fix.

interface Fix {
  kind: 'filters' | 'firewall' | 'site' | 'none';
  lines: string[];
}

interface Finding {
  suspect: Suspect;
  attribution?: Attribution;
  /** Every filter of the culprit (several for a merged rule). */
  filters: string[];
  fix: Fix;
  report: string;
}

const LIST_OWNERS = ['static', 'user', 'subscription', 'update'];

async function describe(s: DoctorState): Promise<Finding> {
  const suspect = s.suspects[s.culprit!]!;
  const page = s.url;
  let attribution: Attribution | undefined;
  let filters: string[] = [];
  let fix: Fix = { kind: 'none', lines: [] };
  if (suspect.kind === 'rule') {
    attribution = await resolver.resolve(suspect.ruleset, suspect.ruleId, page, page, 1);
    const { sources } = await resolver.sources(suspect.ruleset, suspect.ruleId);
    filters = sources.length ? sources.map((x) => x.text) : [attribution.filter];
    if (LIST_OWNERS.includes(attribution.owner) && sources.length) fix = { kind: 'filters', lines: [...new Set(sources.map((x) => exceptionFor(x.text, s.host)))] };
    else if (attribution.owner === 'firewall') {
      // The firewall rules behind it, made noop on this site: the lists decide here again.
      const fw = attribution.filter.split(' · ').map(parseLine).filter((r): r is FwRule => !('error' in r));
      fix = { kind: 'firewall', lines: fw.map((r) => `${s.host} ${r.dest} ${r.type} noop`) };
    }
  } else if (suspect.kind === 'cosmetic') {
    filters = [entryText(suspect.entry)];
    fix = { kind: 'filters', lines: [`${s.host}#@#${entryText(suspect.entry)}`] };
  } else {
    fix = { kind: 'site', lines: [] };
  }
  const report = [
    'HormuzBlocker Breakage Doctor report',
    `Page: ${page}`,
    ...(suspect.kind === 'scriptlets' ? ['Cause: the scriptlets for this site'] : filters.map((f) => `Filter: ${f}`)),
    ...(attribution ? [`List: ${attribution.list}${attribution.line ? `, line ${attribution.line}` : ''}`] : suspect.kind === 'cosmetic' ? [`Lists: ${suspect.sources.join(', ')}`] : []),
    `Extension: ${chrome.runtime.getManifest().version}`,
    `Browser: ${navigator.userAgent}`,
  ].join('\n');
  return { suspect, ...(attribution ? { attribution } : {}), filters, fix, report };
}

async function applyFix(s: DoctorState, f: Finding): Promise<void> {
  if (f.fix.kind === 'filters') {
    await editUserFilters((text) => appendLines(text, f.fix.lines, toolComment(new Date(), s.host)), { what: 'doctor' });
  } else if (f.fix.kind === 'firewall') {
    const cur = (await getFirewall()).permanent;
    const add = f.fix.lines.map(parseLine).filter((r): r is FwRule => !('error' in r));
    await setPermanent([...cur.filter((r) => !add.some((a) => a.scope === r.scope && a.dest === r.dest && a.type === r.type)), ...add]);
  } else if (f.fix.kind === 'site') {
    await setSite(s.host, { ...((await getSites())[s.host] ?? {}), scriptlets: false });
  }
}

// ---------------------------------------------------------------------------
// The page.

type View =
  | { kind: 'intro'; url?: string }
  | { kind: 'busy'; text: string }
  | { kind: 'ask'; state: DoctorState }
  | { kind: 'found'; state: DoctorState; finding: Finding; fixed?: boolean }
  | { kind: 'not-us'; state: DoctorState }
  | { kind: 'unclear'; state: DoctorState }
  | { kind: 'done'; text: string }
  | { kind: 'error'; text: string };

let current: DoctorState | undefined;

function Doctor() {
  const [view, setView] = useState<View>({ kind: 'intro' });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void chrome.tabs.get(tabId).then(
      (tab) => setView({ kind: 'intro', ...(tab.url ? { url: tab.url } : {}) }),
      () => setView({ kind: 'error', text: t('docNoTab') }),
    );
    const onRemoved = (id: number) => {
      if (id !== tabId) return;
      current = undefined;
      setView({ kind: 'done', text: t('docTabClosed') });
    };
    chrome.tabs.onRemoved.addListener(onRemoved);
    return () => chrome.tabs.onRemoved.removeListener(onRemoved);
  }, []);

  const step = async (next: DoctorState) => {
    current = next;
    if (running(next)) {
      setView({ kind: 'busy', text: t('docReloading') });
      await apply({ ...next, reloads: next.reloads + 1 });
      current = { ...next, reloads: next.reloads + 1 };
      setView({ kind: 'ask', state: current });
      return;
    }
    // Finished: the probes come off; the page is not reloaded until the user chose.
    setView({ kind: 'busy', text: t('docFinishing') });
    await apply(null, false);
    if (next.phase === 'found') setView({ kind: 'found', state: next, finding: await describe(next) });
    else if (next.phase === 'not-us') {
      await reloadTab();
      setView({ kind: 'not-us', state: next });
    } else {
      await reloadTab();
      setView({ kind: 'unclear', state: next });
    }
  };

  const start = async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab.url || !/^https?:/.test(tab.url)) {
        setView({ kind: 'error', text: t('docNotAPage') });
        return;
      }
      setView({ kind: 'busy', text: t('docCollecting') });
      const suspects = await collectSuspects(tab.url);
      await step(startState(tabId, tab.url, suspects));
    } catch (err) {
      setView({ kind: 'error', text: String((err as Error)?.message ?? err) });
    }
  };

  const reply = (works: boolean) => {
    if (view.kind !== 'ask') return;
    void step(answer(view.state, works)).catch((err: unknown) => setView({ kind: 'error', text: String((err as Error)?.message ?? err) }));
  };

  const cancel = async () => {
    current = undefined;
    setView({ kind: 'busy', text: t('docFinishing') });
    await apply(null);
    setView({ kind: 'done', text: t('docCancelled') });
  };

  const fixIt = async () => {
    if (view.kind !== 'found') return;
    setView({ kind: 'busy', text: t('docApplyingFix') });
    const since = Date.now();
    await applyFix(view.state, view.finding);
    await waitForReconcile(since);
    await reloadTab();
    setView({ ...view, fixed: true });
  };

  const close = () => {
    void chrome.sidePanel?.setOptions({ tabId, enabled: false }).catch(() => undefined);
    window.close();
  };

  const st = 'state' in view ? view.state : undefined;
  return (
    <main class="doctor">
      <h1 class="brand">
        <img src="../../icons/logo.svg" alt="" width="24" height="24" />
        {t('docTitle')}
      </h1>
      {view.kind === 'intro' && (
        <section data-testid="doctor-intro">
          <p>{t('docIntro')}</p>
          {view.url && <p class="muted url">{view.url}</p>}
          <button type="button" class="primary" data-testid="doctor-start" onClick={() => void start()}>
            {t('docStart')}
          </button>
        </section>
      )}
      {view.kind === 'busy' && (
        <p role="status" data-testid="doctor-busy">
          {view.text}
        </p>
      )}
      {view.kind === 'ask' && (
        <section data-testid="doctor-question" data-phase={view.state.phase} data-reloads={view.state.reloads} data-suspects={view.state.suspects.length} data-candidates={view.state.candidates.length}>
          <p class="question">{t('docQuestion')}</p>
          <p class="muted">{view.state.phase === 'all-off' ? t('docAllOff') : t('docNarrowing', view.state.candidates.length, view.state.suspects.length)}</p>
          <div class="answers">
            <button type="button" class="primary" data-testid="doctor-yes" onClick={() => reply(true)}>
              {t('docYes')}
            </button>
            <button type="button" data-testid="doctor-no" onClick={() => reply(false)}>
              {t('docNo')}
            </button>
          </div>
          <p class="muted">{t('docReloads', view.state.reloads)}</p>
        </section>
      )}
      {view.kind === 'found' && (
        <section
          data-testid="doctor-found"
          data-kind={view.finding.suspect.kind}
          data-reloads={view.state.reloads}
          data-suspects={view.state.suspects.length}
          data-suspect-ids={view.state.suspects.map((x) => (x.kind === 'rule' ? `${x.ruleset}:${x.ruleId}` : x.kind)).join(' ')}
        >
          <p>{view.finding.suspect.kind === 'scriptlets' ? t('docFoundScriptlets') : t('docFound')}</p>
          {view.finding.filters.map((f) => (
            <p key={f}>
              <code data-testid="doctor-filter">{f}</code>
            </p>
          ))}
          {view.finding.attribution && (
            <p class="muted" data-testid="doctor-list">
              {view.finding.attribution.list}
              {view.finding.attribution.line ? ` · ${t('logLine', view.finding.attribution.line)}` : ''}
            </p>
          )}
          {view.finding.suspect.kind === 'cosmetic' && <p class="muted">{view.finding.suspect.sources.join(', ')}</p>}
          <p class="muted">{t('docReloads', view.state.reloads)}</p>
          {view.fixed ? (
            <p role="status" data-testid="doctor-fixed">
              {t('docFixed')}
            </p>
          ) : view.finding.fix.kind === 'none' ? (
            <p>{t('docNoFix')}</p>
          ) : (
            <>
              <p>{view.finding.fix.kind === 'site' ? t('docFixSite', view.state.host) : view.finding.fix.kind === 'firewall' ? t('docFixFirewall') : t('docFixFilters')}</p>
              {view.finding.fix.lines.map((l) => (
                <pre key={l} data-testid="doctor-fix-line">
                  {l}
                </pre>
              ))}
              <button type="button" class="primary" data-testid="doctor-apply-fix" onClick={() => void fixIt()}>
                {t('docApplyFix')}
              </button>
            </>
          )}
          <button
            type="button"
            data-testid="doctor-report"
            onClick={() =>
              void navigator.clipboard.writeText(view.finding.report).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          >
            {copied ? t('docReportCopied') : t('docReport')}
          </button>
        </section>
      )}
      {view.kind === 'not-us' && (
        <section data-testid="doctor-not-us">
          <p>{t('docNotUs')}</p>
        </section>
      )}
      {view.kind === 'unclear' && (
        <section data-testid="doctor-unclear">
          <p>{t('docUnclear')}</p>
        </section>
      )}
      {view.kind === 'done' && (
        <p role="status" data-testid="doctor-done">
          {view.text}
        </p>
      )}
      {view.kind === 'error' && (
        <p class="error" role="alert" data-testid="doctor-error">
          {view.text}
        </p>
      )}
      <footer>
        {st && running(st) && view.kind === 'ask' && (
          <button type="button" data-testid="doctor-cancel" onClick={() => void cancel()}>
            {t('docCancel')}
          </button>
        )}
        {(view.kind === 'found' || view.kind === 'not-us' || view.kind === 'unclear' || view.kind === 'done' || view.kind === 'error') && (
          <button type="button" data-testid="doctor-close" onClick={close}>
            {t('docClose')}
          </button>
        )}
      </footer>
    </main>
  );
}

// Closing the Doctor mid-run takes its probes off (the reconciler lifts them).
addEventListener('pagehide', () => {
  if (current && running(current)) void chrome.storage.local.remove(KEY);
});

document.title = `HormuzBlocker: ${t('docTitle')}`;
const root = document.getElementById('app');
if (root) render(<Doctor />, root);
