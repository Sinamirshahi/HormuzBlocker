// Reveal (DESIGN.md section 19.9): shows what is hidden on this page and which
// filter hides it, and lets the user keep an element visible on this site
// (an exception) or delete their own rule. Quitting hides everything again,
// except what the user chose to keep.

import type { Tools } from '../cosmetic.ts';
import type { Entry } from '../runtime.ts';
import { h, msg, trusted } from './dom.ts';
import type { Overlay } from './overlay.ts';
import type { Boot } from './picker.ts';

interface Row {
  entry: Entry;
  selector: string;
  sources: string[];
  elements: Element[];
  /** From hz:tool.explain, for filters of bundled lists. */
  filter?: string;
  list?: string;
  line?: number;
  done?: 'kept' | 'deleted';
}

export class Reveal {
  private rows: Row[] = [];

  constructor(
    private readonly ov: Overlay,
    private readonly boot: Boot,
    private readonly tools: Tools | undefined,
    private readonly finish: () => void,
  ) {}

  state(): { mode: string; rows: { selector: string; sources: string[]; count: number; filter?: string; list?: string; line?: number; done?: string }[] } {
    return {
      mode: 'reveal',
      rows: this.rows.map((r) => ({
        selector: r.selector,
        sources: r.sources,
        count: r.elements.length,
        ...(r.filter ? { filter: r.filter } : {}),
        ...(r.list ? { list: r.list } : {}),
        ...(r.line ? { line: r.line } : {}),
        ...(r.done ? { done: r.done } : {}),
      })),
    };
  }

  onKey(_e: KeyboardEvent): boolean {
    return false;
  }

  async start(): Promise<void> {
    this.ov.setCatch(false);
    const applied = this.tools?.applied().filter((a) => a.elements.length > 0) ?? [];
    this.rows = applied.map((a) => ({ entry: a.entry, selector: typeof a.entry === 'string' ? a.entry : a.entry.s, sources: a.sources, elements: a.elements }));
    this.tools?.suspend();
    this.ov.highlight(
      this.rows.flatMap((r) => r.elements),
      undefined,
      true,
    );
    this.render();
    const ask = this.rows.flatMap((r) => r.sources.filter((s) => s !== 'user').map((ruleset) => ({ ruleset, entry: JSON.stringify(r.entry) })));
    if (ask.length) {
      const res = (await chrome.runtime.sendMessage({ type: 'hz:tool.explain', nonce: this.boot.nonce, items: ask.slice(0, 200) }).catch(() => undefined)) as
        | { ok: true; items: ({ filter: string; list: string; line: number } | null)[] }
        | undefined;
      if (res?.ok) {
        let k = 0;
        for (const r of this.rows) {
          for (const s of r.sources) {
            if (s === 'user') continue;
            const x = res.items[k++];
            if (x && !r.filter) Object.assign(r, x);
          }
        }
        this.render();
      }
    }
  }

  quit(): void {
    this.tools?.resume();
  }

  private render(): void {
    const elements = this.rows.reduce((n, r) => n + r.elements.length, 0);
    const parts: (Node | null)[] = [h('h2', { text: msg('revealTitle', this.boot.host) })];
    if (!this.rows.length) {
      parts.push(h('p', { 'data-hz': 'nothing', text: msg('revealNothing') }));
    } else {
      parts.push(h('p', { 'data-hz': 'summary', text: msg('revealSummary', elements, this.rows.length) }));
      const list = h('ul', { class: 'rows' });
      this.rows.forEach((r, i) => {
        const user = r.sources.includes('user') && r.sources.length === 1;
        const where = user ? msg('revealMine') : r.list ? msg('revealListLine', r.list, r.line ?? 0) : r.sources.join(', ');
        const button = r.done
          ? h('span', { class: 'muted', text: msg(r.done === 'kept' ? 'revealKept' : 'revealDeleted') })
          : user
            ? h('button', { type: 'button', 'data-hz': `delete-${i}`, onclick: trusted(() => void this.remove(r)) }, msg('revealDelete'))
            : h('button', { type: 'button', 'data-hz': `keep-${i}`, onclick: trusted(() => void this.keep(r)) }, msg('revealKeep', this.boot.host));
        list.append(
          h(
            'li',
            { 'data-hz': `row-${i}` },
            h('code', { text: r.filter ?? `${this.boot.host}##${r.selector}` }),
            h('div', { class: 'muted', text: `${where} · ${msg('revealCount', r.elements.length)}` }),
            button,
            r.done ? h('button', { type: 'button', 'data-hz': `undo-${i}`, onclick: trusted(() => void this.undo(r)) }, msg('pickerUndo')) : null,
          ),
        );
      });
      parts.push(list);
    }
    parts.push(h('div', { class: 'buttons' }, h('button', { type: 'button', class: 'primary', 'data-hz': 'done', onclick: trusted(() => this.finish()) }, msg('zapperDone'))));
    parts.push(h('p', { class: 'warn', 'data-hz': 'error', hidden: true }));
    this.ov.panel.replaceChildren(...parts.filter((n): n is Node => n !== null));
  }

  private fail(reason: string): void {
    const e = this.ov.panel.querySelector<HTMLElement>('[data-hz="error"]');
    if (!e) return;
    e.hidden = false;
    e.textContent = msg('pickerSaveFailed', reason);
  }

  /** "Keep showing on <site>": the exception host#@#selector, saved and applied at once. */
  private async keep(r: Row): Promise<void> {
    const line = `${this.boot.host}#@#${r.selector}`;
    const res = (await chrome.runtime.sendMessage({ type: 'hz:tool.save', nonce: this.boot.nonce, lines: [line] }).catch((e: unknown) => ({ ok: false, reason: String(e) }))) as { ok: boolean; reason?: string } | undefined;
    if (!res?.ok) return this.fail(res?.reason ?? '');
    this.tools?.except(r.entry);
    r.done = 'kept';
    this.render();
  }

  /** The user's own rule: delete it (undoable). */
  private async remove(r: Row): Promise<void> {
    const res = (await chrome.runtime.sendMessage({ type: 'hz:tool.remove', nonce: this.boot.nonce, selector: r.selector }).catch((e: unknown) => ({ ok: false, reason: String(e) }))) as { ok: boolean; reason?: string } | undefined;
    if (!res?.ok) return this.fail(res?.reason ?? '');
    this.tools?.except(r.entry);
    r.done = 'deleted';
    this.render();
  }

  private async undo(r: Row): Promise<void> {
    const res = (await chrome.runtime.sendMessage({ type: 'hz:tool.undo', nonce: this.boot.nonce }).catch(() => undefined)) as { ok?: boolean } | undefined;
    if (!res?.ok) return this.fail('undo');
    this.tools?.unexcept(r.entry);
    delete r.done;
    this.render();
  }
}
