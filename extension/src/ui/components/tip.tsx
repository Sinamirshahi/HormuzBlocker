// A tooltip: a small bubble that explains a control, shown on hover and on
// keyboard focus, after a short pause. The bubble is a sibling of the
// control, so the control's own text stays what it is. Screen readers get
// the same text through the control's aria-description (callers set it).

import type { ComponentChildren } from 'preact';

export function Tip({ text, children, place = 'below', align = 'center', block = false }: { text: string; children: ComponentChildren; place?: 'below' | 'above'; align?: 'start' | 'center' | 'end'; block?: boolean }) {
  return (
    <span class={`tip-wrap tip-${place} tip-${align}${block ? ' tip-block' : ''}`}>
      {children}
      <span class="tip" aria-hidden="true">
        {text}
      </span>
    </span>
  );
}

/** A small "?" that only explains (for labels that are not buttons). */
export function HelpDot({ text, label, place = 'below', align = 'end' }: { text: string; label: string; place?: 'below' | 'above'; align?: 'start' | 'center' | 'end' }) {
  return (
    <Tip text={text} place={place} align={align}>
      <button type="button" class="help-dot" aria-label={label} aria-description={text}>
        ?
      </button>
    </Tip>
  );
}
