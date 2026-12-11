// The zapper (DESIGN.md section 19.8): click elements to remove them until
// the page reloads. Nothing is stored.

import { h, msg, trusted } from './dom.ts';
import type { Overlay } from './overlay.ts';
import { outermost } from './picker.ts';

interface Zapped {
  el: Element;
  parent: Node;
  next: Node | null;
}

const MAX_UNDO = 20;

export class Zapper {
  private hoverEl: Element | undefined;
  private readonly stack: Zapped[] = [];
  private scrollFix: CSSStyleSheet | undefined;

  constructor(
    private readonly ov: Overlay,
    private readonly finish: () => void,
  ) {
    ov.layer.addEventListener('pointermove', (e) => {
      const el = ov.hitTest(e.clientX, e.clientY);
      if (el && el !== this.hoverEl) {
        this.hoverEl = outermost(el);
        ov.highlight([this.hoverEl], this.hoverEl);
      }
    });
    ov.layer.addEventListener(
      'click',
      trusted((e) => {
        e.preventDefault();
        if (this.hoverEl) this.zap(this.hoverEl);
      }),
    );
  }

  start(): void {
    this.ov.setCatch(true);
    this.render();
  }

  onKey(e: KeyboardEvent): boolean {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      this.undo();
      return true;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace' || e.key === 'Enter') && this.hoverEl) {
      this.zap(this.hoverEl);
      return true;
    }
    return false;
  }

  state(): { zapped: number } {
    return { zapped: this.stack.length };
  }

  quit(): void {
    /* the scroll fix stays: the overlay it undid is gone until the reload */
  }

  zap(el: Element): void {
    if (el === document.documentElement || el === document.body || !el.parentNode) return;
    const covering = this.coversWindow(el);
    this.stack.push({ el, parent: el.parentNode, next: el.nextSibling });
    if (this.stack.length > MAX_UNDO) this.stack.shift();
    el.remove();
    this.hoverEl = undefined;
    this.ov.highlight([]);
    if (covering) this.fixScroll();
    this.render();
  }

  private undo(): void {
    const z = this.stack.pop();
    if (!z) return;
    z.parent.insertBefore(z.el, z.next?.parentNode === z.parent ? z.next : null);
    this.render();
  }

  /** A fixed or sticky element covering at least half of the window: usually a scroll-locking overlay. */
  private coversWindow(el: Element): boolean {
    const pos = getComputedStyle(el).position;
    if (pos !== 'fixed' && pos !== 'sticky') return false;
    const r = el.getBoundingClientRect();
    const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
    const hgt = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
    return w * hgt >= (innerWidth * innerHeight) / 2;
  }

  private fixScroll(): void {
    const locked = [document.documentElement, document.body].some((e) => e && getComputedStyle(e).overflowY === 'hidden');
    if (!locked || this.scrollFix) return;
    this.scrollFix = new CSSStyleSheet();
    this.scrollFix.replaceSync('html,body{overflow:auto!important}');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, this.scrollFix];
  }

  private render(): void {
    this.ov.panel.replaceChildren(
      h('h2', { text: msg('zapperTitle') }),
      h('p', { class: 'muted', text: msg('zapperHint') }),
      h('p', { 'data-hz': 'zapped', text: msg('zapperCount', this.stack.length) }),
      h(
        'div',
        { class: 'buttons' },
        h('button', { type: 'button', 'data-hz': 'undo', disabled: this.stack.length === 0, onclick: trusted(() => this.undo()) }, msg('zapperUndo')),
        h('button', { type: 'button', class: 'primary', 'data-hz': 'done', onclick: trusted(() => this.finish()) }, msg('zapperDone')),
      ),
    );
  }
}
