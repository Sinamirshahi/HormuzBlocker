// The welcome panel (DESIGN.md section 20): opened once after install. Says
// which lists are on and why, asks one question (cookie notices), and shows
// two tips. Nothing changes unless the user answers.

import { useEffect, useState } from 'preact/hooks';
import { checkStaticBudget } from '../../shared/budgets.ts';
import { manifestRulesets, rulesetCost, type RulesetIndex } from '../../shared/rulesets.ts';
import { getSettings, updateSettings } from '../../shared/storage.ts';
import { desiredRulesets } from '../../sw/desired.ts';
import { FIRST_RUN_KEY, type FirstRun } from '../../sw/firstRun.ts';
import { t } from '../i18n.ts';

const languageName = (code: string): string => {
  try {
    return new Intl.DisplayNames([chrome.i18n.getUILanguage()], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
};

export function Welcome({ index, onDone }: { index: RulesetIndex; onDone: () => void }) {
  const [first, setFirst] = useState<FirstRun | undefined>();
  const [enabled, setEnabled] = useState<string[]>([]);
  const [answer, setAnswer] = useState<{ ok: boolean; text: string } | undefined>();

  useEffect(() => {
    void (async () => {
      setFirst((await chrome.storage.local.get(FIRST_RUN_KEY))[FIRST_RUN_KEY] as FirstRun | undefined);
      setEnabled(desiredRulesets(await getSettings(), manifestRulesets()));
    })();
  }, []);

  const title = (id: string) => index.rulesets.find((r) => r.id === id)?.title ?? id;
  const cookies = index.rulesets.filter((r) => r.role === 'cookies' && manifestRulesets().some((m) => m.id === r.id)).map((r) => r.id);
  const regional = new Map((first?.enabled ?? []).map((e) => [e.id, e.language]));

  const enableCookies = async () => {
    if (!cookies.length) return;
    const wanted = [...new Set([...enabled, ...cookies])];
    const check = checkStaticBudget(
      wanted.map((id) => rulesetCost(index, id)),
      await chrome.declarativeNetRequest.getEnabledRulesets(),
      await chrome.declarativeNetRequest.getAvailableStaticRuleCount(),
    );
    if (!check.ok) {
      setAnswer({ ok: false, text: t('refused', check.reason ?? '') });
      return;
    }
    await updateSettings({ enabledRulesets: wanted.sort() });
    setEnabled(wanted);
    setAnswer({ ok: true, text: t('welcomeCookiesOn') });
  };

  const done = async () => {
    if (first) await chrome.storage.local.set({ [FIRST_RUN_KEY]: { ...first, welcomed: true } });
    onDone();
  };

  return (
    <section class="welcome" data-testid="welcome">
      <h2>{t('welcomeTitle')}</h2>
      <p>{t('welcomeOn')}</p>
      <ul data-testid="welcome-lists">
        {enabled.map((id) => (
          <li key={id} data-ruleset-on={id}>
            {title(id)}
            {regional.has(id) ? <span class="muted"> {t('welcomeBecause', languageName(regional.get(id)!))}</span> : null}
          </li>
        ))}
      </ul>
      {(first?.refused ?? []).map((r) => (
        <p class="muted" key={r.id} data-testid="welcome-refused">
          {t('welcomeRefused', title(r.id), r.reason)}
        </p>
      ))}
      {cookies.length > 0 && !cookies.every((id) => enabled.includes(id)) && !answer && (
        <div class="question">
          <p>{t('welcomeCookiesQuestion')}</p>
          <button type="button" class="primary" data-testid="welcome-cookies-yes" onClick={() => void enableCookies()}>
            {t('welcomeYes')}
          </button>{' '}
          <button type="button" data-testid="welcome-cookies-no" onClick={() => setAnswer({ ok: true, text: t('welcomeCookiesOff') })}>
            {t('welcomeNo')}
          </button>
        </div>
      )}
      {answer && (
        <p class={answer.ok ? 'ok' : 'error'} data-testid="welcome-answer">
          {answer.text}
        </p>
      )}
      <h3>{t('welcomeTipsTitle')}</h3>
      <ul>
        <li>{t('welcomeTipPin')}</li>
        <li>{t('welcomeTipBlock')}</li>
      </ul>
      <button type="button" data-testid="welcome-done" onClick={() => void done()}>
        {t('welcomeDone')}
      </button>
    </section>
  );
}
