// Page tools on the worker side (DESIGN.md sections 19.4 and 19.5): starting
// a tool in a tab, its session under a `tmp.` key, and the messages the
// injected tool may send. A tool runs in a web page's process, so every
// message is checked against the tab's session, and a line is saved only if
// it is a rule for that site of the kinds the tool may make.

import { compileLists, loadResources, validateLine, type Validation } from '../shared/compiler.ts';
import { siteKeyForUrl } from '../shared/hostname.ts';
import { LIST, USER_OFFSET } from '../shared/priorities.ts';
import { getSites } from '../shared/storage.ts';
import { hostCss } from '../shared/toolHost.ts';
import { appendLines, editUserFilters, removeLines, toolComment, undoUserFilters } from '../shared/userFilters.ts';
import { entryOf, type HideFilter } from '../shared/runtimeCosmetic.ts';
import { loadRulesetIndex } from '../shared/rulesets.ts';
import { getUserFilters } from '../shared/storage.ts';
import { userCompileOptions } from './userfilters.ts';

export type ToolName = 'picker' | 'zapper' | 'reveal';
export const TOOLS: readonly ToolName[] = ['picker', 'zapper', 'reveal'];

export interface Hints {
  frameId?: number;
  frameUrl?: string;
  srcUrl?: string;
  linkUrl?: string;
  mediaType?: string;
}

export interface ToolSession {
  tool: ToolName;
  nonce: string;
  attr: string;
  css: string;
  startedAt: number;
  /** The page's host without a leading www.: rules are made for it. */
  host: string;
  origin: string;
  pageUrl: string;
  trusted: boolean;
  hints?: Hints;
}

export const MENU_ID = 'hz-pick';
const MAX_AGE = 30 * 60_000;
const sessionKey = (tabId: number) => `tmp.tool:${tabId}`;

export async function getSession(tabId: number): Promise<ToolSession | undefined> {
  const s = (await chrome.storage.local.get(sessionKey(tabId)))[sessionKey(tabId)] as ToolSession | undefined;
  return s && Date.now() - s.startedAt < MAX_AGE ? s : undefined;
}

export async function endSession(tabId: number): Promise<void> {
  const s = (await chrome.storage.local.get(sessionKey(tabId)))[sessionKey(tabId)] as ToolSession | undefined;
  await chrome.storage.local.remove(sessionKey(tabId));
  if (s) await chrome.scripting.removeCSS({ target: { tabId, frameIds: [0] }, css: s.css, origin: 'USER' }).catch(() => undefined);
}

/** Starts a tool in a tab's top frame (section 19.5). The popup, the right-click menu and the shortcuts all come here. */
export async function startTool(tool: ToolName, tabId: number, hints?: Hints): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const url = tab?.url;
  if (!url || !/^https?:\/\//i.test(url)) return { ok: false, reason: 'unsupported-page' };
  const u = new URL(url);
  if (!(await chrome.permissions.contains({ origins: [`${u.origin}/*`] }).catch(() => false))) return { ok: false, reason: 'no-access' };
  await endSession(tabId);
  const nonce = crypto.randomUUID();
  const attr = `hz-${nonce.replace(/-/g, '').slice(0, 8)}`;
  const siteKey = siteKeyForUrl(url);
  const session: ToolSession = {
    tool,
    nonce,
    attr,
    css: hostCss(attr),
    startedAt: Date.now(),
    host: u.hostname.toLowerCase().replace(/^www\./, ''),
    origin: u.origin,
    pageUrl: url,
    trusted: !!siteKey && (await getSites())[siteKey]?.network === false,
    ...(hints ? { hints } : {}),
  };
  await chrome.storage.local.set({ [sessionKey(tabId)]: session });
  try {
    await chrome.scripting.insertCSS({ target: { tabId, frameIds: [0] }, css: session.css, origin: 'USER' });
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content/tools.js'] });
  } catch (err) {
    await endSession(tabId);
    return { ok: false, reason: String((err as Error)?.message ?? err) };
  }
  return { ok: true };
}

