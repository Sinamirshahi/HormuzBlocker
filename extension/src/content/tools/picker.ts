// The picker (DESIGN.md section 19.7): point at an element, choose how wide
// the rule should be, and hide it on this site for good, or once.

import type { Tools } from '../cosmetic.ts';
import type { Entry } from '../runtime.ts';
import { candidates, networkCandidates, resourceType, type Candidate, type Described, type Probe } from './candidates.ts';
import { h, msg, trusted } from './dom.ts';
import type { Overlay } from './overlay.ts';

export interface Hints {
  frameId?: number;
  frameUrl?: string;
  srcUrl?: string;
  linkUrl?: string;
  mediaType?: string;
}

export interface Boot {
  ok: true;
  tool: 'picker' | 'zapper' | 'reveal';
  nonce: string;
  attr: string;
  host: string;
  origin: string;
  pageUrl: string;
  trusted: boolean;
  hints?: Hints;
}

const MAX_CHAIN = 10;
const ATTRS = ['data-testid', 'data-test', 'data-component', 'aria-label', 'role', 'name', 'title', 'alt', 'src', 'href'];
const RESOURCE_TAGS = 'img,video,audio,source,iframe,embed,object';

/** The data candidates.ts works on, for one element. */
export function describe(el: Element): Described {
  const tag = el.localName;
  const attrs: [string, string][] = [];
  for (const name of ATTRS) {
    let v = el.getAttribute(name);
    if (v === null) continue;
    if (name === 'src' || name === 'href') {
      try {
        const u = new URL(v, document.baseURI);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
        const first = u.pathname.split('/').filter(Boolean)[0];
        v = `${u.origin}/${first ? `${first}` : ''}`;
      } catch {
        continue;
      }
    }
    if (v.length === 0 || v.length > 60) continue;
    attrs.push([name, v]);
  }
  const parent = el.parentElement;
  const same = parent ? [...parent.children].filter((c) => c.localName === tag) : [el];
  return { tag, ...(el.id ? { id: el.id } : {}), classes: [...el.classList], attrs, nthOfType: same.indexOf(el) + 1, sameTagSiblings: same.length };
}

/** From the clicked element up to (not including) body. */
function chainOf(el: Element): Element[] {
  const out: Element[] = [];
  for (let e: Element | null = el; e && e !== document.body && e !== document.documentElement && out.length < MAX_CHAIN; e = e.parentElement) out.push(e);
  return out;
}

/** Climbs while the parent has the same box (within 4 px): an ad's wrapper rather than the image in it. */
function firstTargetIndex(chain: Element[]): number {
  let i = 0;
  while (i + 1 < chain.length) {
    const a = chain[i]!.getBoundingClientRect();
    const b = chain[i + 1]!.getBoundingClientRect();
    const same = Math.abs(a.left - b.left) <= 4 && Math.abs(a.top - b.top) <= 4 && Math.abs(a.right - b.right) <= 4 && Math.abs(a.bottom - b.bottom) <= 4;
    if (!same) break;
    i++;
  }
  return i;
}

/** The outermost shadow host, for an element inside a shadow tree. */
export function outermost(el: Element): Element {
  let e = el;
  for (let root = e.getRootNode(); root instanceof ShadowRoot; root = e.getRootNode()) e = root.host;
  return e;
}

