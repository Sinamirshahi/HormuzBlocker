// Lists tab, "List updates" (DESIGN.md section 21.6): the automatic switch,
// Update now, and one line per bundled ruleset saying which version is in
// force and what went wrong, with "Use the bundled version" as the way back.

import { useEffect, useState } from 'preact/hooks';
import type { RulesetIndex } from '../../shared/rulesets.ts';
import {
  getFetchMeta,
  getListsState,
  getListsStatus,
  getSettings,
  KEYS,
  updateListsState,
  updateSettings,
  type FetchMeta,
  type ListsStateEntry,
  type RulesetUpdateStatus,
} from '../../shared/storage.ts';
import { num, t } from '../i18n.ts';

const STALE = 14 * 86_400_000;

const when = (ms: number | undefined) => (ms ? new Date(ms).toLocaleString(chrome.i18n.getUILanguage(), { dateStyle: 'medium', timeStyle: 'short' }) : '');

/** True if the Lists tab needs the user's attention (a dot on its label). */
export function needsAttention(status: Record<string, RulesetUpdateStatus>, auto: boolean, now = Date.now()): boolean {
  return Object.values(status).some((s) => s.state === 'error' || s.state === 'over-budget' || s.state === 'refused' || (auto && s.state !== 'frozen' && s.newest !== undefined && now - s.newest > STALE));
}

export function ListUpdates({ index, version }: { index: RulesetIndex; version: number }) {
  const [auto, setAuto] = useState(true);
  const [status, setStatus] = useState<Record<string, RulesetUpdateStatus>>({});
  const [state, setState] = useState<Record<string, ListsStateEntry>>({});
  const [meta, setMeta] = useState<Record<string, FetchMeta>>({});
  const [checked, setChecked] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | undefined>();

  useEffect(() => {
    void (async () => {
      setAuto((await getSettings()).listUpdates !== 'manual');
      setStatus(await getListsStatus());
      setState(await getListsState());
      setMeta(await getFetchMeta());
      setChecked((await chrome.storage.local.get(KEYS.listsChecked))[KEYS.listsChecked] as number | undefined);
    })();
  }, [version]);

  const updateNow = async () => {
    setBusy(true);
    setResult(undefined);
    try {
      const r = (await chrome.runtime.sendMessage({ type: 'lists.update', force: true }).catch((e: unknown) => ({ ok: false, error: String(e) }))) as
        | { ok: true; summary: { rulesets: Record<string, { result: string }> } }
        | { ok: false; error: string };
      if (!r?.ok) {
        setResult({ ok: false, text: t('updatesError', r?.error ?? '') });
        return;
      }
      const results = Object.values(r.summary.rulesets).map((x) => x.result);
      const changed = results.filter((x) => x === 'changed').length;
      const failed = results.filter((x) => x === 'error').length;
      setResult({ ok: failed === 0, text: t('updatesResult', num(changed), num(results.length - changed - failed), num(failed)) });
    } finally {
      setBusy(false);
    }
  };

  const bundledDate = (id: string) => {
    const dates = (index.rulesets.find((r) => r.id === id)?.lists ?? []).map((l) => l.fetchedAt).filter((d): d is string => !!d);
    return dates.length ? when(Date.parse(dates.sort()[0]!)) : '';
  };

  const line = (id: string, s: RulesetUpdateStatus | undefined): string => {
    switch (s?.state) {
      case 'updated': {
        const c = s.counts!;
        return t('updatesUpdated', when(s.newest), num(c.added), num(c.disabled), num(c.hideAdded), num(c.hideRemoved));
      }
      case 'refused':
        return t('updatesRefused', s.reason ?? '');
      case 'over-budget':
        return t('updatesOverBudget');
      case 'error':
        return t('updatesError', s.reason ?? '');
      case 'frozen':
        return t('updatesFrozen');
      default:
        return t('updatesBundled', bundledDate(id));
    }
  };

  const rulesets = Object.keys(status).length ? Object.keys(status) : [];
  const now = Date.now();

  return (
    <section class="updates" data-testid="updates">
      <h2>{t('updatesTitle')}</h2>
      <div class="row">
        <label class="setting">
          <input type="checkbox" data-testid="updates-auto" checked={auto} onChange={(e) => {
              const v = (e.target as HTMLInputElement).checked;
              setAuto(v);
              void updateSettings({ listUpdates: v ? 'auto' : 'manual' });
            }} />
          <span>{t('updatesAuto')}</span>
        </label>
        <button type="button" class="primary" data-testid="updates-now" disabled={busy} onClick={() => void updateNow()}>
          {busy ? t('updatesChecking') : t('updatesNow')}
        </button>
      </div>
      <p class="muted" data-testid="updates-checked">
        {checked ? t('updatesLastChecked', when(checked)) : t('updatesNever')}
      </p>
      {result && (
        <p class={result.ok ? 'ok' : 'error'} role={result.ok ? 'status' : 'alert'} data-testid="updates-result">
          {result.text}
        </p>
      )}
      <ul class="update-lines">
        {rulesets.map((id) => {
          const s = status[id];
          const info = index.rulesets.find((r) => r.id === id);
          const files = (info?.lists ?? []).flatMap((l) => l.files?.map((f) => f.url) ?? l.urls ?? []);
          const failed = files.map((u) => [u, meta[u]] as const).filter(([, m]) => m?.error);
          const stale = auto && s?.state !== 'frozen' && s?.newest !== undefined && now - s.newest > STALE;
          return (
            <li key={id} data-update-ruleset={id} data-state={s?.state}>
              <strong>{info?.title ?? id}</strong>
              <p class={s?.state === 'error' || s?.state === 'over-budget' || s?.state === 'refused' ? 'error' : 'muted'} data-testid="update-line">
                {line(id, s)}
              </p>
              {s?.scriptlets === 'updated' && <p class="muted">{t('updatesScriptletsUpdated')}</p>}
              {s?.scriptlets === 'needs-user-scripts' && (
                <p class="muted" data-testid="update-needs-user-scripts">
                  {t('updatesScriptletsNeedUserScripts')}{' '}
                  <button type="button" class="link" onClick={() => void chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })}>
                    {t('updatesOpenExtensionPage')}
                  </button>
                </p>
              )}
              {failed.map(([u, m]) => (
                <p class="error" key={u} data-testid="update-download-failed">
                  {t('updatesDownloadFailed', `${u}: ${m!.error}`, when(m!.checkedAt))}
                </p>
              ))}
              {stale && <p class="error">{t('updatesStale')}</p>}
              <label class="setting">
                <input
                  type="checkbox"
                  data-testid="update-use-bundled"
                  checked={!!state[id]?.frozen}
                  onChange={(e) => {
                    const frozen = (e.target as HTMLInputElement).checked;
                    const next = (cur: ListsStateEntry | undefined): ListsStateEntry => ({ build: cur?.build ?? index.generatedAt ?? 'unknown', ...(cur?.texts ? { texts: cur.texts } : {}), ...(frozen ? { frozen: true } : {}) });
                    // Shown at once; storage follows (a controlled checkbox would otherwise flip back until it does).
                    setState((all) => ({ ...all, [id]: next(all[id]) }));
                    void updateListsState(id, next);
                  }}
                />
                <span>{t('updatesUseBundled')}</span>
              </label>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