/** Which lines a tool may save (section 19.4): rules for exactly the session's site, of the picker's kinds. */
export function lineAllowed(tool: ToolName, v: Validation, host: string): string | undefined {
  if (tool === 'zapper') return 'tool-may-not-save';
  if (v.status !== 'ok') return `not-valid:${v.reason ?? v.status}`;
  if (v.scope.length !== 1 || v.scope[0] !== host) return 'not-for-this-site';
  const p = v.preview;
  if (tool === 'reveal') {
    // Reveal saves only an exception for this site: "Keep showing on <site>".
    const f = p?.hide[0];
    if (v.kind !== 'cosmetic' || !p || p.hide.length !== 1 || !f?.exception || f.action || p.dnr.length || p.scriptlets.length) return 'not-an-exception';
    return undefined;
  }
  if (v.kind === 'cosmetic') {
    const f = p?.hide[0];
    if (!p || p.hide.length !== 1 || p.dnr.length || p.scriptlets.length || p.cosmeticOff.length) return 'not-a-hiding-rule';
    if (!f || f.exception || f.action || (f.hosts.exclude?.length ?? 0) > 0) return 'not-a-hiding-rule';
    return undefined;
  }
  if (v.kind === 'network') {
    const r = p?.dnr[0];
    if (!p || p.dnr.length !== 1 || !r || r.action.type !== 'block' || r.priority !== USER_OFFSET + LIST.BLOCK) return 'not-a-block-rule';
    if (p.hide.length || p.cosmeticOff.length) return 'not-a-block-rule';
    return undefined;
  }
  return 'kind-not-allowed';
}

type Sender = chrome.runtime.MessageSender;

/** The tab's session, if the message comes from that tab's top frame and names its nonce. */
async function sessionFor(sender: Sender, nonce?: unknown): Promise<ToolSession | undefined> {
  const tabId = sender.tab?.id;
  if (tabId === undefined || sender.frameId !== 0) return undefined;
  const s = await getSession(tabId);
  if (!s) return undefined;
  if (nonce !== undefined && nonce !== s.nonce) return undefined;
  return s;
}

/** Messages from an injected tool. Returns undefined when the message is not one of them. */
export async function onToolMessage(m: { type?: string; nonce?: unknown; lines?: unknown }, sender: Sender): Promise<unknown> {
  switch (m.type) {
    case 'hz:tool.boot': {
      const s = await sessionFor(sender);
      if (!s) return { ok: false };
      return { ok: true, tool: s.tool, nonce: s.nonce, attr: s.attr, host: s.host, origin: s.origin, pageUrl: s.pageUrl, trusted: s.trusted, ...(s.hints ? { hints: s.hints } : {}) };
    }
    case 'hz:tool.save': {
      const s = await sessionFor(sender, m.nonce);
      if (!s || typeof m.nonce !== 'string') return { ok: false, reason: 'no-session' };
      if (s.trusted) return { ok: false, reason: 'trusted-site' };
      const lines = m.lines;
      if (!Array.isArray(lines) || lines.length === 0 || lines.length > 4) return { ok: false, reason: 'bad-lines' };
      if (!lines.every((l): l is string => typeof l === 'string' && l.trim().length > 0 && l.length <= 2_000 && !/[\r\n]/.test(l))) return { ok: false, reason: 'bad-lines' };
      const options = userCompileOptions(await loadResources(), {});
      for (const line of lines) {
        const why = lineAllowed(s.tool, await validateLine(line.trim(), options), s.host);
        if (why) return { ok: false, line, reason: why };
      }
      // Compile them together too: a regex Chromium refuses would only show up here.
      const unit = await compileLists([{ id: 'tool', text: lines.join('\n') }], options);
      for (const r of unit.dnr) {
        if (r.condition.regexFilter !== undefined) return { ok: false, reason: 'regex-not-allowed' };
      }
      await editUserFilters((t) => appendLines(t, lines, toolComment(new Date(), s.origin)), { what: s.tool, nonce: s.nonce });
      return { ok: true };
    }
    case 'hz:tool.explain': {
      // Which bundled filter hides an entry here, from the packaged cosmetic sources (section 19.9).
      const s = await sessionFor(sender, m.nonce);
      const items = (m as { items?: unknown }).items;
      if (!s || s.tool !== 'reveal' || !Array.isArray(items) || items.length > 200) return { ok: false };
      return { ok: true, items: await explain(items as { ruleset: string; entry: string }[], s.host) };
    }
    case 'hz:tool.remove': {
      // Reveal deletes one of the user's own hiding rules for this site.
      const s = await sessionFor(sender, m.nonce);
      const selector = (m as { selector?: unknown }).selector;
      if (!s || s.tool !== 'reveal' || typeof selector !== 'string' || selector.length > 8_000) return { ok: false, reason: 'no-session' };
      const { text } = await getUserFilters();
      const lines = text.split('\n');
      const ns: number[] = [];
      for (const [i, raw] of lines.entries()) {
        const l = raw.trim();
        const sep = l.indexOf('##');
        if (sep <= 0 || l.slice(sep + 2) !== selector) continue;
        const hosts = l.slice(0, sep).split(',').map((x) => x.trim());
        if (hosts.length === 1 && hosts[0] === s.host) ns.push(i + 1);
        else if (hosts.includes(s.host)) return { ok: false, reason: 'shared-rule' };
      }
      if (!ns.length) return { ok: false, reason: 'not-found' };
      await editUserFilters((t) => removeLines(t, ns), { what: s.tool, nonce: s.nonce });
      return { ok: true };
    }
    case 'hz:tool.undo': {
      const s = await sessionFor(sender, m.nonce);
      if (!s) return { ok: false };
      return { ok: await undoUserFilters(s.nonce) };
    }
    case 'hz:tool.done': {
      const s = await sessionFor(sender, m.nonce);
      if (s && sender.tab?.id !== undefined) await endSession(sender.tab.id);
      return { ok: !!s };
    }
    default:
      return undefined;
  }
}

