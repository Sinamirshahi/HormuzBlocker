import { getManaged, managedSettings } from '../../shared/managed.ts';
import { render } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { checkStaticBudget, STATIC_REGEX_LIMIT } from '../../shared/budgets.ts';
import { normalizeSiteKey } from '../../shared/hostname.ts';
import { loadRulesetIndex, manifestRulesets, rulesetCost, type RulesetIndex } from '../../shared/rulesets.ts';
import { getListsStatus, getSettings, getSites, getStatus, setSite, updateSettings, type ReconcilerStatus, type Settings, type Sites } from '../../shared/storage.ts';
import { DEFAULT_MODES, defaultMode, modeOf, switchesFor } from '../../shared/modes.ts';
import { desiredRulesets } from '../../sw/desired.ts';
import { num, t } from '../i18n.ts';
import { MyFilters } from './filters.tsx';
import { FirewallTab } from './firewall.tsx';
import { ToolsTab } from './tools.tsx';
import { PrivacyTab } from './privacy.tsx';
import { ProfilesTab } from './profiles.tsx';
import { BackupTab } from './backup.tsx';
import { Welcome } from './welcome.tsx';
import { ListUpdates, needsAttention } from './updates.tsx';
import { Subscriptions } from './subscriptions.tsx';

type Tab = 'welcome' | 'lists' | 'filters' | 'firewall' | 'sites' | 'privacy' | 'profiles' | 'tools' | 'backup' | 'about';

function useStorageVersion(): number {
  const [v, setV] = useState(0);
  useEffect(() => {
    const l = () => setV((x) => x + 1);
    chrome.storage.onChanged.addListener(l);
    return () => chrome.storage.onChanged.removeListener(l);
  }, []);
  return v;
}

function Lists({ index, status, version }: { index: RulesetIndex; status: ReconcilerStatus | undefined; version: number }) {
  const [wanted, setWanted] = useState<string[]>([]);
  const [enabled, setEnabled] = useState<string[]>([]);
  const [available, setAvailable] = useState(0);
  const [message, setMessage] = useState<string | undefined>();
  const [managed, setManaged] = useState(false);

  const refresh = useCallback(async () => {
    const m = await getManaged();
    setManaged(Array.isArray(m.enabledRulesets));
    setWanted(desiredRulesets(managedSettings(await getSettings(), m), manifestRulesets()));
    setEnabled(await chrome.declarativeNetRequest.getEnabledRulesets());
    setAvailable(await chrome.declarativeNetRequest.getAvailableStaticRuleCount());
  }, []);
  useEffect(() => void refresh(), [refresh, version]);

  const declared = manifestRulesets();
  const used = enabled.reduce((n, id) => n + rulesetCost(index, id).rules, 0);
  const regexUsed = enabled.reduce((n, id) => n + rulesetCost(index, id).regexRules, 0);

  const toggle = async (id: string, on: boolean) => {
    setMessage(undefined);
    const next = on ? [...wanted, id] : wanted.filter((x) => x !== id);
    if (on) {
      const check = checkStaticBudget(next.map((x) => rulesetCost(index, x)), enabled, available);
      if (!check.ok) {
        setMessage(t('refused', check.reason ?? ''));
        return;
      }
    }
    await updateSettings({ enabledRulesets: next });
    setWanted(next);
  };

  return (
    <section>
      <ListUpdates index={index} version={version} />
      <p class="muted">{t('listsIntro')}</p>
      <div class="budget" data-testid="budget">
        <span>{t('budgetRules', num(used), num(available))}</span>
        <div class="bar">
          <span style={{ width: `${Math.min(100, (used / Math.max(1, used + available)) * 100)}%` }} />
        </div>
        <span>{t('budgetRegex', num(regexUsed), num(STATIC_REGEX_LIMIT))}</span>
        <div class="bar">
          <span style={{ width: `${Math.min(100, (regexUsed / STATIC_REGEX_LIMIT) * 100)}%` }} />
        </div>
      </div>
      {message && (
        <p class="error" role="alert" data-testid="refused">
          {message}
        </p>
      )}
      {status?.refused.map((r) => (
        <p class="error" key={r.ids.join()}>
          {t('refused', r.reason)}
        </p>
      ))}
      {status?.error && <p class="error">{t('statusError', status.error)}</p>}
      {managed && (
        <p class="banner" data-testid="managed-lists">
          {t('managedLists')}
        </p>
      )}
      {GROUPS.map((group) => {
        const ids = declared.map((d) => d.id).filter((id) => (index.rulesets.find((r) => r.id === id)?.group ?? 'default') === group);
        if (!ids.length) return null;
        return (
          <div class="group" key={group} data-group={group}>
            <h2>{t(`group_${group}`)}</h2>
            {ids.map((id) => {
        const info = index.rulesets.find((r) => r.id === id);
        return (
          <div class="ruleset" key={id} data-ruleset={id}>
            <input id={`rs-${id}`} type="checkbox" checked={wanted.includes(id)} disabled={managed} onChange={(e) => void toggle(id, (e.target as HTMLInputElement).checked)} />
            <label for={`rs-${id}`}>
              <h3>{info?.title ?? id}</h3>
              {info?.description && <p class="muted">{info.description}</p>}
              {info?.languages?.length ? <p class="muted">{t('rulesetLanguages', info.languages.join(', '))}</p> : null}
              {info && <p class="muted">{t('rulesetCounts', num(info.rules), num(info.regexRules), num(info.dropped))}</p>}
              {info && (info.cosmeticFilters || info.scriptletFilters) ? <p class="muted">{t('rulesetContent', num(info.cosmeticFilters), num(info.scriptletFilters))}</p> : null}
              {info?.genericCosmeticFilters ? <p class="muted">{t('rulesetGeneric', num(info.genericCosmeticFilters))}</p> : null}
              {info?.lists && (
                <p class="sources muted">
                  {t('rulesetSources')}:{' '}
                  {info.lists.map((l, i) => (
                    <span key={l.id}>
                      {i > 0 && ', '}
                      {l.homepage ? (
                        <a href={l.homepage} target="_blank" rel="noreferrer">
                          {l.title}
                        </a>
                      ) : (
                        l.title
                      )}
                    </span>
                  ))}
                </p>
              )}
            </label>
          </div>
        );
            })}
          </div>
        );
      })}
      <Subscriptions version={version} />
    </section>
  );
}

