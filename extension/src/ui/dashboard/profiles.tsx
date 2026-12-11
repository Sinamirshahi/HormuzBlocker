// Profiles tab (DESIGN.md section 11): named snapshots of the lists, the
// default mode, the privacy switches and the global firewall rules, and the
// schedules that activate them.

import { useEffect, useState } from 'preact/hooks';
import { activateProfile, getProfiles, getSchedules, PROFILES_KEY, SCHEDULES_KEY, snapshot, validTime, type Profile, type Schedule, type Schedules } from '../../shared/profiles.ts';
import { getSettings, withConfigLock } from '../../shared/storage.ts';
import { t } from '../i18n.ts';

const DAYS = [1, 2, 3, 4, 5, 6, 0];
const newId = () => Math.random().toString(36).slice(2, 10);

function editProfiles(fn: (cur: Profile[]) => Profile[]): Promise<void> {
  return withConfigLock(async () => {
    await chrome.storage.local.set({ [PROFILES_KEY]: fn(await getProfiles()) });
  });
}

function editSchedules(fn: (cur: Schedules) => Schedules): Promise<void> {
  return withConfigLock(async () => {
    await chrome.storage.local.set({ [SCHEDULES_KEY]: fn(await getSchedules()) });
  });
}

export function ProfilesTab({ version }: { version: number }) {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [schedules, setSchedules] = useState<Schedules>({ items: [] });
  const [active, setActive] = useState<string | undefined>();
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<Omit<Schedule, 'id'>>({ profile: '', days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00' });
  const [message, setMessage] = useState('');

  useEffect(() => {
    void getProfiles().then(setProfiles);
    void getSchedules().then(setSchedules);
    void getSettings().then((s) => setActive(s.activeProfile));
  }, [version]);

  const save = async (e: Event) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) return;
    const p = await snapshot(newId(), n);
    await editProfiles((cur) => [...cur, p]);
    setName('');
    setMessage(t('profileSaved', n));
  };

  const addSchedule = async (e: Event) => {
    e.preventDefault();
    if (!draft.profile || !validTime(draft.from) || !validTime(draft.to) || draft.days.length === 0) {
      setMessage(t('scheduleInvalid'));
      return;
    }
    await editSchedules((cur) => ({ ...cur, items: [...cur.items, { ...draft, id: newId() }] }));
    setMessage(t('scheduleAdded'));
  };

  const nameOf = (id: string | undefined) => profiles.find((p) => p.id === id)?.name ?? '?';

  return (
    <div class="profiles">
      <section class="card" data-testid="profiles">
        <h2>{t('profilesTitle')}</h2>
        <p class="muted">{t('profilesIntro')}</p>
        {profiles.length === 0 && <p class="muted">{t('profilesNone')}</p>}
        <ul class="plain">
          {profiles.map((p) => (
            <li key={p.id} data-testid="profile" data-profile={p.name}>
              <strong>{p.name}</strong>
              {active === p.id && <span class="badge"> {t('profileActive')}</span>}{' '}
              <button type="button" data-testid="profile-activate" onClick={() => void activateProfile(p).then(() => setMessage(t('profileActivated', p.name)))}>
                {t('profileActivate')}
              </button>{' '}
              <button type="button" data-testid="profile-update" onClick={() => void snapshot(p.id, p.name).then((n) => editProfiles((cur) => cur.map((x) => (x.id === p.id ? n : x)))).then(() => setMessage(t('profileSaved', p.name)))}>
                {t('profileUpdate')}
              </button>{' '}
              <button
                type="button"
                data-testid="profile-delete"
                onClick={() =>
                  void editProfiles((cur) => cur.filter((x) => x.id !== p.id)).then(() =>
                    editSchedules((cur) => ({ items: cur.items.filter((s) => s.profile !== p.id), ...(cur.otherwise && cur.otherwise !== p.id ? { otherwise: cur.otherwise } : {}) })),
                  )
                }
              >
                {t('profileDelete')}
              </button>
            </li>
          ))}
        </ul>
        <form onSubmit={(e) => void save(e)} class="row">
          <input type="text" data-testid="profile-name" placeholder={t('profileNamePlaceholder')} value={name} maxLength={100} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          <button type="submit" data-testid="profile-save">
            {t('profileSaveCurrent')}
          </button>
        </form>
      </section>

      <section class="card" data-testid="schedules">
        <h2>{t('schedulesTitle')}</h2>
        <p class="muted">{t('schedulesIntro')}</p>
        <ul class="plain">
          {schedules.items.map((s) => (
            <li key={s.id} data-testid="schedule">
              {t('scheduleLine', nameOf(s.profile), DAYS.filter((d) => s.days.includes(d)).map((d) => t(`day_${d}`)).join(', '), s.from, s.to)}{' '}
              <button type="button" onClick={() => void editSchedules((cur) => ({ ...cur, items: cur.items.filter((x) => x.id !== s.id) }))}>
                {t('profileDelete')}
              </button>
            </li>
          ))}
        </ul>
        {profiles.length > 0 && (
          <>
            <form onSubmit={(e) => void addSchedule(e)} class="schedule-form">
              <select data-testid="schedule-profile" value={draft.profile} onChange={(e) => setDraft({ ...draft, profile: (e.target as HTMLSelectElement).value })}>
                <option value="">{t('scheduleChoose')}</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <span class="days">
                {DAYS.map((d) => (
                  <label key={d}>
                    <input
                      type="checkbox"
                      checked={draft.days.includes(d)}
                      onChange={(e) => setDraft({ ...draft, days: (e.target as HTMLInputElement).checked ? [...draft.days, d] : draft.days.filter((x) => x !== d) })}
                    />
                    {t(`day_${d}`)}
                  </label>
                ))}
              </span>
              <input type="time" data-testid="schedule-from" value={draft.from} onInput={(e) => setDraft({ ...draft, from: (e.target as HTMLInputElement).value })} />
              <input type="time" data-testid="schedule-to" value={draft.to} onInput={(e) => setDraft({ ...draft, to: (e.target as HTMLInputElement).value })} />
              <button type="submit" data-testid="schedule-add">
                {t('scheduleAdd')}
              </button>
            </form>
            <label>
              {t('scheduleOtherwise')}{' '}
              <select
                data-testid="schedule-otherwise"
                value={schedules.otherwise ?? ''}
                onChange={(e) => {
                  const v = (e.target as HTMLSelectElement).value;
                  void editSchedules((cur) => ({ items: cur.items, ...(v ? { otherwise: v } : {}) }));
                }}
              >
                <option value="">{t('scheduleOtherwiseNone')}</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
      </section>
      {message && (
        <p role="status" data-testid="profiles-message">
          {message}
        </p>
      )}
    </div>
  );
}