/** The element a right-click or the menu's hints point at (section 19.5). */
export function initialTarget(tools: Tools | undefined, hints: Hints | undefined): Element | undefined {
  const inFrame = hints?.frameId !== undefined && hints.frameId !== 0;
  const ctx = tools?.ctx;
  if (!inFrame && ctx && Date.now() - ctx.at < 30_000) {
    const el = ctx.el.deref();
    if (el?.isConnected) return outermost(el);
  }
  const resolve = (u: string | null | undefined) => {
    try {
      return u ? new URL(u, document.baseURI).href : '';
    } catch {
      return '';
    }
  };
  const visible = (els: Element[]) => {
    const vis = els.filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!ctx) return vis[0];
    const dist = (e: Element) => {
      const r = e.getBoundingClientRect();
      return Math.hypot(r.left + r.width / 2 - ctx.x, r.top + r.height / 2 - ctx.y);
    };
    return vis.sort((a, b) => dist(a) - dist(b))[0];
  };
  if (inFrame && hints?.frameUrl) {
    const want = resolve(hints.frameUrl);
    const f = visible([...document.querySelectorAll('iframe,frame')].filter((e) => resolve(e.getAttribute('src')) === want));
    if (f) return f;
  }
  if (hints?.srcUrl) {
    const want = resolve(hints.srcUrl);
    const m = visible(
      [...document.querySelectorAll('img,video,audio,source')].filter((e) => {
        const media = e as HTMLMediaElement & HTMLImageElement;
        return media.currentSrc === want || resolve(e.getAttribute('src')) === want;
      }),
    );
    if (m) return m.localName === 'source' && m.parentElement ? m.parentElement : m;
  }
  if (hints?.linkUrl) {
    const want = resolve(hints.linkUrl);
    const a = visible([...document.querySelectorAll('a[href]')].filter((e) => resolve(e.getAttribute('href')) === want));
    if (a) return a;
  }
  return undefined;
}

export interface PickerApi {
  /** Lines that would be saved now, for tests. */
  lines(): string[];
  state(): { mode: string; selector?: string; count?: number; candidates?: Candidate[]; index?: number; generated?: boolean; warnings?: string[]; network?: string[]; canHide?: boolean };
}

export class Picker implements PickerApi {
  private mode: 'hover' | 'selected' | 'saved' = 'hover';
  private hoverEl: Element | undefined;
  private hoverStack: Element[] = [];
  private chain: Element[] = [];
  private described: Described[] = [];
  private index = 0;
  private cand = 0;
  private list: Candidate[] = [];
  private generated = false;
  private warnings: string[] = [];
  private network: string[] = [];
  private netChoice = 0;
  private stopLoading = false;
  private editedText: string | undefined;
  private preview: CSSStyleSheet | undefined;
  private readonly ids = new WeakMap<Element, number>();
  private nextId = 1;

  constructor(
    private readonly ov: Overlay,
    private readonly boot: Boot,
    private readonly tools: Tools | undefined,
    private readonly finish: () => void,
  ) {
    ov.layer.addEventListener('pointermove', (e) => this.onMove(e));
    ov.layer.addEventListener(
      'click',
      trusted((e) => {
        e.preventDefault();
        if (this.mode === 'hover' && this.hoverEl) this.select(this.hoverEl);
      }),
    );
  }

  start(initial: Element | undefined): void {
    if (initial) this.select(initial);
    else this.hover();
  }

  /** Keys while the picker is open; true if handled. */
  onKey(e: KeyboardEvent): boolean {
    if (this.mode === 'hover') {
      if (e.key === 'ArrowUp' && this.hoverEl?.parentElement && this.hoverEl.parentElement !== document.body) {
        this.hoverStack.push(this.hoverEl);
        this.setHover(this.hoverEl.parentElement);
        return true;
      }
      if (e.key === 'ArrowDown' && this.hoverStack.length) {
        this.setHover(this.hoverStack.pop()!);
        return true;
      }
      if (e.key === 'Enter' && this.hoverEl) {
        this.select(this.hoverEl);
        return true;
      }
    } else if (this.mode === 'selected' && e.key === 'Enter' && e.isTrusted) {
      void this.save();
      return true;
    }
    return false;
  }

  lines(): string[] {
    if (this.editedText !== undefined) return this.editedText.split('\n').map((l) => l.trim()).filter(Boolean);
    const sel = this.list[this.cand]?.selector;
    if (!sel) return [];
    const out = [`${this.boot.host}##${sel}`];
    const net = this.network[this.netChoice];
    if (this.stopLoading && net) out.push(net);
    return out;
  }

