//! Differential test (ROADMAP M1): adblock-rust's verdict on a request corpus
//! against the verdict of the hormuz-dnr reference matcher on our compiled
//! rules, for the real core lists. Every disagreement must be explained
//! automatically; unexplained disagreements fail the test.
//!
//! Needs `npm run fetch-lists`; skips (with a message) when the lists are not
//! cached. Run in release for speed: cargo test --release -p hormuz-filters --test differential

mod common;

use adblock::Engine;
use adblock::lists::{FilterSet, ParseOptions};
use hormuz_dnr::{Matcher, Outcome, Request, ResourceType};
use hormuz_filters::network::{self, Party, Pattern};
use hormuz_filters::resources::{ResourceFile, Resources};
use hormuz_filters::{CompileOptions, ListSource, classify, compile, LineKind, MAP_SEPARATOR};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;

const LISTS: &[&str] = &["ublock-filters", "easylist", "easyprivacy"];

struct Req {
    url: String,
    source: Option<String>,
    kind: ResourceType,
    origin: String,
}

fn ab_type(t: ResourceType) -> &'static str {
    match t {
        ResourceType::MainFrame => "document",
        ResourceType::SubFrame => "sub_frame",
        ResourceType::Stylesheet => "stylesheet",
        ResourceType::Script => "script",
        ResourceType::Image => "image",
        ResourceType::Font => "font",
        ResourceType::Object => "object",
        ResourceType::Xmlhttprequest => "xmlhttprequest",
        ResourceType::Ping => "ping",
        ResourceType::Media => "media",
        ResourceType::Websocket => "websocket",
        _ => "other",
    }
}

/// A URL the pattern matches, or None if we cannot easily make one.
fn url_for(p: &Pattern) -> Option<String> {
    match p {
        Pattern::Any => Some("https://ads-any.example/x".into()),
        Pattern::Host(h) => Some(format!("https://{h}/x")),
        Pattern::Regex(_) => None,
        Pattern::UrlFilter(u) => {
            let mut s = u.clone();
            let end_anchored = s.ends_with('|') && !s.ends_with("||");
            if end_anchored {
                s.pop();
            }
            let out = if let Some(rest) = s.strip_prefix("||") {
                format!("https://{rest}")
            } else if let Some(rest) = s.strip_prefix('|') {
                if !rest.contains("://") {
                    return None;
                }
                rest.to_string()
            } else if s.starts_with('/') {
                format!("https://cdn.example{s}")
            } else {
                format!("https://cdn.example/{s}")
            };
            let out = out.replace('*', "x");
            let out = if let Some(stripped) = out.strip_suffix('^') { format!("{stripped}/") } else { out };
            let out = out.replace('^', "/");
            if out.contains(' ') || !out.is_ascii() {
                return None;
            }
            Some(out)
        }
    }
}

fn host(url: &str) -> String {
    hormuz_dnr::matcher::host_of(url)
}

fn build_corpus(texts: &[(String, String)]) -> Vec<Req> {
    let mut out = Vec::new();
    for (list, text) in texts {
        for (i, line) in text.lines().enumerate() {
            if i % 7 != 0 || classify(line) != LineKind::Network {
                continue;
            }
            let Ok(f) = network::parse(line.trim()) else { continue };
            let Some(url) = url_for(&f.pattern) else { continue };
            let kind = f.types.iter().copied().find(|t| *t != ResourceType::MainFrame).or(f.types.first().copied()).unwrap_or(ResourceType::Script);
            let source = if kind == ResourceType::MainFrame {
                None
            } else if let Some(d) = f.domains.include.first() {
                Some(format!("https://{d}/page"))
            } else if f.party == Some(Party::First) {
                Some(format!("https://{}/page", host(&url)))
            } else {
                Some("https://news-site.example/page".to_string())
            };
            out.push(Req { url, source, kind, origin: format!("{list}:{}", i + 1) });
        }
    }
    // Ordinary requests that should not be blocked.
    for (u, t) in [
        ("https://news-site.example/static/app.js", ResourceType::Script),
        ("https://news-site.example/img/logo.png", ResourceType::Image),
        ("https://fonts.gstatic.com/s/roboto.woff2", ResourceType::Font),
        ("https://cdn.jsdelivr.net/npm/react@19/umd/react.production.min.js", ResourceType::Script),
        ("https://news-site.example/api/articles?page=2", ResourceType::Xmlhttprequest),
        ("https://www.wikipedia.org/", ResourceType::MainFrame),
    ] {
        for i in 0..20 {
            out.push(Req { url: format!("{u}{}v={i}", if u.contains('?') { "&" } else { "?" }), source: (t != ResourceType::MainFrame).then(|| "https://news-site.example/".into()), kind: t, origin: "benign".into() });
        }
    }
    out
}

