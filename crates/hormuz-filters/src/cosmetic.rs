//! Parser for cosmetic filters (`##`, `#@#`, `#?#`) and scriptlet filters
//! (`##+js(…)`, `#@#+js(…)`), uBlock Origin syntax (DESIGN.md section 5,
//! "Cosmetic filters and scriptlets").
//!
//! The compiler only parses and validates. Packaging into content scripts, and
//! resolving scriptlet names against the vendored library, happens in the
//! extension build (extension/content.mjs, extension/scriptlets.mjs).

use crate::network::to_ascii_host;
use serde::Serialize;

/// Where a cosmetic or scriptlet filter applies. Entries may be entities
/// (`example.*`); the runtime matches those.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hosts {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub include: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub exclude: Vec<String>,
}

impl Hosts {
    pub fn is_generic(&self) -> bool {
        self.include.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Action {
    /// `:remove()`: remove matching elements.
    Remove,
    /// `:style(…)`: apply declarations instead of hiding.
    Style { declarations: String },
    /// `:remove-attr(name)`.
    RemoveAttr { name: String },
    /// `:remove-class(name)`.
    RemoveClass { name: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HideFilter {
    pub hosts: Hosts,
    pub exception: bool,
    /// The selector without a trailing action operator.
    pub selector: String,
    /// Needs the procedural runtime (uBO operators such as `:has-text()`).
    pub procedural: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<Action>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptletFilter {
    pub hosts: Hosts,
    pub exception: bool,
    /// Scriptlet name (without `.js`) followed by its arguments. Empty for
    /// `#@#+js()`, which disables every scriptlet on its hosts.
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cosmetic {
    Hide(HideFilter),
    Scriptlet(ScriptletFilter),
}

/// uBO procedural operators: a selector using any of them needs the runtime.
const PROCEDURAL_OPERATORS: &[&str] = &[
    ":has-text(",
    ":upward(",
    ":xpath(",
    ":matches-css(",
    ":matches-css-before(",
    ":matches-css-after(",
    ":min-text-length(",
    ":watch-attr(",
    ":others(",
    ":matches-attr(",
    ":matches-path(",
    ":matches-prop(",
    ":matches-media(",
    ":shadow(",
    ":if(",
    ":if-not(",
    ":-abp-has(",
    ":-abp-contains(",
    ":contains(",
    ":nth-ancestor(",
    ":spath(",
];

/// The separators, longest first.
const SEPARATORS: &[&str] = &["#@$?#", "#$?#", "#@?#", "#@$#", "#@%#", "#?#", "#@#", "#$#", "#%#", "##"];

/// Parses a line already classified as cosmetic, scriptlet or HTML.
pub fn parse(line: &str) -> Result<Cosmetic, String> {
    let line = line.trim();
    let hash = line.find('#').ok_or("cosmetic-no-separator")?;
    let rest = &line[hash..];
    let sep = SEPARATORS.iter().find(|s| rest.starts_with(**s)).ok_or("cosmetic-no-separator")?;
    let body = rest[sep.len()..].trim();
    let exception = sep.contains('@');
    match *sep {
        "#%#" | "#@%#" => return Err("adguard-javascript".into()),
        "#$#" | "#@$#" | "#$?#" | "#@$?#" => return Err("adguard-css-injection".into()),
        _ => {}
    }
    let hosts = parse_hosts(&line[..hash])?;

    if let Some(inner) = body.strip_prefix("+js(") {
        let inner = inner.strip_suffix(')').ok_or("scriptlet-syntax")?;
        let mut args = split_scriptlet_args(inner)?;
        if let Some(first) = args.first_mut() {
            let name = first.trim_end_matches(".js").to_string();
            if name.is_empty() {
                return Err("scriptlet-syntax".into());
            }
            *first = name;
        } else if !exception {
            return Err("scriptlet-empty".into());
        }
        return Ok(Cosmetic::Scriptlet(ScriptletFilter { hosts, exception, args }));
    }
    if body.starts_with('^') {
        return Err("html-filter".into());
    }
    if body.is_empty() {
        return Err("cosmetic-empty".into());
    }
    let (selector, action) = split_action(body)?;
    if selector.is_empty() {
        return Err("cosmetic-empty".into());
    }
    if has_unbalanced_braces(&selector) {
        return Err("cosmetic-selector-invalid".into());
    }
    let procedural = *sep == "#?#" || *sep == "#@?#" || PROCEDURAL_OPERATORS.iter().any(|op| selector.contains(op));
    if hosts.is_generic() && (procedural || action.is_some()) && !exception {
        // uBO also refuses generic procedural and action filters: too costly on every page.
        return Err("cosmetic-generic-procedural".into());
    }
    Ok(Cosmetic::Hide(HideFilter { hosts, exception, selector, procedural, action }))
}

fn parse_hosts(s: &str) -> Result<Hosts, String> {
    let mut hosts = Hosts::default();
    let mut dropped_positive = false;
    for entry in s.split(',').map(str::trim).filter(|e| !e.is_empty()) {
        let (neg, d) = match entry.strip_prefix('~') {
            Some(x) => (true, x),
            None => (false, entry),
        };
        let normalized = if d.starts_with('/') || d.ends_with(">>") || d.contains('*') && !d.ends_with(".*") {
            None
        } else if let Some(base) = d.strip_suffix(".*") {
            to_ascii_host(base).map(|b| format!("{b}.*"))
        } else {
            to_ascii_host(d)
        };
        match normalized {
            Some(h) if neg => hosts.exclude.push(h),
            Some(h) => hosts.include.push(h),
            // An unusable exclusion would broaden the filter: drop it whole.
            None if neg => return Err("cosmetic-domain-unsupported".into()),
            None => dropped_positive = true,
        }
    }
    if dropped_positive && hosts.include.is_empty() {
        return Err("cosmetic-domain-unsupported".into());
    }
    hosts.include.sort();
    hosts.include.dedup();
    hosts.exclude.sort();
    hosts.exclude.dedup();
    Ok(hosts)
}

/// Splits `+js(…)` arguments: commas separate, `\,` is a literal comma, and an
/// argument wrapped in matching quotes (' " `) may contain commas. Quotes
/// around an argument are removed.
pub fn split_scriptlet_args(s: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i <= chars.len() {
        // Skip leading spaces of an argument.
        while i < chars.len() && chars[i] == ' ' {
            i += 1;
        }
        if i < chars.len() && matches!(chars[i], '\'' | '"' | '`') {
            let q = chars[i];
            let mut j = i + 1;
            let mut arg = String::new();
            let mut closed = false;
            while j < chars.len() {
                if chars[j] == '\\' && j + 1 < chars.len() && chars[j + 1] == q {
                    arg.push(q);
                    j += 2;
                    continue;
                }
                if chars[j] == q {
                    // The quote closes the argument only if a comma or the end follows.
                    let mut k = j + 1;
                    while k < chars.len() && chars[k] == ' ' {
                        k += 1;
                    }
                    if k == chars.len() || chars[k] == ',' {
                        closed = true;
                        j = k;
                        break;
                    }
                }
                arg.push(chars[j]);
                j += 1;
            }
            if closed {
                args.push(arg);
                i = j + 1;
                if j >= chars.len() {
                    break;
                }
                continue;
            }
            // Not a quoted argument after all: fall through and parse plainly.
        }
        let mut arg = String::new();
        while i < chars.len() {
            if chars[i] == '\\' && i + 1 < chars.len() && chars[i + 1] == ',' {
                arg.push(',');
                i += 2;
                continue;
            }
            if chars[i] == ',' {
                break;
            }
            arg.push(chars[i]);
            i += 1;
        }
        args.push(arg.trim().to_string());
        if i >= chars.len() {
            break;
        }
        i += 1; // the comma
    }
    if args.len() == 1 && args[0].is_empty() {
        args.clear();
    }
    if args.iter().any(|a| a.contains(['\n', '\r'])) {
        return Err("scriptlet-syntax".into());
    }
    Ok(args)
}

/// Splits a trailing action operator (`:remove()`, `:style(…)`, …) off a selector.
fn split_action(body: &str) -> Result<(String, Option<Action>), String> {
    for (op, make) in [
        (":remove()", None),
        (":style(", Some("style")),
        (":remove-attr(", Some("attr")),
        (":remove-class(", Some("class")),
    ] {
        if make.is_none() {
            if let Some(sel) = body.strip_suffix(op) {
                return Ok((sel.trim().to_string(), Some(Action::Remove)));
            }
            continue;
        }
        let Some(pos) = body.rfind(op) else { continue };
        let Some(arg) = body[pos + op.len()..].strip_suffix(')') else { continue };
        let sel = body[..pos].trim().to_string();
        let arg = arg.trim();
        let action = match make {
            Some("style") => {
                if arg.is_empty() || arg.contains(['{', '}']) || arg.to_ascii_lowercase().contains("url(") {
                    return Err("cosmetic-style-unsafe".into());
                }
                Action::Style { declarations: arg.to_string() }
            }
            Some("attr") => Action::RemoveAttr { name: unquote(arg) },
            _ => Action::RemoveClass { name: unquote(arg) },
        };
        return Ok((sel, Some(action)));
    }
    Ok((body.to_string(), None))
}

fn unquote(s: &str) -> String {
    let s = s.trim();
    for q in ['\'', '"'] {
        if s.len() >= 2 && s.starts_with(q) && s.ends_with(q) {
            return s[1..s.len() - 1].to_string();
        }
    }
    s.to_string()
}

/// `{` and `}` outside parentheses would let a selector inject CSS rules.
fn has_unbalanced_braces(sel: &str) -> bool {
    let mut depth = 0i32;
    for c in sel.chars() {
        match c {
            '(' => depth += 1,
            ')' => depth -= 1,
            '{' | '}' if depth <= 0 => return true,
            _ => {}
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hide(line: &str) -> HideFilter {
        match parse(line).unwrap() {
            Cosmetic::Hide(h) => h,
            other => panic!("{line}: {other:?}"),
        }
    }

    fn js(line: &str) -> ScriptletFilter {
        match parse(line).unwrap() {
            Cosmetic::Scriptlet(s) => s,
            other => panic!("{line}: {other:?}"),
        }
    }

    #[test]
    fn hosts_and_exceptions() {
        let h = hide("example.com,~sub.example.com,google.*##.ad");
        assert_eq!(h.hosts.include, ["example.com", "google.*"]);
        assert_eq!(h.hosts.exclude, ["sub.example.com"]);
        assert!(!h.exception && !h.procedural);
        assert!(hide("example.com#@#.ad").exception);
        assert!(hide("##.ad-banner").hosts.is_generic());
        assert_eq!(hide("bücher.example##.ad").hosts.include, ["xn--bcher-kva.example"]);
        assert_eq!(parse("/re/##.ad"), Err("cosmetic-domain-unsupported".into()));
        assert_eq!(parse("~/re/,example.com##.ad"), Err("cosmetic-domain-unsupported".into()));
    }

    #[test]
    fn procedural_and_actions() {
        let h = hide("example.com##div:has-text(Sponsored)");
        assert!(h.procedural);
        assert!(hide("example.com#?#div:has(> span)").procedural);
        assert!(!hide("example.com##div:has(> span)").procedural, ":has() is native CSS");
        assert_eq!(hide("example.com##.x:remove()").action, Some(Action::Remove));
        assert_eq!(hide("example.com##.x:style(top: 0 !important)").action, Some(Action::Style { declarations: "top: 0 !important".into() }));
        assert_eq!(hide("example.com##.x:remove-attr(onclick)").action, Some(Action::RemoveAttr { name: "onclick".into() }));
        assert_eq!(parse("example.com##.x:style(background: url(x))"), Err("cosmetic-style-unsafe".into()));
        assert_eq!(parse("##div:has-text(ad)"), Err("cosmetic-generic-procedural".into()));
        assert_eq!(parse("example.com##a{} body"), Err("cosmetic-selector-invalid".into()));
    }

    #[test]
    fn other_syntaxes_are_dropped() {
        assert_eq!(parse("example.com##^script:has-text(ad)"), Err("html-filter".into()));
        assert_eq!(parse("example.com#%#window.x=1"), Err("adguard-javascript".into()));
        assert_eq!(parse("example.com#$#body { overflow: auto }"), Err("adguard-css-injection".into()));
    }

    #[test]
    fn scriptlets() {
        let s = js("youtube.com##+js(set, ytInitialPlayerResponse.adPlacements, undefined)");
        assert_eq!(s.args, ["set", "ytInitialPlayerResponse.adPlacements", "undefined"]);
        assert_eq!(js("example.com##+js(set-constant.js, a, 1)").args[0], "set-constant");
        let e = js("example.com#@#+js()");
        assert!(e.exception && e.args.is_empty());
        assert_eq!(parse("example.com##+js()"), Err("scriptlet-empty".into()));
    }

    #[test]
    fn scriptlet_argument_quoting() {
        assert_eq!(split_scriptlet_args("trusted-rpfr, '\"adPlacements\"', '\"no_ads\"', player?").unwrap(), ["trusted-rpfr", "\"adPlacements\"", "\"no_ads\"", "player?"]);
        assert_eq!(split_scriptlet_args(r"x, /a{2\,4}/, b").unwrap(), ["x", "/a{2,4}/", "b"]);
        assert_eq!(split_scriptlet_args("x, 'a, b', c").unwrap(), ["x", "a, b", "c"]);
        assert_eq!(split_scriptlet_args("x, a'b, c").unwrap(), ["x", "a'b", "c"]);
        assert_eq!(split_scriptlet_args("x, , y").unwrap(), ["x", "", "y"]);
        assert_eq!(split_scriptlet_args("rmnt, script, 'window,\"fetch\"'").unwrap(), ["rmnt", "script", "window,\"fetch\""]);
        assert_eq!(split_scriptlet_args("").unwrap(), Vec::<String>::new());
    }
}
