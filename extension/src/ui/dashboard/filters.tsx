// Dashboard tab "My filters" (DESIGN.md section 19.10): the user's own filters
// as text, in uBO's syntax, with a status per line. Nothing is written until
// Apply; the reconciler compiles and applies what is stored.

import { useEffect, useRef, useState } from 'preact/hooks';
import { USER_FILTER_LIMITS } from '../../shared/budgets.ts';
import { compileLists, loadResources, type CompileResult } from '../../shared/compiler.ts';
import { getSettings, getUserFilters, getUserFiltersStatus, updateSettings, type LineInfo, type LineState, type ReconcilerStatus, type UserFiltersStatus } from '../../shared/storage.ts';
import { editUserFilters, sha256Hex, UserFiltersChanged } from '../../shared/userFilters.ts';
import { userCompileOptions } from '../../sw/userfilters.ts';
import { num, t } from '../i18n.ts';

const MARK: Record<LineState, string> = { ok: '', dropped: '!', 'over-budget': '!', pending: '…', off: '○' };

/** A drop reason in words, where there is a common one. */
export function reasonText(reason: string | undefined): string {
  if (!reason) return '';
  if (reason === 'needs-user-scripts') return t('reasonNeedsUserScripts');
  if (reason.endsWith('over-budget')) return t('reasonOverBudget');
  if (reason === 'preprocessor-inactive') return t('reasonInactive');
  return t('reasonOther', reason);
}

