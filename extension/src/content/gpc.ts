// Global Privacy Control in the page (DESIGN.md section 11): the property
// that goes with the Sec-GPC header. A MAIN-world content script at
// document_start, registered by the reconciler while the switch is on.

try {
  Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true, configurable: true, enumerable: true });
} catch {
  // A page that froze Navigator.prototype first: nothing to do.
}
