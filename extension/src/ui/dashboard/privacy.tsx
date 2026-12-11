// Privacy tab (DESIGN.md section 11): the privacy switches.

import { useEffect, useState } from 'preact/hooks';
import { getManaged, type Managed } from '../../shared/managed.ts';
import { getSettings, updateSettings, type Privacy } from '../../shared/storage.ts';
import { t } from '../i18n.ts';

const SWITCHES: (keyof Privacy)[] = ['stripParams', 'gpc', 'blockPings'];

export function PrivacyTab({ version }: { version: number }) {
  const [privacy, setPrivacy] = useState<Privacy>({});
  const [managed, setManaged] = useState<Managed>({});
  useEffect(() => {
    void getSettings().then((s) => setPrivacy(s.privacy ?? {}));
    void getManaged().then(setManaged);
  }, [version]);

  // Shown at once; storage follows (a controlled checkbox would otherwise flip back until it does).
  const toggle = (k: keyof Privacy, on: boolean) => {
    const next = { ...privacy, [k]: on };
    setPrivacy(next);
    void getSettings().then((s) => updateSettings({ privacy: { ...(s.privacy ?? {}), [k]: on } }));
  };

  return (
    <section class="card" data-testid="privacy-tab">
      <h2>{t('privacyTitle')}</h2>
      <p class="muted">{t('privacyIntro')}</p>
      {SWITCHES.map((k) => {
        const locked = typeof managed.privacy?.[k] === 'boolean';
        const on = locked ? managed.privacy![k]! : privacy[k] === true;
        return (
          <label key={k} class="switch-row">
            <input type="checkbox" data-testid={`privacy-${k}`} checked={on} disabled={locked} onChange={(e) => toggle(k, (e.target as HTMLInputElement).checked)} />
            <span>
              <strong>{t(`privacy_${k}`)}</strong>
              <br />
              <span class="muted">{t(`privacyHelp_${k}`)}</span>
              {locked && <span class="muted"> {t('managedLocked')}</span>}
            </span>
          </label>
        );
      })}
    </section>
  );
}
