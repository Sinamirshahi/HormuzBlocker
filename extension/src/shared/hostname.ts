// Hostname helpers. Site keys are registrable domains (eTLD+1) where there is
// one, so switching blocking off on www.example.com covers example.com and its
// subdomains; IP addresses and single-label hosts stay as they are.

import { getDomain, getHostname } from 'tldts';

/** True for pages HormuzBlocker can filter (http and https). */
export function isFilterableUrl(url: string | undefined): url is string {
  return !!url && /^https?:\/\//i.test(url);
}

/** The site key for a page URL, or null for pages that cannot be filtered. */
export function siteKeyForUrl(url: string | undefined): string | null {
  if (!isFilterableUrl(url)) return null;
  const host = getHostname(url);
  if (!host) return null;
  return getDomain(url, { allowPrivateDomains: false }) ?? host.toLowerCase();
}

/** Normalises user input ("https://www.Example.com/x", "example.com") to a site key. */
export function normalizeSiteKey(input: string): string | null {
  const t = input.trim().toLowerCase();
  if (!t) return null;
  const url = /^[a-z][a-z0-9+.-]*:\/\//.test(t) ? t : `https://${t}`;
  const host = getHostname(url);
  if (!host || !/^[a-z0-9.\-[\]:]+$/.test(host)) return null;
  return host;
}

/** example.com, then com, for sub.example.com (excluding the host itself). */
export function parentDomains(host: string): string[] {
  const out: string[] = [];
  let rest = host;
  for (;;) {
    const i = rest.indexOf('.');
    if (i < 0) break;
    rest = rest.slice(i + 1);
    if (rest) out.push(rest);
  }
  return out;
}
