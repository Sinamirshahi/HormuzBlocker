//! Per-line status of a runtime source such as the user's own filters
//! (DESIGN.md section 19.2). The My filters editor shows it, and the popup uses
//! `scope` to find the rules that belong to the site it is showing.

use crate::preprocess::{Directive, Preprocessor};
use crate::{classify, cosmetic, network, LineKind, Report};
use serde::Serialize;
use std::collections::HashMap;

/// A line the user switched off is kept as this comment followed by the filter.
pub const OFF_PREFIX: &str = "!~";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineInfo {
    /// 1-based line number.
    pub n: u32,
    /// `network`, `cosmetic`, `scriptlet` or `html`.
    pub kind: &'static str,
    /// `ok`, `dropped`, `over-budget`, `pending` or `off`.
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Page hosts the filter is limited to, as written (entities included);
    /// empty when it applies on every site.
    pub scope: Vec<String>,
}

/// Kind and scope of one filter line, without compiling it.
pub fn kind_and_scope(line: &str) -> Option<(&'static str, Vec<String>)> {
    let t = line.trim();
    match classify(t) {
        LineKind::Empty | LineKind::Comment => None,
        LineKind::Html => Some(("html", Vec::new())),
        LineKind::Cosmetic | LineKind::Scriptlet => {
            let kind = if classify(t) == LineKind::Scriptlet { "scriptlet" } else { "cosmetic" };
            let scope = match cosmetic::parse(t) {
                Ok(cosmetic::Cosmetic::Hide(f)) => f.hosts.include,
                Ok(cosmetic::Cosmetic::Scriptlet(f)) => f.hosts.include,
                Err(_) => scope_before_separator(t),
            };
            Some((kind, scope))
        }
        LineKind::Network => {
            if network::hosts_entry(t).is_some() {
                return Some(("network", Vec::new()));
            }
            let scope = network::parse(t).map(|f| f.domains.include).unwrap_or_default();
            Some(("network", scope))
        }
    }
}

/// The hosts written before a cosmetic separator, for a line that does not
/// parse: the popup should still list it under its site.
fn scope_before_separator(t: &str) -> Vec<String> {
    let Some(pos) = t.find('#') else { return Vec::new() };
    t[..pos].split(',').map(str::trim).filter(|h| !h.is_empty() && !h.starts_with('~')).map(str::to_ascii_lowercase).collect()
}

/// Status of every filter line of list `list_index` of a compile, from the
/// compile's report. Blank lines and comments are left out, except lines
/// switched off with `OFF_PREFIX`.
pub fn line_info(text: &str, report: &Report, list_index: usize) -> Vec<LineInfo> {
    let mut dropped: HashMap<u32, &str> = HashMap::new();
    for d in report.dropped.iter().filter(|d| d.list_index == list_index) {
        dropped.entry(d.line).or_insert(d.reason.as_str());
    }
    let mut pp = Preprocessor::default();
    let mut out = Vec::new();
    for (i, raw) in text.lines().enumerate() {
        let n = (i + 1) as u32;
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix(OFF_PREFIX) {
            if let Some((kind, scope)) = kind_and_scope(rest) {
                out.push(LineInfo { n, kind, state: "off", reason: None, scope });
            }
            continue;
        }
        let directive = pp.line(line);
        let Some((kind, scope)) = kind_and_scope(line) else { continue };
        let (state, reason): (&'static str, Option<String>) = match directive {
            Directive::Control | Directive::Include => continue,
            Directive::Inactive => ("dropped", Some("preprocessor-inactive".into())),
            Directive::Active => match dropped.get(&n) {
                Some(r) if r.ends_with("over-budget") => ("over-budget", Some((*r).into())),
                Some(r) => ("dropped", Some((*r).into())),
                None if kind == "scriptlet" => ("pending", Some("needs-user-scripts".into())),
                None => ("ok", None),
            },
        };
        out.push(LineInfo { n, kind, state, reason, scope });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{compile, CompileOptions, ListSource};

    fn infos(text: &str, opts: CompileOptions) -> Vec<LineInfo> {
        let unit = compile(&[ListSource { id: "user", text }], &opts);
        line_info(text, &unit.report, 0)
    }

    fn user() -> CompileOptions {
        CompileOptions { id_base: 100_000, priority_offset: 100, merge: false, ..CompileOptions::default() }
    }

    #[test]
    fn states_kinds_and_scopes() {
        let text = "! my filters\n\
                    ||ads.example^\n\
                    ||cdn.example^$image,domain=site-a.example|~sub.site-a.example\n\
                    site-a.example,site-b.*##.promo\n\
                    ~skip.example##.everywhere\n\
                    example.com##+js(set-constant, x, 1)\n\
                    !~ site-a.example##.old\n\
                    ||bad.example^$popup\n\
                    example.com##^script\n\
                    \n\
                    !#if env_firefox\n\
                    ||firefox-only.example^\n\
                    !#endif\n";
        let got = infos(text, user());
        let view: Vec<(u32, &str, &str, Vec<String>)> = got.iter().map(|i| (i.n, i.kind, i.state, i.scope.clone())).collect();
        assert_eq!(
            view,
            vec![
                (2, "network", "ok", vec![]),
                (3, "network", "ok", vec!["site-a.example".to_string()]),
                (4, "cosmetic", "ok", vec!["site-a.example".to_string(), "site-b.*".to_string()]),
                (5, "cosmetic", "ok", vec![]),
                (6, "scriptlet", "pending", vec!["example.com".to_string()]),
                (7, "cosmetic", "off", vec!["site-a.example".to_string()]),
                (8, "network", "dropped", vec![]),
                (9, "html", "dropped", vec![]),
                (12, "network", "dropped", vec![]),
            ]
        );
        assert_eq!(got[4].reason.as_deref(), Some("needs-user-scripts"));
        assert_eq!(got[6].reason.as_deref(), Some("type-unsupported-only"));
        assert_eq!(got[8].reason.as_deref(), Some("preprocessor-inactive"));
    }

    #[test]
    fn untrusted_sources_lose_actions_and_trusted_scriptlets() {
        let text = "a.example##.x:style(color: red)\na.example##+js(trusted-set, x, 1)\na.example##+js(set, x, 1)\na.example##.y\n";
        let got = infos(text, CompileOptions { trusted: false, ..user() });
        let view: Vec<(&str, Option<&str>)> = got.iter().map(|i| (i.state, i.reason.as_deref())).collect();
        assert_eq!(view, vec![("dropped", Some("untrusted:action")), ("dropped", Some("untrusted:scriptlet")), ("pending", Some("needs-user-scripts")), ("ok", None)]);
    }

    #[test]
    fn over_budget_lines_are_marked() {
        let text = "||a.example^\n||b.example^\n||c.example^\n";
        let got = infos(text, CompileOptions { max_rules: Some(2), ..user() });
        let states: Vec<&str> = got.iter().map(|i| i.state).collect();
        assert_eq!(states, vec!["ok", "ok", "over-budget"]);
    }

    #[test]
    fn unparsable_cosmetic_line_keeps_its_hosts() {
        let got = infos("site-a.example##a{b}\n", user());
        assert_eq!(got[0].state, "dropped");
        assert_eq!(got[0].scope, vec!["site-a.example".to_string()]);
    }
}
