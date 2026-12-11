//! Filter list parser and compiler (DESIGN.md section 5).
//!
//! `compile()` turns the text of one or more filter lists into a compile unit:
//! declarativeNetRequest rules, a source map (rule -> filters) and a report of
//! everything that could not be converted. This crate does no I/O and must
//! stay buildable for `wasm32-unknown-unknown`.
//!
//! Network filters become declarativeNetRequest rules. Cosmetic and scriptlet
//! filters are parsed and validated into `content`, which the extension build
//! packages into content scripts.

#![forbid(unsafe_code)]

pub mod convert;
pub mod cosmetic;
pub mod lines;
pub mod merge;
pub mod network;
pub mod preprocess;
pub mod resources;

use convert::{ConvertOptions, Draft};
use hormuz_dnr::Rule;
use network::{Modifier, NetworkFilter};
use preprocess::{Directive, Preprocessor};
use resources::Resources;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};

/// Crate version, for reports and the About page.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Separates the source filters of one rule in a map line.
pub const MAP_SEPARATOR: char = '\u{1F}';

/// Longest line the compiler looks at; longer lines are dropped.
pub const MAX_LINE_LEN: usize = 8 * 1024;

/// One input list.
#[derive(Debug, Clone, Copy)]
pub struct ListSource<'a> {
    pub id: &'a str,
    pub text: &'a str,
}

#[derive(Debug, Clone)]
pub struct CompileOptions {
    /// First rule id.
    pub id_base: u32,
    /// 0 for lists, 100 for user filters (DESIGN.md section 6).
    pub priority_offset: u32,
    /// Keep at most this many rules (in list order); the rest are dropped as over-budget.
    pub max_rules: Option<usize>,
    /// Keep at most this many regex rules.
    pub max_regex: Option<usize>,
    /// Keep at most this many unsafe (redirect, modifyHeaders) rules.
    pub max_unsafe: Option<usize>,
    /// Merge compatible rules (static rulesets). Off for user filters.
    pub merge: bool,
    /// Trusted sources may use redirect=, csp= and permissions= (DESIGN.md section 16).
    pub trusted: bool,
    pub resources: Resources,
    /// regexFilter values Chromium rejects (from scripts/validate-regex.mjs), with the reason.
    pub rejected_regex: HashMap<String, String>,
}

impl Default for CompileOptions {
    fn default() -> Self {
        CompileOptions {
            id_base: 1,
            priority_offset: 0,
            max_rules: None,
            max_regex: None,
            max_unsafe: None,
            merge: true,
            trusted: true,
            resources: Resources::default(),
            rejected_regex: HashMap::new(),
        }
    }
}

/// Where a filter came from.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub struct SourceRef {
    /// Index of the list in the input.
    #[serde(skip)]
    pub list_index: usize,
    pub list: String,
    /// 1-based line number.
    pub line: u32,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dropped {
    #[serde(skip)]
    pub list_index: usize,
    pub list: String,
    pub line: u32,
    pub text: String,
    pub reason: String,
    pub exception: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub lines: usize,
    pub comments: usize,
    pub network_in: usize,
    pub cosmetic_in: usize,
    pub scriptlet_in: usize,
    pub rules_out: usize,
    pub regex_out: usize,
    pub unsafe_out: usize,
    /// Cosmetic (hide) filters compiled into content data.
    pub cosmetic_out: usize,
    /// Scriptlet filters compiled into content data.
    pub scriptlet_out: usize,
    /// Rules saved by merging.
    pub merged: usize,
    /// Filters not compiled yet (cosmetic, scriptlet, cosmetic-exception options): kind -> count.
    pub pending: BTreeMap<String, usize>,
    /// Filters compiled with a documented approximation: kind -> count.
    pub approximated: BTreeMap<String, usize>,
    pub dropped_by_reason: BTreeMap<String, usize>,
    pub dropped_exceptions: usize,
    pub dropped: Vec<Dropped>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcedHide {
    #[serde(flatten)]
    pub filter: cosmetic::HideFilter,
    /// "list:line" of the (first) source filter.
    pub src: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcedScriptlet {
    #[serde(flatten)]
    pub filter: cosmetic::ScriptletFilter,
    pub src: String,
}

/// `@@…$elemhide` (all cosmetic filtering), `$generichide`, `$specifichide`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CosmeticOff {
    pub kind: String,
    pub hosts: Vec<String>,
    pub src: String,
}

/// What the extension build turns into content scripts.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Content {
    pub trusted: bool,
    pub hide: Vec<SourcedHide>,
    pub scriptlets: Vec<SourcedScriptlet>,
    pub cosmetic_off: Vec<CosmeticOff>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct CompileUnit {
    pub dnr: Vec<Rule>,
    /// map[i] lists the source filters of dnr[i]: "list<TAB>line<TAB>text", joined by U+001F.
    pub map: Vec<String>,
    pub content: Content,
    pub report: Report,
}

/// A draft with the filters it came from.
#[derive(Debug, Clone)]
pub struct SourcedDraft {
    pub draft: Draft,
    pub sources: Vec<SourceRef>,
}

impl SourcedDraft {
    fn first(&self) -> (usize, u32) {
        self.sources.iter().map(|s| (s.list_index, s.line)).min().unwrap_or((usize::MAX, 0))
    }
}

/// Kinds of line, as far as the network compiler is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineKind {
    Empty,
    Comment,
    Cosmetic,
    Scriptlet,
    Html,
    Network,
}

