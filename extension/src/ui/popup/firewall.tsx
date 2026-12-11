// Popup: the firewall matrix (DESIGN.md sections 7 and 14). Rows for request
// types and for the hostnames the page contacted; a global column and one for
// this site. A click cycles block, allow, noop, unset; edits are temporary
// until Save. Also "allow this site for 15 minutes".

import { useEffect, useState } from 'preact/hooks';
import { getFirewall, revertTemporary, saveTemporary, setTemporaryCell } from '../../shared/firewallStore.ts';
import { journalEntries, pageEntries } from '../../shared/journal.ts';
import { effective, type Action, type FwRule } from '../../sw/firewall/model.ts';
import { t } from '../i18n.ts';

const TYPE_ROWS = ['*', '3p', 'image', 'inline-script', '1p-script', '3p-script', '3p-frame'];
const CYCLE: (Action | undefined)[] = [undefined, 'block', 'allow', 'noop'];

/** Hostnames the page contacted: resource timing entries and element URLs, in every frame. */
async function contactedHosts(tabId: number, pageHost: string): Promise<string[]> {
  const results = await chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const out = new Set<string>();
        const add = (u: string | null) => {
          if (!u) return;
          try {
            const x = new URL(u, document.baseURI);
            if (x.protocol === 'http:' || x.protocol === 'https:') out.add(x.hostname);
          } catch {
            /* not a URL */
          }
        };
        for (const e of performance.getEntriesByType('resource')) add(e.name);
        for (const el of document.querySelectorAll('[src],[data],link[href]')) add(el.getAttribute('src') ?? el.getAttribute('data') ?? el.getAttribute('href'));
        return [...out];
      },
    })
    .catch(() => []);
  const hosts = new Set(results.flatMap((r) => (r.result as string[] | undefined) ?? []));
  // The traffic journal (section 9) also has what the page could not report: blocked requests, workers.
  for (const e of pageEntries(await journalEntries(), tabId)) {
    try {
      hosts.add(new URL(e.url).hostname);
    } catch {
      /* not a URL */
    }
  }
  hosts.delete(pageHost);
  return [...hosts].sort((a, b) => a.split('.').reverse().join('.').localeCompare(b.split('.').reverse().join('.')));
}

export function FirewallMatrix({ tabId, pageHost, apply, busy }: { tabId: number; pageHost: string; apply: (write: () => Promise<void>) => Promise<void>; busy: boolean }) {
  const [rules, setRules] = useState<FwRule[]>([]);
  const [temporary, setTemporary] = useState(false);
  const [hosts, setHosts] = useState<string[]>([]);

  const refresh = async () => {
    const f = await getFirewall();
    setRules(effective(f.temporary ?? f.permanent, []));
    setTemporary(!!f.temporary);
  };

  useEffect(() => {
    void refresh();
    void contactedHosts(tabId, pageHost).then(setHosts);
    const l = (changes: Record<string, chrome.storage.StorageChange>) => {
      if ('firewall.permanent' in changes || 'tmp.firewall' in changes) void refresh();
    };
    chrome.storage.onChanged.addListener(l);
    return () => chrome.storage.onChanged.removeListener(l);
  }, [tabId, pageHost]);

  const cellOf = (scope: string, row: string) => (TYPE_ROWS.includes(row) ? { scope, dest: '*', type: row } : { scope, dest: row, type: '*' });
  const actionOf = (scope: string, row: string): Action | undefined => {
    const c = cellOf(scope, row);
    return rules.find((r) => r.scope === c.scope && r.dest === c.dest && r.type === c.type)?.action;
  };
  const click = (scope: string, row: string) => {
    const cur = actionOf(scope, row);
    const next = CYCLE[(CYCLE.indexOf(cur) + 1) % CYCLE.length];
    void apply(() => setTemporaryCell(cellOf(scope, row), next));
  };

  return (
    <section class="firewall" data-testid="fw-matrix">
      <table>
        <thead>
          <tr>
            <th />
            <th>{t('fwGlobal')}</th>
            <th title={pageHost}>{t('fwLocal')}</th>
          </tr>
        </thead>
        <tbody>
          {[...TYPE_ROWS, ...hosts].map((row) => (
            <tr key={row} data-row={row} class={TYPE_ROWS.includes(row) ? 'type' : 'host'}>
              <th>{row === '*' ? t('fwAll') : row}</th>
              {['*', pageHost].map((scope) => {
                const a = actionOf(scope, row);
                return (
                  <td key={scope}>
                    <button type="button" class={`cell ${a ?? ''}`} data-cell={`${scope}|${row}`} data-action={a ?? ''} disabled={busy} onClick={() => click(scope, row)}>
                      {a ? t(`fw_${a}`) : ''}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div class="buttons">
        <button type="button" data-testid="fw-allow15" disabled={busy} onClick={() => void apply(() => setTemporaryCell({ scope: pageHost, dest: '*', type: '*' }, 'allow', Date.now() + 15 * 60_000))}>
          {t('fwAllow15')}
        </button>
        {temporary && (
          <>
            <button type="button" class="primary" data-testid="fw-save" disabled={busy} onClick={() => void apply(saveTemporary)}>
              {t('fwSave')}
            </button>
            <button type="button" data-testid="fw-revert" disabled={busy} onClick={() => void apply(revertTemporary)}>
              {t('fwRevert')}
            </button>
          </>
        )}
      </div>
    </section>
  );
}