  state(): ReturnType<PickerApi['state']> {
    const c = this.list[this.cand];
    return {
      mode: this.mode,
      ...(c ? { selector: c.selector, count: c.count } : {}),
      candidates: this.list,
      index: this.index,
      generated: this.generated,
      warnings: this.warnings,
      network: this.network,
      canHide: !this.boot.trusted && this.lines().length > 0,
    };
  }

  quit(): void {
    this.setPreview(false);
  }

  // ---- hover

  private hover(): void {
    this.mode = 'hover';
    this.setPreview(false);
    this.ov.setCatch(true);
    this.ov.highlight([]);
    this.ov.panel.replaceChildren(
      h('h2', { text: msg('pickerTitle', this.boot.host) }),
      h('p', { class: 'muted', text: msg('pickerHint') }),
      h('div', { class: 'buttons' }, h('button', { type: 'button', 'data-hz': 'cancel', onclick: trusted(() => this.finish()) }, msg('pickerCancel'))),
    );
  }

  private onMove(e: PointerEvent): void {
    if (this.mode !== 'hover') return;
    const el = this.ov.hitTest(e.clientX, e.clientY);
    if (el && el !== this.hoverEl) {
      this.hoverStack = [];
      this.setHover(el);
    }
  }

  private setHover(el: Element): void {
    this.hoverEl = el;
    this.ov.highlight([el], el);
  }

  // ---- selected

  private select(el: Element): void {
    this.mode = 'selected';
    this.ov.setCatch(false);
    this.chain = chainOf(outermost(el));
    if (this.chain.length === 0) return this.hover();
    this.described = this.chain.map(describe);
    this.index = firstTargetIndex(this.chain);
    this.compute();
    this.render();
  }

  private probe: Probe = (sel) => {
    let els: Element[];
    try {
      els = [...document.querySelectorAll(sel)];
    } catch {
      return null;
    }
    const target = this.chain[this.index];
    const ids = els.map((e) => {
      let id = this.ids.get(e);
      if (id === undefined) this.ids.set(e, (id = this.nextId++));
      return id;
    });
    return {
      count: els.length,
      key: ids.length > 2_000 ? `n${ids.length}:${ids.slice(0, 50).join(',')}` : ids.join(','),
      includesTarget: !!target && els.includes(target),
      matchesRoot: els.some((e) => e === document.documentElement || e === document.body || e === this.ov.host),
    };
  };

  private compute(): void {
    const rarity = (cls: string) => document.getElementsByClassName(cls).length;
    const r = candidates(this.described, this.index, this.probe, rarity);
    this.list = r.list;
    this.generated = r.generated;
    this.cand = 0;
    this.editedText = undefined;
    this.computeNetwork();
    this.computeWarnings();
  }

  private computeNetwork(): void {
    const target = this.chain[this.index];
    this.network = [];
    this.netChoice = 0;
    if (!target) return;
    const res = [target, ...target.querySelectorAll(RESOURCE_TAGS)].find((e) => e.matches(RESOURCE_TAGS));
    if (!res) return;
    const type = resourceType(res.localName);
    const m = res as HTMLImageElement & HTMLMediaElement & HTMLObjectElement;
    const url = m.currentSrc || m.getAttribute('src') || m.getAttribute('data') || '';
    if (!type || !url) return;
    let abs: string;
    try {
      abs = new URL(url, document.baseURI).href;
    } catch {
      return;
    }
    this.network = networkCandidates(abs, type, this.boot.host, this.boot.pageUrl);
  }

