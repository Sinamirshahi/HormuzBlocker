// The overlay the page tools draw in (DESIGN.md section 19.6): a host element
// in the top layer (popover), carrying a random attribute that a user-origin
// stylesheet from the worker fixes in place, with all UI in a closed shadow
// root.

import { h } from './dom.ts';

const MAX_BOXES = 200;

const CSS = `
.layer { position: fixed; inset: 0; pointer-events: none; }
.layer.catch { pointer-events: auto; cursor: crosshair; }
.box { position: fixed; pointer-events: none; box-sizing: border-box; outline: 2px solid #d92d20; background: rgba(217, 45, 32, 0.14); }
.box.dashed { outline-style: dashed; background: rgba(23, 92, 211, 0.10); outline-color: #175cd3; }
.box.target { outline-width: 3px; }
.panel { position: fixed; right: 16px; bottom: 16px; width: 360px; max-width: calc(100vw - 32px); max-height: 75vh; overflow: auto; pointer-events: auto; cursor: default;
  box-sizing: border-box; padding: 12px 14px; border: 1px solid #d0d5dd; border-radius: 10px; background: #fff; color: #101828;
  font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; text-align: left; box-shadow: 0 10px 32px rgba(16, 24, 40, 0.28); }
.panel.left { right: auto; left: 16px; }
.panel[hidden] { display: none; }
h2 { margin: 0 0 4px; font-size: 14px; font-weight: 650; }
p { margin: 4px 0; }
.muted { color: #667085; }
.warn { margin: 6px 0; padding: 5px 7px; border-radius: 6px; background: #fffaeb; color: #93370d; }
.cands { margin: 6px 0; }
.cands label, .net label { display: flex; gap: 6px; align-items: baseline; margin: 3px 0; word-break: break-all; }
code { font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
input[type=range] { width: 100%; margin: 4px 0; }
textarea { width: 100%; box-sizing: border-box; min-height: 4.5em; font: 12px ui-monospace, monospace; }
details { margin: 6px 0; }
.buttons { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
button { font: inherit; padding: 5px 11px; border: 1px solid #d0d5dd; border-radius: 6px; background: #f9fafb; color: inherit; cursor: pointer; }
button.primary { background: #b42318; border-color: #b42318; color: #fff; }
button:disabled { opacity: 0.5; cursor: default; }
.row { display: flex; gap: 8px; align-items: center; }
ul.rows { list-style: none; margin: 6px 0; padding: 0; }
ul.rows li { margin: 8px 0; padding-bottom: 6px; border-bottom: 1px solid #eaecf0; }
ul.rows code { display: block; word-break: break-all; }
@media (prefers-color-scheme: dark) {
  .panel { background: #1d2939; color: #f2f4f7; border-color: #475467; }
  .muted { color: #98a2b3; }
  button { background: #344054; border-color: #475467; }
  .warn { background: #4e1d09; color: #fec84b; }
}`;

export class Overlay {
  readonly host: HTMLDivElement;
  readonly root: ShadowRoot;
  readonly layer: HTMLDivElement;
  readonly panel: HTMLDivElement;
  private readonly boxes: HTMLDivElement;
  private tracked: { els: Element[]; target?: Element; dashed: boolean } = { els: [], dashed: false };
  private observer?: MutationObserver;
  private reattached = false;
  private frame = 0;
  private readonly onMove = () => this.schedule();

  constructor(
    attr: string,
    private readonly onGone: () => void,
  ) {
    this.host = document.createElement('div');
    this.host.setAttribute(attr, '');
    this.host.popover = 'manual';
    this.root = this.host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    this.root.adoptedStyleSheets = [sheet];
    this.layer = h('div', { class: 'layer' });
    this.boxes = h('div');
    this.panel = h('div', { class: 'panel', role: 'dialog' });
    this.root.append(this.layer, this.boxes, this.panel);
  }

  /** Into the top layer; inside the page's open modal dialog if there is one, or it would be inert. */
  mount(): void {
    const modal = [...document.querySelectorAll('dialog')].filter((d) => d.matches(':modal')).pop();
    (modal ?? document.documentElement).append(this.host);
    this.host.showPopover();
    this.observer = new MutationObserver(() => {
      if (this.host.isConnected) return;
      if (this.reattached) return this.onGone();
      this.reattached = true;
      document.documentElement.append(this.host);
      this.host.showPopover();
    });
    this.observer.observe(document.documentElement, { childList: true, subtree: true });
    addEventListener('scroll', this.onMove, true);
    addEventListener('resize', this.onMove);
  }

  destroy(): void {
    this.observer?.disconnect();
    removeEventListener('scroll', this.onMove, true);
    removeEventListener('resize', this.onMove);
    cancelAnimationFrame(this.frame);
    this.host.remove();
  }

  /** Whether the layer takes the pointer (hover modes) or lets the page have it. */
  setCatch(on: boolean): void {
    this.layer.classList.toggle('catch', on);
  }

  /** The page element under a point, never the overlay, html or body. */
  hitTest(x: number, y: number): Element | undefined {
    return document.elementsFromPoint(x, y).find((e) => e !== this.host && e !== document.documentElement && e !== document.body);
  }

  /** Outlines these elements (at most 200), keeping the outlines on them while the page scrolls. */
  highlight(els: Element[], target?: Element, dashed = false): void {
    this.tracked = { els: els.slice(0, MAX_BOXES), dashed, ...(target ? { target } : {}) };
    this.draw();
  }

  /** Moves the panel to the left when it would cover the target. */
  placePanel(target?: Element): void {
    if (!target) return this.panel.classList.remove('left');
    const r = target.getBoundingClientRect();
    const p = this.panel.getBoundingClientRect();
    const overlaps = r.right > innerWidth - p.width - 32 && r.bottom > innerHeight - p.height - 32;
    this.panel.classList.toggle('left', overlaps);
  }

  private schedule(): void {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.draw());
  }

  private draw(): void {
    const { els, target, dashed } = this.tracked;
    this.boxes.replaceChildren(
      ...els.map((el) => {
        const r = el.getBoundingClientRect();
        const box = h('div', { class: `box${dashed ? ' dashed' : ''}${el === target ? ' target' : ''}` });
        box.style.left = `${r.left}px`;
        box.style.top = `${r.top}px`;
        box.style.width = `${r.width}px`;
        box.style.height = `${r.height}px`;
        return box;
      }),
    );
  }
}
