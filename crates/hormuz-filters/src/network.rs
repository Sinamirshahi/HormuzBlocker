//! Parser for network filters (uBlock Origin / Adblock Plus syntax).
//!
//! The parser produces a [`NetworkFilter`] or a drop reason. It does not decide
//! how a filter becomes declarativeNetRequest rules; that is `convert`.

use hormuz_dnr::ResourceType;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pattern {
    /// Matches every URL (empty pattern or `*`).
    Any,
    /// `||host^`: the host and its subdomains.
    Host(String),
    /// Any other pattern, in urlFilter syntax (lower-case unless match-case).
    UrlFilter(String),
    /// `/regex/` (the part between the slashes).
    Regex(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Party {
    First,
    Third,
}

/// A `domain=` / `to=` list. Entities (`example.*`) cannot be expressed in
/// declarativeNetRequest; they are counted, not stored.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DomainList {
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub include_entities: usize,
    pub exclude_entities: usize,
}

impl DomainList {
    pub fn is_empty(&self) -> bool {
        self.include.is_empty() && self.exclude.is_empty() && self.include_entities == 0 && self.exclude_entities == 0
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Modifier {
    Redirect(String),
    RedirectRule(String),
    RemoveParam(Option<String>),
    Csp(Option<String>),
    Permissions(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum CosmeticOff {
    Elemhide,
    Generichide,
    Specifichide,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetworkFilter {
    pub exception: bool,
    pub pattern: Pattern,
    pub match_case: bool,
    pub important: bool,
    /// Positive type options, sorted and deduplicated.
    pub types: Vec<ResourceType>,
    /// Negated type options, sorted and deduplicated.
    pub not_types: Vec<ResourceType>,
    /// The filter named only types declarativeNetRequest lacks (popup, inline-script).
    pub only_unsupported_types: bool,
    pub party: Option<Party>,
    pub domains: DomainList,
    pub to: DomainList,
    pub denyallow: Vec<String>,
    pub methods: Vec<String>,
    pub not_methods: Vec<String>,
    pub header: Option<(String, Option<String>)>,
    pub modifier: Option<Modifier>,
    pub cosmetic_off: Vec<CosmeticOff>,
    pub badfilter: bool,
    /// Pattern plus sorted options without `badfilter`: what `$badfilter` matches on.
    pub canonical: String,
}

const METHODS: &[&str] = &["connect", "delete", "get", "head", "options", "patch", "post", "put"];

/// Parses one network filter line (already known not to be a comment or cosmetic filter).
pub fn parse(line: &str) -> Result<NetworkFilter, String> {
    let mut s = line.trim();
    let exception = s.starts_with("@@");
    if exception {
        s = &s[2..];
    }
    let (pat, opts) = split_options(s);

    let mut f = NetworkFilter {
        exception,
        pattern: Pattern::Any,
        match_case: false,
        important: false,
        types: Vec::new(),
        not_types: Vec::new(),
        only_unsupported_types: false,
        party: None,
        domains: DomainList::default(),
        to: DomainList::default(),
        denyallow: Vec::new(),
        methods: Vec::new(),
        not_methods: Vec::new(),
        header: None,
        modifier: None,
        cosmetic_off: Vec::new(),
        badfilter: false,
        canonical: String::new(),
    };

    let mut unsupported_types = 0usize;
    if let Some(opts) = opts {
        for raw in split_unescaped(opts, ',') {
            let raw = raw.trim();
            if raw.is_empty() {
                continue;
            }
            parse_option(raw, &mut f, &mut unsupported_types)?;
        }
    }
    if unsupported_types > 0 && f.types.is_empty() {
        f.only_unsupported_types = true;
    }

    f.pattern = parse_pattern(pat, f.match_case, opts.is_none())?;
    f.canonical = canonical_of(&f);

    if f.important && f.exception {
        return Err("important-exception".into());
    }
    if !f.cosmetic_off.is_empty() && !f.exception {
        return Err("cosmetic-option-without-exception".into());
    }
    if matches!(f.modifier, Some(Modifier::Csp(None))) && !f.exception {
        return Err("csp-without-value".into());
    }
    Ok(f)
}

/// What `$badfilter` compares: the parsed meaning, not the text, so aliases
/// (`3p` / `third-party`) and option order do not matter.
fn canonical_of(f: &NetworkFilter) -> String {
    format!(
        "{}|{:?}|{}|{}|{:?}|{:?}|{}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}",
        f.exception,
        f.pattern,
        f.match_case,
        f.important,
        f.types,
        f.not_types,
        f.only_unsupported_types,
        f.party,
        f.domains,
        f.to,
        f.denyallow,
        f.methods,
        f.not_methods,
        f.header,
        f.modifier,
        f.cosmetic_off
    )
}

/// Splits `pattern$options`. The options start at the right-most `$` whose
/// remainder looks like an option list; a `$` inside a regex pattern is skipped.
pub fn split_options(s: &str) -> (&str, Option<&str>) {
    let mut end = s.len();
    while let Some(i) = s[..end].rfind('$') {
        let rest = &s[i + 1..];
        if looks_like_options(rest) {
            return (&s[..i], Some(rest));
        }
        end = i;
    }
    (s, None)
}

fn looks_like_options(r: &str) -> bool {
    let first = r.split([',', '=']).next().unwrap_or("");
    let name = first.strip_prefix('~').unwrap_or(first);
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

/// Splits on `sep`, honouring `\` escapes (`\,` is a literal comma).
fn split_unescaped(s: &str, sep: char) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(&n) = chars.peek() {
                if n == sep {
                    cur.push(n);
                    chars.next();
                    continue;
                }
            }
            cur.push(c);
        } else if c == sep {
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(c);
        }
    }
    out.push(cur);
    out
}

fn type_option(name: &str) -> Option<ResourceType> {
    Some(match name {
        "script" => ResourceType::Script,
        "image" => ResourceType::Image,
        "stylesheet" | "css" => ResourceType::Stylesheet,
        "object" | "object-subrequest" => ResourceType::Object,
        "xmlhttprequest" | "xhr" => ResourceType::Xmlhttprequest,
        "subdocument" | "frame" => ResourceType::SubFrame,
        "ping" | "beacon" => ResourceType::Ping,
        "media" => ResourceType::Media,
        "font" => ResourceType::Font,
        "websocket" => ResourceType::Websocket,
        "other" => ResourceType::Other,
        "document" | "doc" => ResourceType::MainFrame,
        _ => return None,
    })
}

fn push_sorted<T: Ord>(v: &mut Vec<T>, x: T) {
    if let Err(i) = v.binary_search(&x) {
        v.insert(i, x);
    }
}

/// Parses one option into `f`.
fn parse_option(raw: &str, f: &mut NetworkFilter, unsupported_types: &mut usize) -> Result<(), String> {
    let (neg, body) = match raw.strip_prefix('~') {
        Some(b) => (true, b),
        None => (false, raw),
    };
    let (name_raw, value) = match body.split_once('=') {
        Some((n, v)) => (n, Some(v)),
        None => (body, None),
    };
    let name = name_raw.to_ascii_lowercase();
    let name = name.as_str();

    let no_value = |v: Option<&str>| -> Result<(), String> { if v.is_some() { Err(format!("option-value-unexpected:{name}")) } else { Ok(()) } };
    let no_neg = || -> Result<(), String> { if neg { Err(format!("option-negated:{name}")) } else { Ok(()) } };

    if let Some(t) = type_option(name) {
        no_value(value)?;
        if neg { push_sorted(&mut f.not_types, t) } else { push_sorted(&mut f.types, t) }
        return Ok(());
    }
    let set_modifier = |f: &mut NetworkFilter, m: Modifier| -> Result<(), String> {
        if f.modifier.is_some() {
            return Err("multiple-modifiers".into());
        }
        f.modifier = Some(m);
        Ok(())
    };
    match name {
        "all" => {
            no_neg()?;
            no_value(value)?;
            push_sorted(&mut f.types, ResourceType::MainFrame);
            for t in ResourceType::NETWORK {
                push_sorted(&mut f.types, t);
            }
        }
        "popup" | "popunder" | "inline-script" | "inline-font" | "webrtc" => {
            no_value(value)?;
            if neg {
                return Err(format!("option-unsupported:~{name}"));
            }
            *unsupported_types += 1;
        }
        "third-party" | "3p" => {
            no_value(value)?;
            f.party = Some(if neg { Party::First } else { Party::Third });
        }
        "first-party" | "1p" => {
            no_value(value)?;
            f.party = Some(if neg { Party::Third } else { Party::First });
        }
        "domain" | "from" => {
            no_neg()?;
            f.domains = parse_domains(value.ok_or("domain-empty")?)?;
        }
        "to" => {
            no_neg()?;
            f.to = parse_domains(value.ok_or("to-empty")?)?;
        }
        "denyallow" => {
            no_neg()?;
            let list = parse_domains(value.ok_or("denyallow-empty")?)?;
            if !list.exclude.is_empty() || list.exclude_entities > 0 || list.include_entities > 0 {
                return Err("denyallow-invalid".into());
            }
            f.denyallow = list.include;
        }
        "method" => {
            no_neg()?;
            for m in value.ok_or("method-empty")?.split('|') {
                let (mneg, m) = match m.strip_prefix('~') {
                    Some(x) => (true, x),
                    None => (false, m),
                };
                let m = m.to_ascii_lowercase();
                if !METHODS.contains(&m.as_str()) {
                    return Err(format!("method-unsupported:{m}"));
                }
                if mneg { push_sorted(&mut f.not_methods, m) } else { push_sorted(&mut f.methods, m) }
            }
        }
        "header" => {
            no_neg()?;
            let v = value.ok_or("header-empty")?;
            let (h, val) = match v.split_once(':') {
                Some((h, val)) => (h, Some(val)),
                None => (v, None),
            };
            if val.is_some_and(|x| x.starts_with('/') || x.starts_with('~')) {
                return Err("header-value-unsupported".into());
            }
            if h.is_empty() || !h.is_ascii() || val.is_some_and(|x| !x.is_ascii()) {
                return Err("header-invalid".into());
            }
            f.header = Some((h.to_ascii_lowercase(), val.map(str::to_string)));
        }
        "important" => {
            no_neg()?;
            no_value(value)?;
            f.important = true;
        }
        "match-case" => {
            no_neg()?;
            no_value(value)?;
            f.match_case = true;
        }
        "badfilter" => {
            no_neg()?;
            f.badfilter = true;
        }
        "redirect" | "rewrite" => {
            no_neg()?;
            // `@@…$redirect` cancels redirects but keeps the block: not expressible.
            let v = value.filter(|v| !v.is_empty()).ok_or(if f.exception { "redirect-exception" } else { "redirect-empty" })?;
            let v = v.strip_prefix("abp-resource:").map(|r| format!("abp-resource:{r}")).unwrap_or_else(|| v.to_string());
            set_modifier(f, Modifier::Redirect(v))?;
        }
        "redirect-rule" => {
            no_neg()?;
            // "Redirect only if something else blocks it" has no declarativeNetRequest form.
            return Err("redirect-rule".into());
        }
        "empty" => {
            no_neg()?;
            set_modifier(f, Modifier::Redirect("empty".into()))?;
        }
        "mp4" => {
            no_neg()?;
            set_modifier(f, Modifier::Redirect("noopmp4-1s".into()))?;
        }
        "removeparam" | "queryprune" => {
            no_neg()?;
            let m = match value {
                None | Some("") => Modifier::RemoveParam(None),
                Some(v) if v.starts_with('~') => return Err("removeparam-negated".into()),
                Some(v) if v.starts_with('/') => return Err("removeparam-regex".into()),
                Some(v) if !v.is_ascii() || v.contains(['|', '&', '=', '?', '#', '*', '^']) => return Err("removeparam-invalid".into()),
                Some(v) => Modifier::RemoveParam(Some(v.to_string())),
            };
            set_modifier(f, m)?;
        }
        "csp" => {
            no_neg()?;
            set_modifier(f, Modifier::Csp(value.filter(|v| !v.is_empty()).map(str::to_string)))?;
        }
        "permissions" => {
            no_neg()?;
            let v = value.filter(|v| !v.is_empty()).ok_or("permissions-empty")?;
            set_modifier(f, Modifier::Permissions(v.to_string()))?;
        }
        "elemhide" | "ehide" => f.cosmetic_off.push(CosmeticOff::Elemhide),
        "generichide" | "ghide" => f.cosmetic_off.push(CosmeticOff::Generichide),
        "specifichide" | "shide" => f.cosmetic_off.push(CosmeticOff::Specifichide),
        "reason" => {}
        n if !n.is_empty() && n.bytes().all(|b| b == b'_') => {}
        _ => return Err(format!("option-unsupported:{name}")),
    }
    Ok(())
}

/// Parses `a.com|~b.a.com|c.*` into a [`DomainList`].
pub fn parse_domains(value: &str) -> Result<DomainList, String> {
    let mut list = DomainList::default();
    for entry in value.split('|') {
        let (neg, d) = match entry.strip_prefix('~') {
            Some(x) => (true, x),
            None => (false, entry),
        };
        if d.starts_with('/') {
            return Err("domain-regex".into());
        }
        if let Some(base) = d.strip_suffix(".*") {
            if base.is_empty() {
                return Err("domain-invalid".into());
            }
            if neg { list.exclude_entities += 1 } else { list.include_entities += 1 }
            continue;
        }
        let d = to_ascii_host(d).ok_or("domain-invalid")?;
        if neg { push_sorted(&mut list.exclude, d) } else { push_sorted(&mut list.include, d) }
    }
    Ok(list)
}

/// Lower-case ASCII (punycode) form of a hostname, or None if it is not one.
/// Bracketed IPv6 literals (`[::1]`) are kept as written; Chrome accepts them
/// in domain lists (checked in M1).
pub fn to_ascii_host(d: &str) -> Option<String> {
    let d = d.trim_end_matches('.');
    if d.is_empty() {
        return None;
    }
    if let Some(inner) = d.strip_prefix('[').and_then(|r| r.strip_suffix(']')) {
        let ok = !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.');
        return ok.then(|| d.to_ascii_lowercase());
    }
    let ascii = if d.is_ascii() { d.to_ascii_lowercase() } else { idna::domain_to_ascii(d).ok()? };
    let ok = !ascii.is_empty()
        && ascii.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-' || b == b'_')
        && !ascii.starts_with('.')
        && !ascii.contains("..");
    ok.then_some(ascii)
}

/// A hostname or IPv4 address usable in requestDomains (Chrome accepts IPs there).
fn is_hostname(s: &str) -> bool {
    s.contains('.')
        && !s.starts_with(['.', '-'])
        && !s.ends_with(['.', '-'])
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-' || b == b'_')
        && !s.contains("..")
        && (!s.bytes().all(|b| b.is_ascii_digit() || b == b'.') || is_ipv4(s))
}

fn is_ipv4(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    parts.len() == 4 && parts.iter().all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Parses the pattern part. `no_options` enables uBO's plain-hostname rule:
/// a bare `example.com` line means `||example.com^`.
fn parse_pattern(pat: &str, match_case: bool, no_options: bool) -> Result<Pattern, String> {
    if pat.is_empty() || pat == "*" {
        return Ok(Pattern::Any);
    }
    if pat.len() > 2 && pat.starts_with('/') && pat.ends_with('/') {
        let inner = &pat[1..pat.len() - 1];
        if !inner.is_ascii() {
            return Err("non-ascii".into());
        }
        // A regex without metacharacters is a plain substring: same matches,
        // and it saves the regex budget.
        if !inner.contains(['\\', '^', '$', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|']) {
            return Ok(Pattern::UrlFilter(if match_case { inner.to_string() } else { inner.to_ascii_lowercase() }));
        }
        return Ok(Pattern::Regex(inner.to_string()));
    }
    // Anchors and wildcards alone match every URL.
    if pat.chars().all(|c| matches!(c, '|' | '*' | '^')) {
        return Ok(Pattern::Any);
    }
    let pat = if pat.is_ascii() { pat.to_string() } else { punycode_host_part(pat).ok_or("non-ascii")? };
    let p = if match_case { pat } else { pat.to_ascii_lowercase() };

    if let Some(rest) = p.strip_prefix("||") {
        if rest.starts_with('*') || rest.is_empty() {
            return Err("pattern-leading-domain-wildcard".into());
        }
        if let Some(host) = rest.strip_suffix('^') {
            if is_hostname(host) {
                return Ok(Pattern::Host(host.to_string()));
            }
        }
        return Ok(Pattern::UrlFilter(p));
    }
    if no_options && is_hostname(&p) {
        return Ok(Pattern::Host(p));
    }
    // Leading/trailing `*` add nothing to a substring match.
    let trimmed = p.trim_start_matches('*');
    let trimmed = if trimmed.ends_with('*') && !trimmed.ends_with("|*") { trimmed.trim_end_matches('*') } else { trimmed };
    if trimmed.is_empty() {
        return Ok(Pattern::Any);
    }
    Ok(Pattern::UrlFilter(trimmed.to_string()))
}

/// For `||hôst.example/path`, converts the host part to punycode. The rest
/// must already be ASCII.
fn punycode_host_part(pat: &str) -> Option<String> {
    let rest = pat.strip_prefix("||")?;
    let end = rest.find(['/', '^', '*', ':', '?', '|']).unwrap_or(rest.len());
    let (host, tail) = rest.split_at(end);
    if !tail.is_ascii() {
        return None;
    }
    Some(format!("||{}{}", to_ascii_host(host)?, tail))
}

/// Hosts-file entries (`0.0.0.0 example.com`): the hostnames they name.
/// Returns None if the line is not a hosts entry.
pub fn hosts_entry(line: &str) -> Option<Vec<String>> {
    let line = line.split('#').next().unwrap_or("");
    let mut words = line.split_whitespace();
    let ip = words.next()?;
    if !matches!(ip, "0.0.0.0" | "127.0.0.1" | "::" | "::1" | "0") {
        return None;
    }
    let hosts: Vec<String> = words
        .filter(|h| !matches!(*h, "localhost" | "localhost.localdomain" | "local" | "broadcasthost" | "0.0.0.0" | "ip6-localhost" | "ip6-loopback"))
        .filter_map(to_ascii_host)
        .filter(|h| is_hostname(h))
        .collect();
    Some(hosts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_split_skips_regex_dollar() {
        assert_eq!(split_options("/ad$/"), ("/ad$/", None));
        assert_eq!(split_options("/ad$/$script"), ("/ad$/", Some("script")));
        assert_eq!(split_options("$removeparam=/^utm$/"), ("", Some("removeparam=/^utm$/")));
        assert_eq!(split_options("||x.com^$3p"), ("||x.com^", Some("3p")));
    }

    #[test]
    fn patterns() {
        assert_eq!(parse("||ads.example^").unwrap().pattern, Pattern::Host("ads.example".into()));
        assert_eq!(parse("||ads.example").unwrap().pattern, Pattern::UrlFilter("||ads.example".into()));
        assert_eq!(parse("||Ads.Example/x").unwrap().pattern, Pattern::UrlFilter("||ads.example/x".into()));
        assert_eq!(parse("ads.example").unwrap().pattern, Pattern::Host("ads.example".into()));
        assert_eq!(parse("ads.example$script").unwrap().pattern, Pattern::UrlFilter("ads.example".into()));
        assert_eq!(parse("*/ads/*").unwrap().pattern, Pattern::UrlFilter("/ads/".into()));
        assert_eq!(parse("/ad[0-9]+/").unwrap().pattern, Pattern::Regex("ad[0-9]+".into()));
        assert_eq!(parse("||1.2.3.4^").unwrap().pattern, Pattern::Host("1.2.3.4".into()));
        assert_eq!(parse("1.2.3.4").unwrap().pattern, Pattern::Host("1.2.3.4".into()));
        assert_eq!(parse("1.2.3").unwrap().pattern, Pattern::UrlFilter("1.2.3".into()));
        assert_eq!(parse("||bücher.example^").unwrap().pattern, Pattern::Host("xn--bcher-kva.example".into()));
        assert_eq!(parse("$script,domain=x.com").unwrap().pattern, Pattern::Any);
        assert!(parse("||*.example^").is_err());
    }

    #[test]
    fn domains() {
        let d = parse_domains("a.com|~b.a.com|c.*|~d.*|~[::1]").unwrap();
        assert_eq!(d.include, ["a.com"]);
        assert_eq!(d.exclude, ["[::1]", "b.a.com"]);
        assert_eq!((d.include_entities, d.exclude_entities), (1, 1));
        assert!(parse_domains("/re/").is_err());
    }

    #[test]
    fn canonical_ignores_badfilter_order_and_aliases() {
        let a = parse("||x.com^$script,3p").unwrap();
        let b = parse("||x.com^$3p,badfilter,script").unwrap();
        assert!(b.badfilter);
        assert_eq!(a.canonical, b.canonical);
        assert_eq!(parse("||x.com^$third-party").unwrap().canonical, parse("||x.com^$3p,badfilter").unwrap().canonical);
        assert_eq!(parse("||x.com^$~third-party").unwrap().canonical, parse("||x.com^$1p").unwrap().canonical);
        assert_eq!(parse("/a$domain=b.com|a.com,css").unwrap().canonical, parse("/a$stylesheet,from=a.com|b.com").unwrap().canonical);
        assert_ne!(parse("||x.com^$script").unwrap().canonical, parse("||x.com^$image").unwrap().canonical);
    }

    #[test]
    fn hosts_lines() {
        assert_eq!(hosts_entry("0.0.0.0 ads.example # c"), Some(vec!["ads.example".into()]));
        assert_eq!(hosts_entry("127.0.0.1 localhost"), Some(vec![]));
        assert_eq!(hosts_entry("||ads.example^"), None);
    }

    #[test]
    fn escaped_commas() {
        let f = parse("||x.com^$csp=default-src 'self'\\, img-src *").unwrap();
        assert_eq!(f.modifier, Some(Modifier::Csp(Some("default-src 'self', img-src *".into()))));
    }
}
