//! DESIGN.md section 5, rule 6: a redirect with a URL transform must never
//! match its own output, or it becomes a no-op that disables every lower-
//! priority block (docs/VERIFIED.md check 3). Checked for every transform rule
//! the compiler emits for the cached lists (plus a few synthetic filters).

mod common;
use common::*;
use hormuz_dnr::matcher::apply_transform;
use hormuz_dnr::{Matcher, Request, ResourceType};

#[test]
fn no_transform_rule_matches_its_own_output() {
    let mut text = String::from("$removeparam=utm_source\n||x.example^$removeparam=ref\n$removeparam=gclid,domain=site.example\n||y.example^$removeparam\n");
    for id in ["ublock-filters", "easylist", "easyprivacy", "adguard-url-tracking"] {
        if let Some(t) = cached_list(id) {
            text.push_str(&t);
            text.push('\n');
        }
    }
    let unit = compile_text(&text);
    let (mut checked, mut skipped) = (0usize, 0usize);
    for rule in &unit.dnr {
        let Some(transform) = rule.action.redirect.as_ref().and_then(|r| r.transform.as_ref()) else { continue };
        let c = &rule.condition;
        let host = c
            .request_domains
            .as_ref()
            .or(c.top_domains.as_ref())
            .and_then(|d| d.first().cloned())
            .unwrap_or_else(|| "example.com".into());
        let filter = c.url_filter.as_deref().unwrap_or("");
        let url = if let Some(param) = filter.strip_prefix('?').filter(|p| !p.is_empty()) {
            format!("https://{host}/p?{param}1&keep=1")
        } else if let Some(param) = filter.strip_prefix('&') {
            format!("https://{host}/p?keep=1&{param}1")
        } else {
            format!("https://{host}/p?keep=1")
        };
        let kind = c.resource_types.as_ref().and_then(|t| t.first().copied()).unwrap_or(ResourceType::Xmlhttprequest);
        let initiator = if kind == ResourceType::MainFrame {
            None
        } else {
            Some(c.initiator_domains.as_ref().and_then(|d| d.first()).map_or_else(|| "https://news.example/".to_string(), |d| format!("https://{d}/")))
        };
        let m = Matcher::new(vec![rule.clone()]);
        let before = Request { url: &url, initiator: initiator.as_deref(), top_url: None, resource_type: kind, method: "get" };
        if m.matching(&before).is_empty() {
            skipped += 1; // could not construct a matching URL for this rule
            continue;
        }
        let out = apply_transform(&url, transform);
        assert_ne!(out, url, "rule {} does not change {url}", rule.id);
        let after = Request { url: &out, ..before.clone() };
        assert!(m.matching(&after).is_empty(), "rule {} matches its own output {out} (from {url}): {}", rule.id, unit.map[(rule.id - 1) as usize]);
        checked += 1;
    }
    eprintln!("transforms: {checked} transform rules checked, {skipped} skipped");
    assert!(checked >= 4);
    assert!(skipped * 10 <= checked + skipped, "too many rules skipped: {skipped} of {}", checked + skipped);
}
