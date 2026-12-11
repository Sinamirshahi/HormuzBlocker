// Firewall rules in storage (DESIGN.md section 7, "Temporary and permanent
// rules"), as uBlock Origin keeps them: `firewall.permanent`, and once the
// user edits in the popup, `tmp.firewall`, a full copy that is in force until
// Save copies it to the permanent set or Revert drops it. `tmp.` keys are
// removed at every browser start, so temporary rules end with the session.

import { effective, setCell, type Action, type FwRule } from '../sw/firewall/model.ts';
import { withConfigLock } from './storage.ts';

export const FW_PERMANENT = 'firewall.permanent';
export const FW_TEMPORARY = 'tmp.firewall';

export async function getFirewall(): Promise<{ permanent: FwRule[]; temporary?: FwRule[] }> {
  const g = await chrome.storage.local.get([FW_PERMANENT, FW_TEMPORARY]);
  const temporary = g[FW_TEMPORARY] as FwRule[] | undefined;
  return { permanent: (g[FW_PERMANENT] as FwRule[] | undefined) ?? [], ...(temporary ? { temporary } : {}) };
}

/** The rules in force: the temporary set if there is one, else the permanent one; expired ones left out. */
export async function getEffectiveFirewall(now = Date.now()): Promise<FwRule[]> {
  const f = await getFirewall();
  return effective(f.temporary ?? f.permanent, [], now);
}

/** Sets one cell in the temporary set (made from the permanent one on the first edit). */
export function setTemporaryCell(cell: Pick<FwRule, 'scope' | 'dest' | 'type'>, action: Action | undefined, expiresAt?: number): Promise<void> {
  return withConfigLock(async () => {
    const f = await getFirewall();
    await chrome.storage.local.set({ [FW_TEMPORARY]: setCell(f.temporary ?? f.permanent, cell, action, expiresAt) });
  });
}

export function saveTemporary(): Promise<void> {
  return withConfigLock(async () => {
    const f = await getFirewall();
    if (!f.temporary) return;
    await chrome.storage.local.set({ [FW_PERMANENT]: f.temporary.filter((r) => r.expiresAt === undefined) });
    await chrome.storage.local.remove(FW_TEMPORARY);
  });
}

export function revertTemporary(): Promise<void> {
  return withConfigLock(() => chrome.storage.local.remove(FW_TEMPORARY));
}

export function setPermanent(rules: FwRule[]): Promise<void> {
  return withConfigLock(async () => {
    await chrome.storage.local.set({ [FW_PERMANENT]: rules });
    await chrome.storage.local.remove(FW_TEMPORARY);
  });
}

/** Removes expired rules from both sets (the `hz-firewall` alarm). */
export function pruneExpired(now = Date.now()): Promise<void> {
  return withConfigLock(async () => {
    const f = await getFirewall();
    const keep = (rs: FwRule[]) => rs.filter((r) => r.expiresAt === undefined || r.expiresAt > now);
    const next: Record<string, unknown> = { [FW_PERMANENT]: keep(f.permanent) };
    if (f.temporary) next[FW_TEMPORARY] = keep(f.temporary);
    await chrome.storage.local.set(next);
  });
}
