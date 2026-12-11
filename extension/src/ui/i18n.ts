// Every user-visible string goes through chrome.i18n (DESIGN.md section 14).

export function t(key: string, ...subs: (string | number)[]): string {
  const msg = chrome.i18n.getMessage(key, subs.map(String));
  return msg || key;
}

export function num(n: number | undefined): string {
  return (n ?? 0).toLocaleString(chrome.i18n.getUILanguage());
}
