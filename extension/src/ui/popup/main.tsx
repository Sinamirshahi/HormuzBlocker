import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { siteKeyForUrl } from '../../shared/hostname.ts';
import { getSettings, getSites, getStatus, KEYS, setSite, updateSettings, type ReconcilerStatus } from '../../shared/storage.ts';
import { num, t } from '../i18n.ts';
import { SiteRules } from './siteRules.tsx';
import { FirewallMatrix } from './firewall.tsx';
import { openLogger } from '../openLogger.ts';
import { openDoctor } from '../openDoctor.ts';
import { PAUSED_KEY } from '../../sw/pause.ts';
import { entryForMode, MODES, modeOf, switchesFor, type Mode } from '../../shared/modes.ts';

interface TabInfo {
  id: number;
  url?: string;
}

/** The tab the popup is about: ?tabId=N (for tests and the side panel), else the active tab. */
async function currentTab(): Promise<TabInfo | undefined> {
  const param = new URLSearchParams(location.search).get('tabId');
  if (param) {
    const tab = await chrome.tabs.get(Number(param)).catch(() => undefined);
    return tab?.id !== undefined ? { id: tab.id, ...(tab.url ? { url: tab.url } : {}) } : undefined;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id !== undefined ? { id: tab.id, ...(tab.url ? { url: tab.url } : {}) } : undefined;
}

async function blockedCount(tabId: number): Promise<number | undefined> {
  try {
    const r = await chrome.declarativeNetRequest.getMatchedRules({ tabId });
    return r.rulesMatchedInfo.length;
  } catch {
    const text = await chrome.action.getBadgeText({ tabId }).catch(() => '');
    return text ? Number(text) : undefined;
  }
}

function Popup() {
  const [tab, setTab] = useState<TabInfo | undefined>();
  const [site, setSiteKey] = useState<string | null>(null);
  const [on, setOn] = useState(true);
  const [blockade, setBlockade] = useState(false);
  const [changed, setChanged] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyFailed, setApplyFailed] = useState(false);
  const [count, setCount] = useState<number | undefined>();
  const [status, setStatusState] = useState<ReconcilerStatus | undefined>();
  const [mode, setMode] = useState<Mode | undefined>();
  const [advanced, setAdvanced] = useState(false);

  useEffect(() => {
    void (async () => {
      const tb = await currentTab();
      setTab(tb);
      const key = siteKeyForUrl(tb?.url);
      setSiteKey(key);
      if (key) setOn((await getSites())[key]?.network !== false);
      if (tb?.url && key) setMode(modeOf(switchesFor(await getSites(), await getSettings(), new URL(tb.url).hostname)));
      setBlockade((await getSettings()).blockade === true);
      if (tb) setCount(await blockedCount(tb.id));
      setStatusState(await getStatus());
    })();
    const listener = (changes: Record<string, chrome.storage.StorageChange>) => {
      const c = changes[KEYS.reconciler];
      if (c) setStatusState(c.newValue as ReconcilerStatus);
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }, []);

  /**
   * Writes a change, then waits for the reconciler (DESIGN.md section 12) so
   * that "Reload page to apply" is offered only once the rules are in place.
   * A run that ended in an error (or no answer) offers no reload; a list
   * refused for its budget does not count, it is reported separately.
   */
  const apply = async (write: () => Promise<void>) => {
    setApplying(true);
    setApplyFailed(false);
    try {
      await write();
      const s = (await chrome.runtime.sendMessage({ type: 'reconcile' }).catch(() => undefined)) as ReconcilerStatus | undefined;
      if (s) setStatusState(s);
      const applied = !!s && !s.error;
      setChanged(applied);
      setApplyFailed(!applied);
    } finally {
      setApplying(false);
    }
  };

  /** "Pause on this tab" (section 11): nothing blocked in this tab until it closes or is resumed. */
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (tab) void chrome.storage.local.get(PAUSED_KEY).then((g) => setPaused(((g[PAUSED_KEY] as number[] | undefined) ?? []).includes(tab.id)));
  }, [tab]);
  const togglePause = () =>
    apply(async () => {
      if (!tab) return;
      const cur = ((await chrome.storage.local.get(PAUSED_KEY))[PAUSED_KEY] as number[] | undefined) ?? [];
      await chrome.storage.local.set({ [PAUSED_KEY]: paused ? cur.filter((x) => x !== tab.id) : [...new Set([...cur, tab.id])] });
      setPaused(!paused);
    });

  const toggle = () =>
    apply(async () => {
      if (!site) return;
      await setSite(site, on ? { network: false } : null);
      setOn(!on);
      setMode(on ? 'off' : modeOf(switchesFor(await getSites(), await getSettings(), new URL(tab!.url!).hostname)));
    });

  /** The mode slider (DESIGN.md section 8): a preset of the site's switches. */
  const chooseMode = (m: Mode) =>
    apply(async () => {
      if (!site) return;
      await setSite(site, entryForMode(await getSettings(), m));
      setMode(m);
      setOn(m !== 'off');
    });

  const toggleBlockade = () =>
    apply(async () => {
      const next = !blockade;
      await updateSettings({ blockade: next });
      setBlockade(next);
    });

  const problem = status && (!!status.error || status.refused.length > 0);
  const [toolError, setToolError] = useState<string | undefined>();

  /** Starts a page tool in the tab (DESIGN.md section 19.5) and closes the popup. */
  const startTool = async (tool: 'picker' | 'zapper' | 'reveal') => {
    if (!tab) return;
    setToolError(undefined);
    const r = (await chrome.runtime.sendMessage({ type: 'tool.start', tool, tabId: tab.id }).catch((e: unknown) => ({ ok: false, reason: String(e) }))) as { ok: boolean; reason?: string } | undefined;
    if (r?.ok) window.close();
    else setToolError(r?.reason ?? '');
  };

  return (
    <main>
      <header>
        <h1 class="brand">
          <img src="../../icons/logo.svg" alt="" width="24" height="24" />
          HormuzBlocker
        </h1>
        <span>
          <button type="button" class="link" data-testid="open-logger" onClick={() => void openLogger(tab?.id).then(() => window.close())}>
            {t('popupLogger')}
          </button>
          {tab && site && (
            <button type="button" class="link" data-testid="open-doctor" title={t('popupDoctorHelp')} onClick={() => void openDoctor(tab.id).then(() => window.close())}>
              {t('popupDoctor')}
            </button>
          )}
          <button type="button" class="link" onClick={() => chrome.runtime.openOptionsPage()}>
            {t('popupDashboard')}
          </button>
        </span>
      </header>
      {!site ? (
        <p class="muted">{t('popupNoPage')}</p>
      ) : (
        <>
          <p class={`state ${on ? 'on' : 'off'}`} data-testid="state">
            {on ? t('popupBlockingOn', site) : t('popupBlockingOff', site)}
          </p>
          <div class="actions">
            <button type="button" class="primary" data-testid="toggle" disabled={applying} onClick={() => void toggle()}>
              {on ? t('popupTurnOff') : t('popupTurnOn')}
            </button>
            <button type="button" data-testid="pause-tab" aria-pressed={paused} title={t('popupPauseHelp')} disabled={applying} onClick={() => void togglePause()}>
              {paused ? t('popupResumeTab') : t('popupPauseTab')}
            </button>
          </div>
          <div class="mode">
            <label for="mode">{t('popupMode', mode ? t(`mode_${mode}`) : t('modeCustom'))}</label>
            <input
              id="mode"
              type="range"
              min="0"
              max="3"
              step="1"
              data-testid="mode"
              disabled={applying}
              value={String(MODES.indexOf(mode ?? 'standard'))}
              onChange={(e) => void chooseMode(MODES[Number((e.target as HTMLInputElement).value)]!)}
            />
            <div class="ticks muted">
              {MODES.map((m) => (
                <span key={m}>{t(`mode_${m}`)}</span>
              ))}
            </div>
            <p class="help muted" data-testid="mode-help">
              {mode ? t(`modeHelp_${mode}`) : t('modeHelpCustom')}
            </p>
          </div>
        </>
      )}
      <section class={`blockade ${blockade ? 'on' : ''}`}>
        <label>
          <input type="checkbox" data-testid="blockade" checked={blockade} disabled={applying} onChange={() => void toggleBlockade()} />
          <span>
            <strong>{t('blockadeName')}</strong> <span class="muted">{t('blockadeShort')}</span>
          </span>
        </label>
        <p class="help muted" data-testid="blockade-help">
          {blockade ? t('blockadeHelpOn') : t('blockadeHelpOff')}
        </p>
      </section>
      <section class="tools" data-testid="tools">
        <button type="button" data-testid="tool-picker" disabled={!site} title={site ? undefined : t('popupToolsUnavailable')} onClick={() => void startTool('picker')}>
          {t('popupToolPick')}
        </button>
        <button type="button" data-testid="tool-zapper" disabled={!site} title={site ? undefined : t('popupToolsUnavailable')} onClick={() => void startTool('zapper')}>
          {t('popupToolZap')}
        </button>
        <button type="button" data-testid="tool-reveal" disabled={!site} title={site ? undefined : t('popupToolsUnavailable')} onClick={() => void startTool('reveal')}>
          {t('popupToolReveal')}
        </button>
      </section>
      {!site && <p class="muted" data-testid="tools-unavailable">{t('popupToolsUnavailable')}</p>}
      {toolError !== undefined && (
        <p class="error" role="alert" data-testid="tool-error">
          {t('popupToolFailed', toolError)}
        </p>
      )}
      {tab?.url && site && <SiteRules host={new URL(tab.url).hostname} apply={apply} busy={applying} />}
      {tab?.url && site && (
        <>
          <button type="button" class="link" data-testid="fw-advanced" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
            {t('fwAdvanced')}
          </button>
          {advanced && <FirewallMatrix tabId={tab.id} pageHost={new URL(tab.url).hostname} apply={apply} busy={applying} />}
        </>
      )}
      {changed && !applying && tab && site && (
        <button type="button" class="reload" data-testid="reload" onClick={() => void chrome.tabs.reload(tab.id).then(() => window.close())}>
          {t('popupReload')}
        </button>
      )}
      {applyFailed && (
        <p class="error" role="alert" data-testid="apply-failed">
          {t('popupApplyFailed')}
        </p>
      )}
      {site && count !== undefined && <p class="count muted">{t('popupBlockedCount', num(count))}</p>}
      {problem && <p class="error">{status.error ? t('statusError', status.error) : t('popupStatusProblem')}</p>}
    </main>
  );
}

const root = document.getElementById('app');
if (root) render(<Popup />, root);