pub fn classify(line: &str) -> LineKind {
    let t = line.trim();
    if t.is_empty() {
        return LineKind::Empty;
    }
    if t.starts_with('!') || (t.starts_with('[') && t.ends_with(']')) || t == "#" || t.starts_with("# ") || t.starts_with("####") {
        return LineKind::Comment;
    }
    for sep in ["##+js(", "#@#+js("] {
        if t.contains(sep) {
            return LineKind::Scriptlet;
        }
    }
    if t.contains("##^") || t.contains("#@#^") || t.contains("$$") || t.contains("$@$") {
        return LineKind::Html;
    }
    for sep in ["##", "#@#", "#?#", "#@?#", "#$#", "#@$#", "#%#", "#@%#"] {
        if t.contains(sep) {
            return LineKind::Cosmetic;
        }
    }
    LineKind::Network
}

struct Parsed {
    filter: NetworkFilter,
    source: SourceRef,
}

/// Compiles filter lists into one compile unit.
pub fn compile(lists: &[ListSource], opts: &CompileOptions) -> CompileUnit {
    let mut report = Report::default();
    let mut parsed: Vec<Parsed> = Vec::new();
    let mut dropped: Vec<Dropped> = Vec::new();
    let mut content = Content { trusted: opts.trusted, ..Content::default() };
    let mut seen_hide: HashSet<String> = HashSet::new();
    let mut seen_scriptlet: HashSet<String> = HashSet::new();
    let push_drop = |dropped: &mut Vec<Dropped>, src: &SourceRef, reason: String, exception: bool| {
        dropped.push(Dropped { list_index: src.list_index, list: src.list.clone(), line: src.line, text: src.text.clone(), reason, exception });
    };

    for (li, list) in lists.iter().enumerate() {
        let mut pp = Preprocessor::default();
        for (i, raw) in list.text.lines().enumerate() {
            report.lines += 1;
            let line = raw.trim();
            let src = SourceRef { list_index: li, list: list.id.to_string(), line: (i + 1) as u32, text: line.to_string() };
            match pp.line(line) {
                Directive::Control | Directive::Inactive => {
                    report.comments += 1;
                    continue;
                }
                Directive::Include => {
                    push_drop(&mut dropped, &src, "preprocessor-include".into(), false);
                    continue;
                }
                Directive::Active => {}
            }
            if line.len() > MAX_LINE_LEN {
                push_drop(&mut dropped, &src, "line-too-long".into(), false);
                continue;
            }
            match classify(line) {
                LineKind::Empty => {}
                LineKind::Comment => report.comments += 1,
                LineKind::Cosmetic | LineKind::Scriptlet => {
                    if classify(line) == LineKind::Cosmetic {
                        report.cosmetic_in += 1;
                    } else {
                        report.scriptlet_in += 1;
                    }
                    let srcref = format!("{}:{}", src.list, src.line);
                    match cosmetic::parse(line) {
                        // Untrusted sources may not restyle or remove elements, nor use
                        // trusted-* scriptlets (DESIGN.md section 16).
                        Ok(cosmetic::Cosmetic::Hide(filter)) if !opts.trusted && filter.action.is_some() => {
                            push_drop(&mut dropped, &src, "untrusted:action".into(), filter.exception);
                        }
                        Ok(cosmetic::Cosmetic::Scriptlet(filter)) if !opts.trusted && !filter.exception && filter.args.first().is_some_and(|n| n.starts_with("trusted-")) => {
                            push_drop(&mut dropped, &src, "untrusted:scriptlet".into(), false);
                        }
                        Ok(cosmetic::Cosmetic::Hide(filter)) => {
                            let key = format!("{:?}|{}|{}|{:?}", filter.hosts, filter.exception, filter.selector, filter.action);
                            if seen_hide.insert(key) {
                                report.cosmetic_out += 1;
                                content.hide.push(SourcedHide { filter, src: srcref });
                            }
                        }
                        Ok(cosmetic::Cosmetic::Scriptlet(filter)) => {
                            let key = format!("{:?}|{}|{:?}", filter.hosts, filter.exception, filter.args);
                            if seen_scriptlet.insert(key) {
                                report.scriptlet_out += 1;
                                content.scriptlets.push(SourcedScriptlet { filter, src: srcref });
                            }
                        }
                        Err(reason) => {
                            let exception = line.contains("#@");
                            push_drop(&mut dropped, &src, reason, exception);
                        }
                    }
                }
                LineKind::Html => push_drop(&mut dropped, &src, "html-filter".into(), false),
                LineKind::Network => {
                    if let Some(hosts) = network::hosts_entry(line) {
                        for h in hosts {
                            report.network_in += 1;
                            match network::parse(&format!("||{h}^")) {
                                Ok(filter) => parsed.push(Parsed { filter, source: src.clone() }),
                                Err(reason) => push_drop(&mut dropped, &src, reason, false),
                            }
                        }
                        continue;
                    }
                    report.network_in += 1;
                    match network::parse(line) {
                        Ok(filter) => parsed.push(Parsed { filter, source: src }),
                        Err(reason) => {
                            let exception = line.starts_with("@@");
                            push_drop(&mut dropped, &src, reason, exception);
                        }
                    }
                }
            }
        }
    }

    // $badfilter: cancels filters with the same canonical form.
    let bad: HashSet<String> = parsed.iter().filter(|p| p.filter.badfilter).map(|p| p.filter.canonical.clone()).collect();
    let mut kept: Vec<Parsed> = Vec::new();
    for p in parsed {
        if p.filter.badfilter {
            continue;
        }
        if bad.contains(&p.filter.canonical) {
            push_drop(&mut dropped, &p.source, "badfiltered".into(), p.filter.exception);
            continue;
        }
        if !p.filter.cosmetic_off.is_empty() {
            // `@@…$elemhide/$generichide/$specifichide` switch cosmetic filtering
            // off for documents the pattern matches; they are not network
            // exceptions. Only hostname patterns (or domain= lists) map onto
            // the hostnames the content runtime works with.
            let hosts: Option<Vec<String>> = match &p.filter.pattern {
                network::Pattern::Host(h) => Some(vec![h.clone()]),
                network::Pattern::Any if !p.filter.domains.include.is_empty() => Some(p.filter.domains.include.clone()),
                _ => None,
            };
            match hosts {
                Some(hosts) => {
                    for kind in &p.filter.cosmetic_off {
                        let kind = match kind {
                            network::CosmeticOff::Elemhide => "elemhide",
                            network::CosmeticOff::Generichide => "generichide",
                            network::CosmeticOff::Specifichide => "specifichide",
                        };
                        content.cosmetic_off.push(CosmeticOff { kind: kind.into(), hosts: hosts.clone(), src: format!("{}:{}", p.source.list, p.source.line) });
                    }
                }
                None => push_drop(&mut dropped, &p.source, "cosmetic-off-pattern".into(), true),
            }
            continue;
        }
        kept.push(p);
    }

    // Exceptions to modifiers (`@@…$removeparam=x`, `@@…$csp=…`) are resolved
    // against the filters they target (DESIGN.md section 5, rule 3).
    let copts = ConvertOptions { priority_offset: opts.priority_offset, trusted: opts.trusted, resources: &opts.resources };
    let mut drafts: Vec<SourcedDraft> = Vec::new();
    let (mod_exceptions, mut kept): (Vec<Parsed>, Vec<Parsed>) = kept.into_iter().partition(|p| p.filter.exception && p.filter.modifier.is_some());
    let mut cancelled: HashSet<usize> = HashSet::new();
    let mut extra_exclusions: HashMap<usize, Vec<String>> = HashMap::new();
    for e in &mod_exceptions {
        let mut applied = false;
        for (i, t) in kept.iter().enumerate() {
            if t.filter.exception || t.filter.modifier != e.filter.modifier || t.filter.pattern != e.filter.pattern || !same_except_domains(&t.filter, &e.filter) {
                continue;
            }
            if e.filter.domains.is_empty() {
                cancelled.insert(i);
                applied = true;
            } else if e.filter.domains.exclude.is_empty() && e.filter.domains.include_entities == 0 && t.filter.domains.include.is_empty() && t.filter.domains.include_entities == 0 {
                extra_exclusions.entry(i).or_default().extend(e.filter.domains.include.iter().cloned());
                applied = true;
            }
        }
        if !applied {
            if matches!(e.filter.pattern, network::Pattern::Regex(_)) {
                // Keep every regex rule under the regex budget and Chromium check below.
                push_drop(&mut dropped, &e.source, "modifier-exception-unresolved".into(), true);
                continue;
            }
            match convert::modifier_exception_allow(&e.filter, &copts) {
                Ok(ds) => {
                    *report.approximated.entry("modifier-exception-as-allow".into()).or_default() += 1;
                    drafts.extend(ds.into_iter().map(|d| SourcedDraft { draft: d, sources: vec![e.source.clone()] }));
                }
                Err(reason) => push_drop(&mut dropped, &e.source, reason, true),
            }
        }
    }
    for (i, t) in kept.iter_mut().enumerate() {
        if let Some(ex) = extra_exclusions.remove(&i) {
            for d in ex {
                if let Err(pos) = t.filter.domains.exclude.binary_search(&d) {
                    t.filter.domains.exclude.insert(pos, d);
                }
            }
        }
    }

    // Convert.
    let mut regex_count = 0usize;
    for (i, p) in kept.into_iter().enumerate() {
        if cancelled.contains(&i) {
            push_drop(&mut dropped, &p.source, "cancelled-by-exception".into(), false);
            continue;
        }
        match convert::convert(&p.filter, &copts) {
            Ok(ds) => {
                if let Some(re) = ds.iter().find_map(|d| d.condition.regex_filter.as_ref()) {
                    if let Some(why) = opts.rejected_regex.get(re) {
                        push_drop(&mut dropped, &p.source, format!("regex-chromium:{why}"), p.filter.exception);
                        continue;
                    }
                    if opts.max_regex.is_some_and(|m| regex_count + ds.len() > m) {
                        push_drop(&mut dropped, &p.source, "regex-over-budget".into(), p.filter.exception);
                        continue;
                    }
                    regex_count += ds.len();
                }
                for d in ds {
                    drafts.push(SourcedDraft { draft: d, sources: vec![p.source.clone()] });
                }
            }
            Err(reason) => push_drop(&mut dropped, &p.source, reason, p.filter.exception),
        }
    }

    let before = drafts.len();
    let mut drafts = if opts.merge { merge::merge(drafts) } else { merge::dedupe(drafts) };
    report.merged = before - drafts.len();

    // Deterministic order: by first source position, then by content.
    drafts.sort_by(|a, b| a.first().cmp(&b.first()).then_with(|| a.draft.cmp(&b.draft)));

    // Budgets, in list order.
    let mut out: Vec<SourcedDraft> = Vec::new();
    let mut unsafe_count = 0usize;
    for d in drafts {
        let is_unsafe = !d.draft.action.kind.is_safe();
        let over_rules = opts.max_rules.is_some_and(|m| out.len() >= m);
        let over_unsafe = is_unsafe && opts.max_unsafe.is_some_and(|m| unsafe_count >= m);
        if over_rules || over_unsafe {
            for s in &d.sources {
                push_drop(&mut dropped, s, "over-budget".into(), d.draft.action.kind == hormuz_dnr::ActionType::Allow);
            }
            continue;
        }
        if is_unsafe {
            unsafe_count += 1;
        }
        out.push(d);
    }

    let mut unit = CompileUnit::default();
    for (i, d) in out.into_iter().enumerate() {
        let id = opts.id_base + i as u32;
        if d.draft.is_regex() {
            report.regex_out += 1;
        }
        if !d.draft.action.kind.is_safe() {
            report.unsafe_out += 1;
        }
        unit.map.push(
            d.sources
                .iter()
                .map(|s| format!("{}\t{}\t{}", s.list, s.line, s.text))
                .collect::<Vec<_>>()
                .join(&MAP_SEPARATOR.to_string()),
        );
        unit.dnr.push(Rule { id, priority: d.draft.priority, action: d.draft.action, condition: d.draft.condition });
    }
    report.rules_out = unit.dnr.len();

    // In list order; each (filter, reason) once.
    dropped.sort_by(|a, b| (a.list_index, a.line, &a.text, &a.reason).cmp(&(b.list_index, b.line, &b.text, &b.reason)));
    let mut seen = HashSet::new();
    dropped.retain(|d| seen.insert((d.list_index, d.line, d.text.clone(), d.reason.clone())));
    for d in &dropped {
        *report.dropped_by_reason.entry(d.reason.clone()).or_default() += 1;
        if d.exception {
            report.dropped_exceptions += 1;
        }
    }
    report.dropped = dropped;
    unit.report = report;
    unit.content = content;
    unit
}

/// True if two filters differ at most in their domain= lists.
fn same_except_domains(a: &NetworkFilter, b: &NetworkFilter) -> bool {
    a.match_case == b.match_case
        && a.types == b.types
        && a.not_types == b.not_types
        && a.party == b.party
        && a.to == b.to
        && a.denyallow == b.denyallow
        && a.methods == b.methods
        && a.not_methods == b.not_methods
        && a.header == b.header
        && matches!((&a.modifier, &b.modifier), (Some(x), Some(y)) if same_modifier(x, y))
}

fn same_modifier(a: &Modifier, b: &Modifier) -> bool {
    a == b
}
