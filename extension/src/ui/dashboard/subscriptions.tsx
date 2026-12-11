// Lists tab: subscribed lists and the rule budget planner (DESIGN.md sections
// 6, 12 and F4). Subscriptions are kept in the user's order, which decides
// which list is cut when the dynamic rule budget runs out.

import { useEffect, useState } from 'preact/hooks';
import { SUBSCRIPTION_LIMITS, UPDATE_LIMITS, USER_FILTER_LIMITS } from '../../shared/budgets.ts';
import { DYNAMIC, inRange } from '../../shared/ids.ts';
import { editSubscriptions, getSubscriptions, getSubscriptionsStatus, KEYS, withConfigLock, type Subscription, type SubscriptionStatus } from '../../shared/storage.ts';
import { num, t } from '../i18n.ts';

type Rule = chrome.declarativeNetRequest.Rule;

/** Adds a subscription in the first free slot. Returns why not, or '' when it was added. */
export async function addSubscription(url: string): Promise<string> {
  let refused = '';
  await editSubscriptions((cur) => {
    if (cur.some((s) => s.url === url)) {
      refused = t('subDuplicate');
      return cur;
    }
    const used = new Set(cur.map((s) => s.slot));
    const slot = [...Array(SUBSCRIPTION_LIMITS.SLOTS).keys()].find((k) => !used.has(k));
    if (slot === undefined) {
      refused = t('subFull', num(SUBSCRIPTION_LIMITS.SLOTS));
      return cur;
    }
    return [...cur, { url, slot, enabled: true, trusted: false, added: Date.now() }];
  });
  if (!refused) await chrome.runtime.sendMessage({ type: 'lists.update', force: false }).catch(() => undefined);
  return refused;
}

export function validUrl(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol === 'https:' || (__HZ_PROFILE__ === 'test' && u.protocol === 'http:')) return u.href;
  } catch {
    /* not a URL */
  }
  return null;
}

function Planner({ rules }: { rules: Rule[] }) {
  const owners: [string, { min: number; max: number }][] = [
    ['planSystem', DYNAMIC.SYSTEM],
    ['planSites', DYNAMIC.SITE_SWITCHES],
    ['planFirewall', DYNAMIC.FIREWALL],
    ['planUser', DYNAMIC.USER_FILTERS],
    ['planSubscriptions', DYNAMIC.SUBSCRIPTIONS],
    ['planUpdates', DYNAMIC.BUNDLED_UPDATES],
  ];
  const regex = rules.filter((r) => r.condition.regexFilter !== undefined).length;
  const unsafe = rules.filter((r) => r.action.type === 'redirect' || r.action.type === 'modifyHeaders').length;
  const bar = (used: number, of: number) => (
    <div class="bar">
      <span style={{ width: `${Math.min(100, (used / of) * 100)}%` }} />
    </div>
  );
  return (
    <div class="planner" data-testid="planner">
      <h3>{t('planTitle')}</h3>
      <p class="muted">{t('planIntro', num(USER_FILTER_LIMITS.RULES), num(UPDATE_LIMITS.RULES), num(SUBSCRIPTION_LIMITS.RULES))}</p>
      <span>{t('planRules', num(rules.length), num(30_000))}</span>
      {bar(rules.length, 30_000)}
      <ul class="owners">
        {owners.map(([key, range]) => (
          <li key={key}>
            {t(key)}: {num(rules.filter((r) => inRange(r.id, range)).length)}
          </li>
        ))}
      </ul>
      <span>{t('planRegex', num(regex), num(1_000))}</span>
      {bar(regex, 1_000)}
      <span>{t('planUnsafe', num(unsafe), num(5_000))}</span>
      {bar(unsafe, 5_000)}
    </div>
  );
}

