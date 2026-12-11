// Lookup keys for the current document's hostname (DESIGN.md section 8):
// the hostname, each parent domain, and entity forms obtained by replacing
// trailing labels with `*` (www.google.co.uk -> www.google.co.*, www.google.*,
// google.co.*, google.*, …). Frames without a hostname (about:blank, srcdoc)
// use their parent's.

export function documentHostname(): string {
  let hn = document.location.hostname;
  if (!hn && document.location.ancestorOrigins?.length) {
    try {
      hn = new URL(document.location.ancestorOrigins[0]!).hostname;
    } catch {
      hn = '';
    }
  }
  return hn;
}

export function hostnameKeys(hn: string): { hosts: string[]; entities: string[] } {
  if (!hn) return { hosts: [], entities: [] };
  const hosts = [hn];
  for (let p = hn.indexOf('.'); p !== -1; p = hn.indexOf('.', p + 1)) hosts.push(hn.slice(p + 1));
  const entities: string[] = [];
  for (const h of hosts) {
    let s = h;
    for (let p = s.lastIndexOf('.'); p !== -1; p = s.lastIndexOf('.')) {
      s = s.slice(0, p);
      entities.push(`${s}.*`);
    }
  }
  return { hosts, entities };
}

/** True if `hn` is `host` or a subdomain of it. */
export function isSameOrSub(hn: string, host: string): boolean {
  return hn === host || (hn.length > host.length && hn.endsWith(host) && hn[hn.length - host.length - 1] === '.');
}
