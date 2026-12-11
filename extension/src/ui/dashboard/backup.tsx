// Backup tab (DESIGN.md section 11): the configuration as one JSON file, and
// import of it or of a uBlock Origin backup, with what would change shown
// before anything is written.

import { useState } from 'preact/hooks';
import { applyPlan, diffPlan, exportConfig, parseImport, readCurrent, type Change, type ImportPlan } from '../../shared/configText.ts';
import { num, t } from '../i18n.ts';

export function BackupTab() {
  const [exported, setExported] = useState('');
  const [input, setInput] = useState('');
  const [plan, setPlan] = useState<ImportPlan | undefined>();
  const [changes, setChanges] = useState<Change[]>([]);
  const [message, setMessage] = useState('');

  const doExport = async () => {
    const text = JSON.stringify(exportConfig(await readCurrent(), chrome.runtime.getManifest().version), null, 2);
    setExported(text);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = `hormuzblocker-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  };

  const check = async (text: string) => {
    setMessage('');
    const p = parseImport(text, { allowHttp: __HZ_PROFILE__ === 'test' });
    if ('error' in p) {
      setPlan(undefined);
      setMessage(t(`importError_${p.error.replace(/-/g, '_')}`));
      return;
    }
    setPlan(p);
    setChanges(diffPlan(await readCurrent(), p));
  };

  const apply = async () => {
    if (!plan) return;
    await applyPlan(plan);
    // Subscribed lists need their texts.
    if (plan.subscriptions?.length) await chrome.runtime.sendMessage({ type: 'lists.update', force: false }).catch(() => undefined);
    setPlan(undefined);
    setMessage(t('importApplied'));
  };

  return (
    <div class="backup">
      <section class="card" data-testid="export">
        <h2>{t('exportTitle')}</h2>
        <p class="muted">{t('exportIntro')}</p>
        <button type="button" data-testid="export-run" onClick={() => void doExport()}>
          {t('exportRun')}
        </button>
        {exported && <textarea data-testid="export-text" readOnly rows={8} spellcheck={false} value={exported} />}
      </section>
      <section class="card" data-testid="import">
        <h2>{t('importTitle')}</h2>
        <p class="muted">{t('importIntro')}</p>
        <input
          type="file"
          accept=".json,.txt,application/json"
          data-testid="import-file"
          onChange={(e) => {
            const f = (e.target as HTMLInputElement).files?.[0];
            if (f) void f.text().then((x) => (setInput(x), check(x)));
          }}
        />
        <textarea data-testid="import-text" rows={6} spellcheck={false} placeholder={t('importPlaceholder')} value={input} onInput={(e) => setInput((e.target as HTMLTextAreaElement).value)} />
        <button type="button" data-testid="import-check" onClick={() => void check(input)}>
          {t('importCheck')}
        </button>
        {plan && (
          <div data-testid="import-plan" data-source={plan.source}>
            <p>{plan.source === 'ubo' ? t('importFromUbo') : t('importReplaces')}</p>
            {changes.length === 0 ? (
              <p>{t('importNoChange')}</p>
            ) : (
              <ul>
                {changes.map((c) => (
                  <li key={c.section} data-testid="import-change" data-section={c.section}>
                    {t(`section_${c.section}`)}: {c.keys ? c.keys.join(', ') : t('importAddedRemoved', num(c.added), num(c.removed))}
                  </li>
                ))}
              </ul>
            )}
            {plan.skipped.length > 0 && (
              <details data-testid="import-skipped">
                <summary>{t('importSkipped', num(plan.skipped.length))}</summary>
                <ul>
                  {plan.skipped.slice(0, 200).map((s, i) => (
                    <li key={i}>
                      <code>{s.what}</code> ({s.reason})
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <button type="button" class="primary" data-testid="import-apply" onClick={() => void apply()}>
              {t('importApply')}
            </button>
          </div>
        )}
        {message && (
          <p role="status" data-testid="import-message">
            {message}
          </p>
        )}
      </section>
    </div>
  );
}
