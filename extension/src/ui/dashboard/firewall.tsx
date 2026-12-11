// Dashboard tab "Firewall" (DESIGN.md sections 7 and 14): the permanent rules
// as text in uBlock Origin's syntax, the temporary ones with Save and Revert,
// and import of uBO's "My rules".

import { useEffect, useRef, useState } from 'preact/hooks';
import { getFirewall, revertTemporary, saveTemporary, setPermanent } from '../../shared/firewallStore.ts';
import { cellKey, formatRule, parseRules, type FwRule } from '../../sw/firewall/model.ts';
import { num, t } from '../i18n.ts';

export function FirewallTab({ version }: { version: number }) {
  const [text, setText] = useState('');
  const [stored, setStored] = useState('');
  const [temporary, setTemporary] = useState<FwRule[] | undefined>();
  const [permanent, setPermanentRules] = useState<FwRule[]>([]);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | undefined>();
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void (async () => {
      const f = await getFirewall();
      const s = f.permanent.map(formatRule).join('\n');
      setStored((prev) => {
        if (text === prev) setText(s);
        return s;
      });
      setPermanentRules(f.permanent);
      setTemporary(f.temporary);
    })();
  }, [version]);

  const apply = async () => {
    const { rules, skipped } = parseRules(text);
    await setPermanent(rules);
    const s = rules.map(formatRule).join('\n');
    setStored(s);
    setText(s);
    const r = (await chrome.runtime.sendMessage({ type: 'reconcile' }).catch(() => undefined)) as { error?: string } | undefined;
    if (r?.error) setMessage({ ok: false, text: t('fwApplyFailed', r.error) });
    else setMessage({ ok: !skipped.length, text: skipped.length ? t('fwSkipped', num(skipped.length), [...new Set(skipped.map((x) => x.reason))].join(', ')) : t('fwApplied') });
  };

  const importFile = async (f: File | undefined) => {
    if (!f) return;
    const { rules, skipped } = parseRules(await f.text());
    const have = new Set(parseRules(text).rules.map(cellKey));
    const added = rules.filter((r) => !have.has(cellKey(r)));
    setText((cur) => [cur.trim(), ...added.map(formatRule)].filter(Boolean).join('\n'));
    setMessage({ ok: true, text: t('fwImported', num(added.length), num(skipped.length)) });
    if (file.current) file.current.value = '';
  };

  const tempOnly = (temporary ?? []).filter((r) => !permanent.some((p) => cellKey(p) === cellKey(r) && p.action === r.action));
  const removed = temporary ? permanent.filter((p) => !temporary.some((r) => cellKey(r) === cellKey(p))) : [];

  return (
    <section class="fw-tab">
      <p class="muted">{t('fwIntro')}</p>
      <textarea data-testid="fw-text" spellcheck={false} wrap="off" value={text} placeholder="* * 3p-script block" onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
      <div class="buttons">
        <button type="button" class="primary" data-testid="fw-apply" disabled={text === stored} onClick={() => void apply()}>
          {t('filtersApply')}
        </button>
        <button type="button" data-testid="fw-import" onClick={() => file.current?.click()}>
          {t('fwImport')}
        </button>
        <input ref={file} type="file" hidden accept=".txt,text/plain" data-testid="fw-import-file" onChange={(e) => void importFile((e.target as HTMLInputElement).files?.[0])} />
      </div>
      {message && (
        <p class={message.ok ? 'ok' : 'error'} data-testid="fw-message">
          {message.text}
        </p>
      )}
      {temporary && (
        <div class="temporary" data-testid="fw-temporary">
          <h3>{t('fwTemporaryTitle')}</h3>
          <ul>
            {tempOnly.map((r) => (
              <li key={`+${cellKey(r)}`}>
                <code>+ {formatRule(r)}</code>
                {r.expiresAt ? <span class="muted"> {t('fwExpires', new Date(r.expiresAt).toLocaleTimeString())}</span> : null}
              </li>
            ))}
            {removed.map((r) => (
              <li key={`-${cellKey(r)}`}>
                <code>− {formatRule(r)}</code>
              </li>
            ))}
          </ul>
          <button type="button" class="primary" data-testid="fw-tab-save" onClick={() => void saveTemporary()}>
            {t('fwSave')}
          </button>{' '}
          <button type="button" data-testid="fw-tab-revert" onClick={() => void revertTemporary()}>
            {t('fwRevert')}
          </button>
        </div>
      )}
    </section>
  );
}