export function Subscriptions({ version }: { version: number }) {
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [status, setStatus] = useState<Record<string, SubscriptionStatus>>({});
  const [rules, setRules] = useState<Rule[]>([]);
  const [input, setInput] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      setSubs(await getSubscriptions());
      setStatus(await getSubscriptionsStatus());
      setRules(await chrome.declarativeNetRequest.getDynamicRules());
    })();
  }, [version]);


  const add = async (e: Event) => {
    e.preventDefault();
    const url = validUrl(input);
    if (!url) {
      setMessage({ ok: false, text: t('subInvalid') });
      return;
    }
    setBusy(true);
    const refused = await addSubscription(url).finally(() => setBusy(false));
    if (refused) {
      setMessage({ ok: false, text: refused });
      return;
    }
    setInput('');
    setMessage({ ok: true, text: t('subAdded') });
  };

  // Shown at once; storage follows (a controlled checkbox would otherwise flip back until it does).
  const change = (url: string, fn: (s: Subscription) => Subscription | null) => {
    setSubs((cur) => cur.map((s) => (s.url === url ? fn(s) : s)).filter((s): s is Subscription => s !== null));
    return editSubscriptions((cur) => cur.map((s) => (s.url === url ? fn(s) : s)).filter((s): s is Subscription => s !== null));
  };

  const move = (i: number, d: -1 | 1) =>
    editSubscriptions((cur) => {
      const j = i + d;
      if (j < 0 || j >= cur.length) return cur;
      const next = [...cur];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });

  const remove = async (url: string) => {
    await change(url, () => null);
    await withConfigLock(async () => {
      const st = ((await chrome.storage.local.get(KEYS.subscriptionsState))[KEYS.subscriptionsState] as Record<string, unknown> | undefined) ?? {};
      delete st[url];
      await chrome.storage.local.set({ [KEYS.subscriptionsState]: st });
    });
  };

  return (
    <section class="subscriptions" data-testid="subscriptions">
      <h2>{t('subTitle')}</h2>
      <p class="muted">{t('subIntro')}</p>
      <form class="add" onSubmit={(e) => void add(e)}>
        <input type="url" data-testid="sub-url" placeholder="https://example.org/filters.txt" value={input} onInput={(e) => setInput((e.target as HTMLInputElement).value)} />
        <button type="submit" data-testid="sub-add" disabled={busy}>
          {t('subAdd')}
        </button>
      </form>
      {message && (
        <p class={message.ok ? 'ok' : 'error'} data-testid="sub-message">
          {message.text}
        </p>
      )}
      <ol class="subs">
        {subs.map((s, i) => {
          const st = status[s.url];
          const c = st?.counts;
          return (
            <li key={s.url} data-sub={s.url} data-state={st?.state}>
              <div class="row">
                <label>
                  <input type="checkbox" data-testid="sub-enabled" checked={s.enabled} onChange={(e) => {
                      const v = (e.target as HTMLInputElement).checked;
                      void change(s.url, (x) => ({ ...x, enabled: v }));
                    }} />
                  <strong>{st?.title ?? s.url}</strong>
                </label>
                <span class="buttons">
                  <button type="button" class="link" data-testid="sub-up" disabled={i === 0} onClick={() => void move(i, -1)}>
                    {t('subUp')}
                  </button>
                  <button type="button" class="link" data-testid="sub-down" disabled={i === subs.length - 1} onClick={() => void move(i, 1)}>
                    {t('subDown')}
                  </button>
                  <button type="button" class="link" data-testid="sub-remove" onClick={() => void remove(s.url)}>
                    {t('subRemove')}
                  </button>
                </span>
              </div>
              <p class="muted">{s.url}</p>
              {st?.state === 'waiting' && <p class="muted">{t('subWaiting')}</p>}
              {st?.state === 'error' && <p class="error">{t('updatesError', st.error ?? '')}</p>}
              {c && (
                <p class="muted" data-testid="sub-counts">
                  {t('subCounts', num(c.rules), num(c.networkIn), num(c.merged), num(c.cosmetic), num(c.scriptlets))}
                </p>
              )}
              {c && c.overBudget > 0 && (
                <p class="error" data-testid="sub-over-budget">
                  {t('subOverBudget', num(c.overBudget))}
                </p>
              )}
              {c?.cosmeticOverBudget && <p class="error">{t('subCosmeticOverBudget')}</p>}
              {st?.scriptlets === 'needs-user-scripts' && <p class="muted">{t('updatesScriptletsNeedUserScripts')}</p>}
              {st?.dropped && Object.keys(st.dropped).length > 0 && (
                <details data-testid="sub-dropped">
                  <summary>{t('subDropped', num(c?.dropped ?? 0))}</summary>
                  <ul>
                    {Object.entries(st.dropped)
                      .sort((a, b) => b[1] - a[1])
                      .map(([reason, n]) => (
                        <li key={reason} data-reason={reason}>
                          {reason}: {num(n)}
                        </li>
                      ))}
                  </ul>
                </details>
              )}
              <label class="setting">
                <input type="checkbox" data-testid="sub-trusted" checked={s.trusted} onChange={(e) => {
                    const v = (e.target as HTMLInputElement).checked;
                    void change(s.url, (x) => ({ ...x, trusted: v }));
                  }} />
                <span>{t('subTrusted')}</span>
              </label>
            </li>
          );
        })}
      </ol>
      <Planner rules={rules} />
    </section>
  );
}
