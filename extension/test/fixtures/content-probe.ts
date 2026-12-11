// Content script of the test build (M0 check 10, DESIGN.md section 8).
//
// 1. Provisional path: apply CSS synchronously from the isolated world with a
//    constructed stylesheet in document.adoptedStyleSheets.
// 2. Authoritative path: ask the service worker to insert a user-origin sheet,
//    and measure how long that takes from document_start.
//
// Results are written to data attributes on <html>, which the test reads.

const startedAt = performance.now();
const root = document.documentElement;

const localEl = document.createElement('hz-probe-local');
localEl.textContent = 'probe';
root.append(localEl);
const sheet = new CSSStyleSheet();
sheet.replaceSync('hz-probe-local { display: none !important; }');
document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
root.dataset['hzLocalApplied'] = String(getComputedStyle(localEl).display === 'none');
root.dataset['hzLocalMs'] = String(performance.now() - startedAt);

const probeEl = document.createElement('hz-probe');
probeEl.textContent = 'probe';
root.append(probeEl);

chrome.runtime
  .sendMessage({ type: 'probe:insertCSS', css: 'hz-probe { display: none !important; }' })
  .then((res: { ok?: boolean; error?: string } | undefined) => {
    root.dataset['hzCssStart'] = String(startedAt);
    root.dataset['hzCssDone'] = String(performance.now());
    root.dataset['hzCssApplied'] = String(getComputedStyle(probeEl).display === 'none');
    root.dataset['hzCssOk'] = String(res?.ok === true);
    if (res?.error) root.dataset['hzCssError'] = res.error;
  });
