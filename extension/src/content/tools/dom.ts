// Small DOM helpers for the page tools' UI, which lives in a closed shadow
// root (DESIGN.md section 19.6). No framework: the tools are injected on
// demand and must stay small.

type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'text') el.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k in el && typeof v !== 'string') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

/** chrome.i18n with a fallback to the key, as in the extension's pages. */
export function msg(key: string, ...subs: (string | number)[]): string {
  return chrome.i18n.getMessage(key, subs.map(String)) || key;
}

/** A click handler that ignores clicks a page script made (section 19.6). */
export function trusted(fn: (ev: MouseEvent) => void): (ev: Event) => void {
  return (ev: Event) => {
    if (!ev.isTrusted) return;
    fn(ev as MouseEvent);
  };
}