/**
 * The right-click item (section 19.5) is browser state derived from the
 * configuration; the reconciler calls this on every run. update() fails for a
 * missing item, so it doubles as the existence check.
 */
export async function applyContextMenu(wanted: boolean): Promise<void> {
  const title = chrome.i18n.getMessage('menuBlockElement') || 'Block element…';
  const exists = await new Promise<boolean>((resolve) => chrome.contextMenus.update(MENU_ID, { title }, () => resolve(!chrome.runtime.lastError)));
  if (wanted && !exists) {
    await new Promise<void>((resolve, reject) =>
      chrome.contextMenus.create(
        { id: MENU_ID, title, contexts: ['page', 'frame', 'link', 'image', 'video', 'audio', 'selection'], documentUrlPatterns: ['http://*/*', 'https://*/*'] },
        () => {
          const e = chrome.runtime.lastError;
          if (e && !/duplicate/i.test(e.message ?? '')) reject(new Error(e.message));
          else resolve();
        },
      ),
    );
  } else if (!wanted && exists) {
    await chrome.contextMenus.remove(MENU_ID).catch(() => undefined);
  }
}

/** For hz:tool.explain: per item, the bundled filter, its list and line, or null. */
async function explain(items: { ruleset: string; entry: string }[], host: string): Promise<({ filter: string; list: string; line: number } | null)[]> {
  const index = await loadRulesetIndex();
  const sources = new Map<string, Promise<(HideFilter & { src: string })[]>>();
  const load = (id: string) => {
    let p = sources.get(id);
    if (!p) {
      p = fetch(chrome.runtime.getURL(`content/source/${encodeURIComponent(id)}.json.gz`))
        .then((r) => (r.ok ? new Response(r.body!.pipeThrough(new DecompressionStream('gzip'))).json() : { hide: [] }))
        .then((c: { hide?: (HideFilter & { src: string })[] }) => c.hide ?? [])
        .catch(() => []);
      sources.set(id, p);
    }
    return p;
  };
  const covers = (h: string) => h === host || host.endsWith(`.${h}`) || (h.endsWith('.*') && (`.${host}`.includes(`.${h.slice(0, -2)}.`)));
  const out: ({ filter: string; list: string; line: number } | null)[] = [];
  for (const it of items) {
    if (typeof it?.ruleset !== 'string' || typeof it.entry !== 'string') {
      out.push(null);
      continue;
    }
    const hide = await load(it.ruleset);
    const f = hide.find((x) => !x.exception && JSON.stringify(entryOf(x)) === it.entry && ((x.hosts.include ?? []).length === 0 || (x.hosts.include ?? []).some(covers)));
    if (!f) {
      out.push(null);
      continue;
    }
    const [listId, line] = f.src.split(':');
    const list = index.rulesets.flatMap((r) => r.lists ?? []).find((l) => l.id === listId)?.title ?? listId ?? it.ruleset;
    const hostsPart = [...(f.hosts.include ?? []), ...(f.hosts.exclude ?? []).map((x) => `~${x}`)].join(',');
    out.push({ filter: `${hostsPart}${f.procedural ? '#?#' : '##'}${f.selector}`, list, line: Number(line) || 0 });
  }
  return out;
}
