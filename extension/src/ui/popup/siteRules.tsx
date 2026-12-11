// Popup: the user's own rules for the site of the current tab (DESIGN.md
// section 19.10), with on/off, delete and undo. Lines are found through the
// `scopes` index the compile job writes, so the popup never loads the compiler.

import { useEffect, useState } from 'preact/hooks';
import { hostnameKeys } from '../../content/keys.ts';
import { getUserFilters, getUserFiltersStatus, KEYS, type UserFiltersStatus } from '../../shared/storage.ts';
import { availableUndo, editUserFilters, lineAt, OFF_PREFIX, removeLines, setOff, sha256Hex, undoUserFilters, UserFiltersChanged } from '../../shared/userFilters.ts';
import { num, t } from '../i18n.ts';
import { HelpDot } from '../components/tip.tsx';

interface Row {
  n: number;
  filter: string;
  off: boolean;
}

/** The lines of `text` whose scope covers `host` (its hostname keys, entities included). */
export function rowsFor(host: string, text: string, status: UserFiltersStatus | undefined): Row[] {
  if (!status) return [];
  const { hosts, entities } = hostnameKeys(host);
  const ns = new Set<number>();
  for (const k of [...hosts, ...entities]) for (const n of status.scopes[k] ?? []) ns.add(n);
  return [...ns]
    .sort((a, b) => a - b)
    .map((n) => {
      const line = lineAt(text, n) ?? '';
      const off = line.startsWith(OFF_PREFIX);
      return { n, filter: off ? line.slice(OFF_PREFIX.length) : line, off };
    })
    .filter((r) => r.filter.trim());
}

export function SiteRules({ host, apply, busy }: { host: string; apply: (write: () => Promise<void>) => Promise<void>; busy: boolean }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [hash, setHash] = useState('');
  const [undo, setUndo] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const refresh = async () => {
    const { text } = await getUserFilters();
    const textHash = await sha256Hex(text);
    const status = await getUserFiltersStatus();
    setHash(textHash);
    // The index describes one version of the text; until the compile job has
    // caught up with an edit, show nothing rather than the wrong lines.
    setRows(status?.textHash === textHash ? rowsFor(host, text, status) : []);
    setUndo(!!(await availableUndo()));
  };

  useEffect(() => {
    void refresh();
    const l = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (KEYS.userFilters in changes || KEYS.userFiltersStatus in changes || KEYS.userFiltersUndo in changes) void refresh();
    };
    chrome.storage.onChanged.addListener(l);
    return () => chrome.storage.onChanged.removeListener(l);
  }, [host]);

  const edit = (fn: (text: string) => string) =>
    apply(async () => {
      setError(undefined);
      try {
        await editUserFilters(fn, { expectHash: hash, what: 'popup' });
      } catch (err) {
        setError(err instanceof UserFiltersChanged ? t('filtersChangedElsewhere') : String((err as Error)?.message ?? err));
        throw err;
      }
    });

  return (
    <section class="site-rules" data-testid="site-rules">
      <div class="disclosure-row">
        <button type="button" class="disclosure" data-testid="site-rules-toggle" aria-expanded={open} aria-description={t('tipSiteRules')} onClick={() => setOpen(!open)}>
          {t('popupSiteRules', num(rows.length))}
        </button>
        {undo && (
          <button type="button" class="link" data-testid="site-rules-undo" disabled={busy} onClick={() => void apply(async () => void (await undoUserFilters()))}>
            {t('popupUndo')}
          </button>
        )}
        <HelpDot text={t('tipSiteRules')} label={t('tipWhatIsThis')} place="above" />
      </div>
      {open && (
        <ul data-testid="site-rules-list">
          {rows.length === 0 && <li class="muted">{t('popupSiteRulesNone')}</li>}
          {rows.map((r) => (
            <li key={r.n} data-line={r.n} class={r.off ? 'off' : ''}>
              <label>
                <input type="checkbox" data-testid="site-rule-on" checked={!r.off} disabled={busy} onChange={() => void edit((tx) => setOff(tx, [r.n], !r.off)).catch(() => undefined)} />
                <code>{r.filter}</code>
              </label>
              <button type="button" class="link" data-testid="site-rule-delete" disabled={busy} title={t('popupDeleteRule')} onClick={() => void edit((tx) => removeLines(tx, [r.n])).catch(() => undefined)}>
                {t('popupDeleteRule')}
              </button>
            </li>
          ))}
          <li>
            <button
              type="button"
              class="link"
              data-testid="site-rules-open-filters"
              onClick={() => void chrome.tabs.create({ url: chrome.runtime.getURL('ui/dashboard/index.html#filters') }).then(() => window.close())}
            >
              {t('popupOpenFilters')}
            </button>
          </li>
        </ul>
      )}
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