fn cached(rel: &str) -> Option<String> {
    std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..").join(rel)).ok()
}

#[test]
fn differential_against_adblock_rust() {
    let texts: Vec<(String, String)> = match LISTS.iter().map(|id| common::cached_list(id).map(|t| (id.to_string(), t))).collect::<Option<Vec<_>>>() {
        Some(t) => t,
        None => {
            eprintln!("differential: lists/cache missing; run `npm run fetch-lists` (test skipped)");
            return;
        }
    };
    let resources = cached("extension/src/war/resources.json")
        .map(|s| Resources::from_list(&serde_json::from_str::<ResourceFile>(&s).unwrap().resources))
        .unwrap_or_default();
    let rejected_regex: HashMap<String, String> = cached("rulesets/regex-rejects.json").map(|s| serde_json::from_str(&s).unwrap()).unwrap_or_default();
    let sources: Vec<ListSource> = texts.iter().map(|(id, text)| ListSource { id, text }).collect();
    let unit = compile(&sources, &CompileOptions { resources, rejected_regex, ..CompileOptions::default() });
    let dropped: HashMap<&str, &str> = unit.report.dropped.iter().map(|d| (d.text.as_str(), d.reason.as_str())).collect();
    let matcher = Matcher::new(unit.dnr.clone());

    let mut set = FilterSet::new(true);
    for (_, text) in &texts {
        set.add_filter_list(text.clone(), ParseOptions::default());
    }
    let engine = Engine::new_with_filter_set(set);
    let lone_blocks = |filter: &str, r: &Req| -> bool {
        let mut s = FilterSet::new(true);
        s.add_filter_list(filter.to_string(), ParseOptions::default());
        let e = Engine::new_with_filter_set(s);
        let src = r.source.clone().unwrap_or_else(|| r.url.clone());
        adblock::request::Request::new(&r.url, &src, ab_type(r.kind), "GET").map(|q| e.check_network_request(&q).should_block()).unwrap_or(false)
    };
    let rule_sources = |id: u32| -> Vec<String> {
        let idx = (id - 1) as usize;
        unit.map[idx].split(MAP_SEPARATOR).map(|s| s.splitn(3, '\t').nth(2).unwrap_or("").to_string()).collect()
    };

    let corpus = build_corpus(&texts);
    assert!(corpus.len() >= 2000, "corpus has only {} requests", corpus.len());

    // Filters our preprocessor leaves out (adblock-rust ignores `!#if`).
    let mut inactive: HashMap<String, bool> = HashMap::new();
    for (_, text) in &texts {
        let mut pp = hormuz_filters::preprocess::Preprocessor::default();
        for line in text.lines() {
            if pp.line(line) == hormuz_filters::preprocess::Directive::Inactive {
                inactive.insert(line.trim().to_string(), true);
            }
        }
    }

    let mut agree = 0usize;
    let mut explained: BTreeMap<String, usize> = BTreeMap::new();
    let mut examples: BTreeMap<String, String> = BTreeMap::new();
    let mut unexplained: Vec<String> = Vec::new();
    for r in &corpus {
        let src = r.source.clone().unwrap_or_else(|| r.url.clone());
        let Ok(q) = adblock::request::Request::new(&r.url, &src, ab_type(r.kind), "GET") else { continue };
        let ab = engine.check_network_request(&q);
        let ab_blocked = ab.should_block();
        let ours = matcher.evaluate(&Request::new(&r.url, r.source.as_deref(), r.kind));
        let ours_blocked = ours.is_blocked();
        if ab_blocked == ours_blocked {
            agree += 1;
            continue;
        }
        let ab_filter = ab.filter.as_ref().and_then(|f| f.raw_line.clone()).unwrap_or_default();
        let ab_exception = ab.exception.as_ref().and_then(|f| f.raw_line.clone()).unwrap_or_default();
        let why: Option<String> = if inactive.contains_key(&ab_filter) || inactive.contains_key(&ab_exception) {
            Some("filter inactive under !#if for Chromium MV3".into())
        } else if ab_blocked && r.kind == ResourceType::MainFrame && !ab_filter.contains('$') && !matches!(ours, Outcome::Allowed(Some(_))) {
            // uBO's "strict blocking": a filter without type options also blocks
            // navigation to the page. DNR rules without resourceTypes never match
            // main_frame, and HormuzBlocker has no strict-blocking page yet.
            Some("strict blocking of documents not implemented".into())
        } else if ab_blocked {
            // adblock-rust blocks, we do not.
            if let Some(reason) = dropped.get(ab_filter.as_str()) {
                Some(format!("filter dropped: {reason}"))
            } else if let Outcome::Allowed(Some(id)) = &ours {
                let rule = matcher.rule(*id).unwrap();
                let srcs = rule_sources(*id);
                if rule.action.kind == hormuz_dnr::ActionType::AllowAllRequests || srcs.iter().any(|s| s.contains("$document") || s.contains(",document") || s.contains("$doc") || s.contains(",doc")) {
                    Some("document exception allows the page's requests (uBO semantics; adblock-rust applies $document exceptions to documents only)".into())
                } else if rule.priority == 26 {
                    Some("approximated modifier exception".into())
                } else if srcs.iter().any(|s| !lone_blocks(s, r) && s.starts_with("@@")) {
                    // Our exception matches, adblock-rust's parse of it does not.
                    let s = srcs.iter().find(|s| s.starts_with("@@")).unwrap();
                    if lone_exception_matches(s, r) { None } else { Some("oracle does not match the exception".into()) }
                } else {
                    None
                }
            } else if !lone_blocks(&ab_filter, r) {
                Some("oracle's own filter only blocks in combination".into())
            } else if ab.important && ab_exception.is_empty() {
                None
            } else {
                None
            }
        } else {
            // We block, adblock-rust does not.
            let deciding = ours.deciding_rule();
            let srcs = deciding.map(rule_sources).unwrap_or_default();
            if let Some(reason) = dropped.get(ab_exception.as_str()) {
                Some(format!("exception dropped: {reason}"))
            } else if srcs.iter().all(|s| !lone_blocks(s, r)) {
                Some("oracle does not support or match the filter".into())
            } else {
                None
            }
        };
        let short = |v: Option<Vec<String>>| v.map(|s| { let n = s.len(); let mut s: Vec<String> = s.into_iter().take(3).collect(); if n > 3 { s.push(format!("… {} more", n - 3)); } s });
        match why {
            Some(w) => {
                examples.entry(w.clone()).or_insert_with(|| format!("{} {:?} from {:?}: adblock-rust filter={ab_filter:?} exception={ab_exception:?}; ours {:?} {:?}", r.url, r.kind, r.source, ours, short(ours.deciding_rule().map(rule_sources))));
                *explained.entry(w).or_default() += 1
            }
            None => {
                if unexplained.len() < 40 {
                    unexplained.push(format!(
                        "[{}] {} {:?} from {:?}\n    adblock-rust: blocked={ab_blocked} filter={ab_filter:?} exception={ab_exception:?} important={}\n    ours: {:?} rules={:?}",
                        r.origin,
                        r.url,
                        r.kind,
                        r.source,
                        ab.important,
                        ours,
                        short(ours.deciding_rule().map(rule_sources))
                    ));
                } else {
                    unexplained.push(String::new());
                }
            }
        }
    }

    eprintln!("differential: {} requests, {agree} agree, {} explained, {} unexplained", corpus.len(), explained.values().sum::<usize>(), unexplained.len());
    for (k, n) in &explained {
        eprintln!("  {n:>5}  {k}\n         e.g. {}", examples[k]);
    }
    for u in unexplained.iter().filter(|u| !u.is_empty()) {
        eprintln!("{u}");
    }
    assert!(unexplained.is_empty(), "{} unexplained disagreements", unexplained.len());
}

/// True if the exception filter, compiled alone by adblock-rust together with a
/// catch-all block, lets the request through.
fn lone_exception_matches(exception: &str, r: &Req) -> bool {
    let mut s = FilterSet::new(true);
    s.add_filter_list(format!("*\n{exception}"), ParseOptions::default());
    let e = Engine::new_with_filter_set(s);
    let src = r.source.clone().unwrap_or_else(|| r.url.clone());
    adblock::request::Request::new(&r.url, &src, ab_type(r.kind), "GET").map(|q| e.check_network_request(&q).exception.is_some()).unwrap_or(false)
}
