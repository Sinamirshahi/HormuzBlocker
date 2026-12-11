// The user-origin stylesheet the worker inserts for a page tool's overlay host
// (DESIGN.md section 19.5). Page CSS cannot override a user-origin !important
// rule, so the page cannot hide or move the overlay with CSS.

export function hostCss(attr: string): string {
  const fixed = [
    'position:fixed',
    'inset:0',
    'width:100vw',
    'height:100vh',
    'max-width:none',
    'max-height:none',
    'min-width:0',
    'min-height:0',
    'margin:0',
    'padding:0',
    'border:0',
    'background:transparent',
    'display:block',
    'visibility:visible',
    'opacity:1',
    'overflow:visible',
    'transform:none',
    'filter:none',
    'clip-path:none',
    'mask:none',
    'z-index:2147483647',
    'pointer-events:none',
  ];
  return `[${attr}]{${fixed.map((d) => `${d}!important`).join(';')}}`;
}