export function MyFilters({ version }: { version: number }) {
  const [stored, setStored] = useState<{ text: string; hash: string } | undefined>();
  const [text, setText] = useState('');
  const [live, setLive] = useState<{ lines: LineInfo[]; rules: number } | undefined>();
  const [status, setStatus] = useState<UserFiltersStatus | undefined>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | undefined>();
  const [menu, setMenu] = useState(true);
  const editor = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLPreElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dirty = stored !== undefined && text !== stored.text;

  // The stored text; the editor follows it while the user has not changed anything.
  useEffect(() => {
    void (async () => {
      const cur = (await getUserFilters()).text;
      const hash = await sha256Hex(cur);
      setStored((prev) => {
        if (!prev || text === prev.text) setText(cur);
        return { text: cur, hash };
      });
      setStatus(await getUserFiltersStatus());
      setMenu((await getSettings()).contextMenu !== false);
    })();
  }, [version]);

  // Live status of every line, 300 ms after the last keystroke.
  useEffect(() => {
    const timer = setTimeout(() => {
      void (async () => {
        if (!text.trim()) {
          setLive({ lines: [], rules: 0 });
          return;
        }
        try {
          const r: CompileResult = await compileLists([{ id: 'user', text }], userCompileOptions(await loadResources(), {}));
          setLive({ lines: r.lines ?? [], rules: r.dnr.length });
        } catch (err) {
          setMessage({ ok: false, text: t('filtersCheckFailed', String((err as Error)?.message ?? err)) });
        }
      })();
    }, 300);
    return () => clearTimeout(timer);
  }, [text]);

  const lineCount = text === '' ? 1 : text.split('\n').length;
  const byLine = new Map((live?.lines ?? []).map((l) => [l.n, l]));
  const problems = (live?.lines ?? []).filter((l) => l.state === 'dropped' || l.state === 'over-budget' || l.state === 'pending');

  const apply = async () => {
    if (!stored) return;
    setBusy(true);
    setMessage(undefined);
    try {
      await editUserFilters(() => text, { expectHash: stored.hash, what: 'editor' });
      const s = (await chrome.runtime.sendMessage({ type: 'reconcile' }).catch(() => undefined)) as ReconcilerStatus | undefined;
      const cur = await getUserFiltersStatus();
      setStatus(cur);
      if (s && !s.error) setMessage({ ok: true, text: t('filtersApplied') });
      else setMessage({ ok: false, text: t('filtersApplyFailed', cur?.error ?? s?.error ?? '') });
      const now = (await getUserFilters()).text;
      setStored({ text: now, hash: await sha256Hex(now) });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof UserFiltersChanged ? t('filtersChangedElsewhere') : String((err as Error)?.message ?? err) });
    } finally {
      setBusy(false);
    }
  };

  const goToLine = (n: number) => {
    const ta = editor.current;
    if (!ta) return;
    const lines = ta.value.split('\n');
    const start = lines.slice(0, n - 1).reduce((a, l) => a + l.length + 1, 0);
    ta.focus();
    ta.setSelectionRange(start, start + (lines[n - 1]?.length ?? 0));
  };

  const importFile = async (file: File | undefined) => {
    if (!file) return;
    const add = (await file.text()).replace(/\r\n?/g, '\n').trim();
    if (add) setText((cur) => (cur.trim() ? `${cur.replace(/\n+$/, '')}\n${add}\n` : `${add}\n`));
    if (fileInput.current) fileInput.current.value = '';
  };

  const exportFile = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'hormuzblocker-my-filters.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <section class="filters">
      <p class="muted">{t('filtersIntro')}</p>
      <div class="editor">
        <pre class="gutter" ref={gutter} aria-hidden="true">
          {Array.from({ length: lineCount }, (_, i) => {
            const info = byLine.get(i + 1);
            const state = info?.state ?? 'ok';
            return (
              <span key={i} class={`ln ${state}`} data-line={i + 1} data-state={info ? state : undefined} title={info?.reason ? reasonText(info.reason) : undefined}>
                <b>{MARK[state] || ' '}</b>
                {i + 1}
                {'\n'}
              </span>
            );
          })}
        </pre>
        <textarea
          ref={editor}
          data-testid="filters-editor"
          spellcheck={false}
          wrap="off"
          value={text}
          placeholder={t('filtersPlaceholder')}
          onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          onScroll={(e) => {
            if (gutter.current) gutter.current.scrollTop = (e.target as HTMLTextAreaElement).scrollTop;
          }}
        />
      </div>
      <p class="muted" data-testid="filters-counts">
        {t('filtersCounts', num(live?.lines.length ?? 0), num(live?.rules ?? 0), num(USER_FILTER_LIMITS.RULES))}
      </p>
      <div class="buttons">
        <button type="button" class="primary" data-testid="filters-apply" disabled={busy || !dirty} onClick={() => void apply()}>
          {t('filtersApply')}
        </button>
        <button type="button" data-testid="filters-revert" disabled={busy || !dirty} onClick={() => stored && setText(stored.text)}>
          {t('filtersRevert')}
        </button>
        <button type="button" data-testid="filters-import" disabled={busy} onClick={() => fileInput.current?.click()}>
          {t('filtersImport')}
        </button>
        <input ref={fileInput} type="file" accept=".txt,text/plain" hidden data-testid="filters-import-file" onChange={(e) => void importFile((e.target as HTMLInputElement).files?.[0])} />
        <button type="button" data-testid="filters-export" onClick={exportFile}>
          {t('filtersExport')}
        </button>
      </div>
      {message && (
        <p class={message.ok ? 'ok' : 'error'} role={message.ok ? 'status' : 'alert'} data-testid="filters-message">
          {message.text}
        </p>
      )}
      {!dirty && status && !status.ok && status.error && (
        <p class="error" role="alert">
          {t('filtersApplyFailed', status.error)}
        </p>
      )}
      <label class="setting">
        <input type="checkbox" data-testid="setting-context-menu" checked={menu} onChange={(e) => {
            const v = (e.target as HTMLInputElement).checked;
            setMenu(v);
            void updateSettings({ contextMenu: v });
          }} />
        <span>{t('filtersContextMenu')}</span>
      </label>
      {problems.length > 0 && (
        <div class="problems" data-testid="filters-problems">
          <h3>{t('filtersProblems', num(problems.length))}</h3>
          <ul>
            {problems.slice(0, 200).map((p) => (
              <li key={p.n} data-line={p.n} data-state={p.state}>
                <button type="button" class="link" onClick={() => goToLine(p.n)}>
                  {t('filtersLine', num(p.n))}
                </button>{' '}
                {reasonText(p.reason)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