const GROUPS = ['default', 'privacy', 'annoyances', 'regions'] as const;
// Subscribed lists and the planner follow the bundled groups in the Lists tab.

function SitesTab({ version }: { version: number }) {
  const [sites, setSites] = useState<Sites>({});
  const [settings, setSettingsState] = useState<Settings>({ schemaVersion: 1 });
  const [input, setInput] = useState('');
  const [error, setError] = useState(false);
  useEffect(() => void getSites().then(setSites), [version]);
  useEffect(() => void getSettings().then(setSettingsState), [version]);

  const off = Object.keys(sites)
    .filter((k) => sites[k]?.network === false)
    .sort();
  const custom = Object.keys(sites)
    .filter((k) => sites[k]?.network !== false)
    .sort();

  const add = async (e: Event) => {
    e.preventDefault();
    const key = normalizeSiteKey(input);
    if (!key) {
      setError(true);
      return;
    }
    setError(false);
    setInput('');
    await setSite(key, { network: false });
  };

  return (
    <section class="sites">
      <p class="muted">{off.length ? t('sitesIntro') : t('sitesEmpty')}</p>
      <ul>
        {off.map((k) => (
          <li key={k} data-site={k}>
            <span>{k}</span>
            <button type="button" onClick={() => void setSite(k, null)}>
              {t('sitesTurnOn')}
            </button>
          </li>
        ))}
        {custom.map((k) => {
          const m = modeOf(switchesFor(sites, settings, k));
          return (
            <li key={k} data-site-mode={k}>
              <span>
                {k}: {m ? t(`mode_${m}`) : t('modeCustom')}
              </span>
              <button type="button" onClick={() => void setSite(k, null)}>
                {t('sitesReset')}
              </button>
            </li>
          );
        })}
      </ul>
      <form class="add" onSubmit={add}>
        <label for="add-site">{t('sitesAddLabel')}</label>
        <input id="add-site" type="text" value={input} onInput={(e) => setInput((e.target as HTMLInputElement).value)} placeholder="example.com" />
        <button type="submit">{t('sitesAdd')}</button>
      </form>
      {error && <p class="error">{t('sitesInvalid')}</p>}
      <h2>{t('settingsTitle')}</h2>
      <label class="setting">
        <span>{t('settingsDefaultMode')}</span>{' '}
        <select data-testid="default-mode" value={defaultMode(settings)} onChange={(e) => {
            const v = (e.target as HTMLSelectElement).value as 'basic' | 'standard' | 'complete';
            setSettingsState({ ...settings, mode: v });
            void updateSettings({ mode: v });
          }}>
          {DEFAULT_MODES.map((m) => (
            <option key={m} value={m}>
              {t(`mode_${m}`)}
            </option>
          ))}
        </select>
      </label>
      <p class="muted">{t(`modeHelp_${defaultMode(settings)}`)}</p>
      <label class="setting">
        <input type="checkbox" data-testid="strict-blocking" checked={settings.strictBlocking !== false} onChange={(e) => {
            const v = (e.target as HTMLInputElement).checked;
            setSettingsState({ ...settings, strictBlocking: v });
            void updateSettings({ strictBlocking: v });
          }} />
        <span>{t('settingsStrict')}</span>
      </label>
      {(settings.strictExempt ?? []).length > 0 && (
        <div data-testid="strict-exempt-list">
          <p class="muted">{t('settingsExempt')}</p>
          <ul>
            {(settings.strictExempt ?? []).map((h) => (
              <li key={h}>
                <span>{h}</span>{' '}
                <button type="button" onClick={() => void updateSettings({ strictExempt: (settings.strictExempt ?? []).filter((x) => x !== h) })}>
                  {t('settingsExemptRemove')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function About({ index }: { index: RulesetIndex }) {
  const { version } = chrome.runtime.getManifest();
  const lists = index.rulesets.flatMap((r) => r.lists ?? []);
  return (
    <section>
      <p>{t('aboutVersion', version)}</p>
      <p>{t('aboutLicence')}</p>
      {index.generatedAt && <p class="muted">{t('aboutBuilt', new Date(index.generatedAt).toLocaleString())}</p>}
      <h2>{t('aboutLists')}</h2>
      <ul>
        {lists.map((l) => (
          <li key={l.id}>
            {l.title}: {l.attribution} ({t('aboutLicenceOf', l.licence ?? '?')})
          </li>
        ))}
      </ul>
      {index.redirectResources && <p class="muted">{t('aboutResources', index.redirectResources.commit.slice(0, 12))}</p>}
    </section>
  );
}

/**
 * Shown while Full Blockade is on, so stripped-down pages have an
 * explanation; after turning it off here, says that open pages need a reload.
 */
function BlockadeBanner({ version }: { version: number }) {
  const [on, setOn] = useState(false);
  const [result, setResult] = useState<'off' | 'failed' | undefined>();
  useEffect(() => void getSettings().then((s) => setOn(s.blockade === true)), [version]);
  const turnOff = async () => {
    setResult(undefined);
    await updateSettings({ blockade: false });
    const s = (await chrome.runtime.sendMessage({ type: 'reconcile' }).catch(() => undefined)) as ReconcilerStatus | undefined;
    setResult(s && !s.error ? 'off' : 'failed');
  };
  if (result === 'failed') {
    return (
      <div class="banner blockade" role="alert" data-testid="blockade-off-failed">
        <p>{t('dashBlockadeOffFailed')}</p>
      </div>
    );
  }
  if (!on) {
    return result === 'off' ? (
      <div class="banner" role="status" data-testid="blockade-off-notice">
        <p>{t('dashBlockadeTurnedOff')}</p>
      </div>
    ) : null;
  }
  return (
    <div class="banner blockade" role="status" data-testid="blockade-banner">
      <p>{t('dashBlockadeOn')}</p>
      <button type="button" onClick={() => void turnOff()}>
        {t('dashBlockadeTurnOff')}
      </button>
    </div>
  );
}

function Dashboard() {
  // #tools?url=… opens the URL tester with a request from the logger.
  const initial = (location.hash.slice(1).split('?')[0] as Tab) || 'lists';
  const [tab, setTab] = useState<Tab>(['welcome', 'lists', 'filters', 'firewall', 'sites', 'privacy', 'profiles', 'tools', 'backup', 'about'].includes(initial) ? initial : 'lists');
  const [index, setIndex] = useState<RulesetIndex>({ rulesets: [] });
  const [status, setStatus] = useState<ReconcilerStatus | undefined>();
  const [attention, setAttention] = useState(false);
  const version = useStorageVersion();
  useEffect(() => {
    void (async () => setAttention(needsAttention(await getListsStatus(), (await getSettings()).listUpdates !== 'manual')))();
  }, [version]);

  useEffect(() => void loadRulesetIndex().then(setIndex), []);
  useEffect(() => void getStatus().then(setStatus), [version]);
  useEffect(() => {
    if (location.hash.slice(1).split('?')[0] !== tab) location.hash = tab;
  }, [tab]);

  const tabs: [Tab, string][] = [
    ['lists', attention ? `${t('tabLists')} •` : t('tabLists')],
    ['filters', t('tabFilters')],
    ['firewall', t('tabFirewall')],
    ['sites', t('tabSites')],
    ['privacy', t('tabPrivacy')],
    ['profiles', t('tabProfiles')],
    ['tools', t('tabTools')],
    ['backup', t('tabBackup')],
    ['about', t('tabAbout')],
  ];
  return (
    <div class="page">
      <h1 class="brand">
        <img src="../../icons/logo.svg" alt="" width="32" height="32" />
        {t('dashTitle')}
      </h1>
      <BlockadeBanner version={version} />
      <nav role="tablist">
        {tabs.map(([id, label]) => (
          <button type="button" role="tab" key={id} aria-selected={tab === id} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </nav>
      {tab === 'welcome' && <Welcome index={index} onDone={() => setTab('lists')} />}
      {tab === 'lists' && <Lists index={index} status={status} version={version} />}
      {tab === 'filters' && <MyFilters version={version} />}
      {tab === 'firewall' && <FirewallTab version={version} />}
      {tab === 'sites' && <SitesTab version={version} />}
      {tab === 'privacy' && <PrivacyTab version={version} />}
      {tab === 'profiles' && <ProfilesTab version={version} />}
      {tab === 'tools' && <ToolsTab version={version} />}
      {tab === 'backup' && <BackupTab />}
      {tab === 'about' && <About index={index} />}
    </div>
  );
}

const root = document.getElementById('app');
if (root) render(<Dashboard />, root);
