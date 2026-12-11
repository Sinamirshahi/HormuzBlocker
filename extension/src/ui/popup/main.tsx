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
import { HelpDot, Tip } from '../components/tip.tsx';
import { IconEye, IconList, IconPause, IconPlay, IconPower, IconPulse, IconSliders, IconTarget, IconZap } from '../components/icons.tsx';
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

  const tool = (id: 'picker' | 'zapper' | 'reveal', testid: string, icon: preact.ComponentChildren, label: string, tip: string, align: 'start' | 'center' | 'end') => (
    <Tip text={site ? tip : t('popupToolsUnavailable')} align={align} block>
      <button type="button" class="tile" data-testid={testid} disabled={!site} aria-description={tip} onClick={() => void startTool(id)}>
        {icon}
        <span>{label}</span>
      </button>
    </Tip>
  );

  return (
    <main>
      <header>
        <h1 class="brand">
          <img src="../../icons/logo.svg" alt="" width="26" height="26" />
          HormuzBlocker
        </h1>
        <nav class="icons" aria-label={t('popupNav')}>
          <Tip text={t('tipLogger')} align="end">
            <button type="button" class="icon-button" data-testid="open-logger" aria-label={t('popupLogger')} aria-description={t('tipLogger')} onClick={() => void openLogger(tab?.id).then(() => window.close())}>
              <IconList />
            </button>
          </Tip>
          {tab && site && (
            <Tip text={t('popupDoctorHelp')} align="end">
              <button type="button" class="icon-button" data-testid="open-doctor" aria-label={t('popupDoctor')} aria-description={t('popupDoctorHelp')} onClick={() => void openDoctor(tab.id).then(() => window.close())}>
                <IconPulse />
              </button>
            </Tip>
          )}
          <Tip text={t('tipDashboard')} align="end">
            <button type="button" class="icon-button" data-testid="open-dashboard" aria-label={t('popupDashboard')} aria-description={t('tipDashboard')} onClick={() => chrome.runtime.openOptionsPage()}>
              <IconSliders />
            </button>
          </Tip>
        </nav>
      </header>

      {!site ? (
        <section class="card">
          <p class="muted">{t('popupNoPage')}</p>
        </section>
      ) : (
        <>
          <section class="card site-card">
            <p class={`state ${on ? 'on' : 'off'}${paused ? ' paused' : ''}`} data-testid="state">
              {on ? t('popupBlockingOn', site) : t('popupBlockingOff', site)}
            </p>
            {count !== undefined && (
              <Tip text={t('tipCount')} align="start">
                <span class="count muted" aria-description={t('tipCount')}>
                  {t('popupBlockedCount', num(count))}
                </span>
              </Tip>
            )}
            {paused && <p class="paused-note">{t('popupPausedNote')}</p>}
            <div class="actions">
              <Tip text={on ? t('tipTurnOff') : t('tipTurnOn')} align="start" block>
                <button type="button" class={on ? 'secondary' : 'primary'} data-testid="toggle" disabled={applying} aria-description={on ? t('tipTurnOff') : t('tipTurnOn')} onClick={() => void toggle()}>
                  <IconPower />
                  <span>{on ? t('popupTurnOff') : t('popupTurnOn')}</span>
                </button>
              </Tip>
              <Tip text={t('popupPauseHelp')} align="end" block>
                <button type="button" class="secondary" data-testid="pause-tab" aria-pressed={paused} aria-description={t('popupPauseHelp')} disabled={applying} onClick={() => void togglePause()}>
                  {paused ? <IconPlay /> : <IconPause />}
                  <span>{paused ? t('popupResumeTab') : t('popupPauseTab')}</span>
                </button>
              </Tip>
            </div>
          </section>

          <section class="card mode">
            <div class="section-head">
              <label for="mode">{t('popupMode', mode ? t(`mode_${mode}`) : t('modeCustom'))}</label>
              <HelpDot text={t('tipMode')} label={t('tipWhatIsThis')} />
            </div>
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
            <div class="ticks">
              {MODES.map((m) => (
                <span key={m} class={m === mode ? 'current' : ''}>
                  {t(`mode_${m}`)}
                </span>
              ))}
            </div>
            <p class="help muted" data-testid="mode-help">
              {mode ? t(`modeHelp_${mode}`) : t('modeHelpCustom')}
            </p>
          </section>
        </>
      )}

      <section class="card">
        <div class="section-head">
          <h2>{t('popupToolsTitle')}</h2>
        </div>
        <div class="tools" data-testid="tools">
          {tool('picker', 'tool-picker', <IconTarget />, t('popupToolPick'), t('tipPicker'), 'start')}
          {tool('zapper', 'tool-zapper', <IconZap />, t('popupToolZap'), t('tipZapper'), 'center')}
          {tool('reveal', 'tool-reveal', <IconEye />, t('popupToolReveal'), t('tipReveal'), 'end')}
        </div>
        {!site && (
          <p class="muted small" data-testid="tools-unavailable">
            {t('popupToolsUnavailable')}
          </p>
        )}
        {toolError !== undefined && (
          <p class="error" role="alert" data-testid="tool-error">
            {t('popupToolFailed', toolError)}
          </p>
        )}
      </section>

      <section class={`card blockade ${blockade ? 'on' : ''}`}>
        <div class="section-head">
          <label class="switch-label">
            <input type="checkbox" class="switch" data-testid="blockade" checked={blockade} disabled={applying} onChange={() => void toggleBlockade()} />
            <span>
              <strong>{t('blockadeName')}</strong> <span class="muted">{t('blockadeShort')}</span>
            </span>
          </label>
          <HelpDot text={t('tipBlockade')} label={t('tipWhatIsThis')} place="above" />
        </div>
        <p class="help muted" data-testid="blockade-help">
          {blockade ? t('blockadeHelpOn') : t('blockadeHelpOff')}
        </p>
      </section>

      {tab?.url && site && (
        <section class="card more">
          <SiteRules host={new URL(tab.url).hostname} apply={apply} busy={applying} />
          <div class="disclosure-row">
            <button type="button" class="disclosure" data-testid="fw-advanced" aria-expanded={advanced} aria-description={t('tipFirewall')} onClick={() => setAdvanced(!advanced)}>
              {t('fwAdvanced')}
            </button>
            <HelpDot text={t('tipFirewall')} label={t('tipWhatIsThis')} place="above" />
          </div>
          {advanced && <FirewallMatrix tabId={tab.id} pageHost={new URL(tab.url).hostname} apply={apply} busy={applying} />}
        </section>
      )}

      {applyFailed && (
        <p class="error" role="alert" data-testid="apply-failed">
          {t('popupApplyFailed')}
        </p>
      )}
      {problem && <p class="error">{status.error ? t('statusError', status.error) : t('popupStatusProblem')}</p>}
      {changed && !applying && tab && site && (
        <div class="reload-bar">
          <button type="button" class="primary reload" data-testid="reload" onClick={() => void chrome.tabs.reload(tab.id).then(() => window.close())}>
            {t('popupReload')}
          </button>
        </div>
      )}
    </main>
  );
}

const root = document.getElementById('app');
if (root) render(<Popup />, root);