  private computeWarnings(): void {
    this.warnings = [];
    const c = this.list[this.cand];
    if (!c) {
      this.warnings.push(msg('pickerNothing'));
      return;
    }
    if (this.generated) this.warnings.push(msg('pickerGenerated'));
    let area = 0;
    try {
      for (const e of document.querySelectorAll(c.selector)) {
        const r = e.getBoundingClientRect();
        area += Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      }
    } catch {
      /* the selector was checked already */
    }
    if (c.count > 20 || area > (innerWidth * innerHeight) / 2) this.warnings.push(msg('pickerWide'));
  }

  private matches(): Element[] {
    const sel = this.list[this.cand]?.selector;
    if (!sel) return [];
    try {
      return [...document.querySelectorAll(sel)];
    } catch {
      return [];
    }
  }

  private setPreview(on: boolean): void {
    if (this.preview) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== this.preview);
      this.preview = undefined;
    }
    const sel = this.list[this.cand]?.selector;
    if (on && sel) {
      this.preview = new CSSStyleSheet();
      this.preview.replaceSync(`${sel}{display:none!important}`);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, this.preview];
    }
  }

  private render(): void {
    const target = this.chain[this.index];
    const c = this.list[this.cand];
    const canHide = !this.boot.trusted && this.lines().length > 0;
    this.ov.highlight(this.preview ? [] : this.matches(), target);

    const size = h('input', {
      type: 'range',
      min: '0',
      max: String(this.chain.length - 1),
      value: String(this.index),
      'data-hz': 'size',
      'aria-label': msg('pickerSize'),
      oninput: (e: Event) => {
        if (!e.isTrusted) return;
        this.index = Number((e.target as HTMLInputElement).value);
        this.compute();
        this.render();
      },
    });

    const cands = h(
      'div',
      { class: 'cands', role: 'radiogroup' },
      ...this.list.map((cd, i) =>
        h(
          'label',
          {},
          h('input', {
            type: 'radio',
            name: 'cand',
            checked: i === this.cand,
            'data-hz': `cand-${i}`,
            onchange: (e: Event) => {
              if (!e.isTrusted) return;
              this.cand = i;
              this.editedText = undefined;
              this.computeWarnings();
              this.render();
            },
          }),
          h('span', {}, h('b', { text: msg(`pickerKind_${cd.kind}`) }), ' ', h('code', { text: cd.selector }), ' ', h('span', { class: 'muted', text: `(${cd.count})` })),
        ),
      ),
    );

    const net = this.network.length
      ? h(
          'div',
          { class: 'net' },
          h(
            'label',
            {},
            h('input', {
              type: 'checkbox',
              checked: this.stopLoading,
              'data-hz': 'stop-loading',
              onchange: (e: Event) => {
                if (!e.isTrusted) return;
                this.stopLoading = (e.target as HTMLInputElement).checked;
                this.editedText = undefined;
                this.render();
              },
            }),
            h('span', { text: msg('pickerStopLoading') }),
          ),
          this.stopLoading
            ? h(
                'div',
                {},
                ...this.network.map((n, i) =>
                  h(
                    'label',
                    {},
                    h('input', {
                      type: 'radio',
                      name: 'net',
                      checked: i === this.netChoice,
                      'data-hz': `net-${i}`,
                      onchange: (e: Event) => {
                        if (!e.isTrusted) return;
                        this.netChoice = i;
                        this.editedText = undefined;
                        this.render();
                      },
                    }),
                    h('code', { text: n }),
                  ),
                ),
              )
            : null,
        )
      : null;

    const text = h('textarea', {
      'data-hz': 'text',
      spellcheck: false,
      value: this.lines().join('\n'),
      oninput: (e: Event) => {
        if (!e.isTrusted) return;
        this.editedText = (e.target as HTMLTextAreaElement).value;
      },
    });

    const parts: (Node | null)[] = [
      h('h2', { text: msg('pickerTitle', this.boot.host) }),
      h('p', { 'data-hz': 'count', text: c ? msg('pickerCount', c.count) : msg('pickerNothing') }),
      h('label', { class: 'muted', text: msg('pickerSize') }),
      size,
      cands,
      ...this.warnings.map((w) => h('p', { class: 'warn', 'data-hz': 'warning', text: w })),
      net,
      h('details', { open: this.editedText !== undefined }, h('summary', { text: msg('pickerEditText') }), text),
      h(
        'label',
        { class: 'row' },
        h('input', {
          type: 'checkbox',
          checked: !!this.preview,
          'data-hz': 'preview',
          onchange: (e: Event) => {
            if (!e.isTrusted) return;
            this.setPreview((e.target as HTMLInputElement).checked);
            this.render();
          },
        }),
        h('span', { text: msg('pickerPreview') }),
      ),
      this.boot.trusted ? h('p', { class: 'warn', 'data-hz': 'trusted', text: msg('pickerTrustedSite') }) : null,
      h(
        'div',
        { class: 'buttons' },
        h('button', { type: 'button', class: 'primary', 'data-hz': 'hide', disabled: !canHide, onclick: trusted(() => void this.save()) }, msg('pickerHide')),
        h('button', { type: 'button', 'data-hz': 'once', onclick: trusted(() => this.once()) }, msg('pickerOnce')),
        h('button', { type: 'button', 'data-hz': 'again', onclick: trusted(() => this.hover()) }, msg('pickerAgain')),
        h('button', { type: 'button', 'data-hz': 'cancel', onclick: trusted(() => this.finish()) }, msg('pickerCancel')),
      ),
      h('p', { class: 'warn', 'data-hz': 'error', hidden: true }),
    ];
    this.ov.panel.replaceChildren(...parts.filter((n): n is Node => n !== null));
    this.ov.placePanel(target);
  }

  /** "Just this once": remove the element until the page reloads, and quit. */
  private once(): void {
    this.setPreview(false);
    this.chain[this.index]?.remove();
    this.finish();
  }

  private async save(): Promise<void> {
    if (this.boot.trusted) return;
    const lines = this.lines();
    if (!lines.length) return;
    const res = (await chrome.runtime.sendMessage({ type: 'hz:tool.save', nonce: this.boot.nonce, lines }).catch((e: unknown) => ({ ok: false, reason: String(e) }))) as
      | { ok: true }
      | { ok: false; line?: string; reason: string }
      | undefined;
    if (!res?.ok) {
      const err = this.ov.panel.querySelector<HTMLElement>('[data-hz="error"]');
      if (err) {
        err.hidden = false;
        err.textContent = msg('pickerSaveFailed', res && 'reason' in res ? res.reason : '');
      }
      return;
    }
    this.setPreview(false);
    const entries: Entry[] = lines.filter((l) => l.startsWith(`${this.boot.host}##`)).map((l) => l.slice(this.boot.host.length + 2));
    const fallback = new CSSStyleSheet();
    for (const e of entries) {
      if (this.tools) this.tools.add(e);
      else fallback.insertRule(`${e}{display:none!important}`);
    }
    if (!this.tools && entries.length) document.adoptedStyleSheets = [...document.adoptedStyleSheets, fallback];
    this.mode = 'saved';
    this.ov.highlight([]);
    const undo = h(
      'button',
      {
        type: 'button',
        'data-hz': 'undo',
        onclick: trusted(() => {
          void chrome.runtime.sendMessage({ type: 'hz:tool.undo', nonce: this.boot.nonce }).then((r: { ok?: boolean } | undefined) => {
            if (r?.ok) {
              for (const e of entries) this.tools?.remove(e);
              document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== fallback);
            }
            this.finish();
          });
        }),
      },
      msg('pickerUndo'),
    );
    this.ov.panel.replaceChildren(h('p', { 'data-hz': 'saved', text: msg('pickerSaved', this.boot.host) }), h('div', { class: 'buttons' }, undo));
    setTimeout(() => {
      if (this.mode === 'saved') this.finish();
    }, 6_000);
  }
}
