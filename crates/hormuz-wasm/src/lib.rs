//! WebAssembly API of HormuzBlocker (DESIGN.md section 5, "Analyzer").
//!
//! The Analyzer wraps adblock-rust's `Engine`. It answers "which filter would
//! match this request?" for the logger, dry runs and the URL tester. It never
//! makes a blocking decision (decision D5).
//!
//! `compile()` and `validateFilter()` run the filter compiler in the browser:
//! for the user's own filters (DESIGN.md section 19.2) and for list updates
//! (section 21.3). Both take and return JSON text, so the output is the same
//! JSON the native CLI writes.

#![forbid(unsafe_code)]

use adblock::Engine;
use adblock::lists::{FilterSet, ParseOptions};
use adblock::request::Request;
use serde::Serialize;
use wasm_bindgen::prelude::*;

/// Result of checking one request against the filters.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    pub blocked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exception: Option<String>,
    pub important: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirect: Option<String>,
}

/// Errors surfaced to JavaScript as exceptions.
#[derive(Debug, PartialEq, Eq)]
pub enum AnalyzerError {
    BadUrl,
    BadSnapshot,
}

impl std::fmt::Display for AnalyzerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AnalyzerError::BadUrl => f.write_str("request URL or source URL could not be parsed"),
            AnalyzerError::BadSnapshot => f.write_str("engine snapshot is corrupt or from another version"),
        }
    }
}

impl std::error::Error for AnalyzerError {}

/// Native core of the Analyzer, also used by `cargo test`.
pub struct AnalyzerCore {
    engine: Engine,
}

impl AnalyzerCore {
    /// Builds an engine in debug mode, so verdicts carry the matching filter text.
    pub fn from_filters(text: &str) -> Self {
        let mut set = FilterSet::new(true);
        set.add_filter_list(text.to_owned(), ParseOptions::default());
        Self { engine: Engine::new_with_filter_set(set) }
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, AnalyzerError> {
        let mut engine = Engine::default();
        engine.deserialize(bytes).map_err(|_| AnalyzerError::BadSnapshot)?;
        Ok(Self { engine })
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        self.engine.serialize()
    }

    pub fn check(
        &self,
        url: &str,
        source_url: &str,
        request_type: &str,
        method: &str,
    ) -> Result<Verdict, AnalyzerError> {
        let request = Request::new(url, source_url, request_type, method)
            .map_err(|_| AnalyzerError::BadUrl)?;
        let result = self.engine.check_network_request(&request);
        Ok(Verdict {
            blocked: result.should_block(),
            filter: result.filter.and_then(|f| f.raw_line),
            exception: result.exception.and_then(|e| e.raw_line),
            important: result.important,
            redirect: result.redirect,
        })
    }
}

/// JavaScript-facing Analyzer.
#[wasm_bindgen]
pub struct Analyzer {
    core: AnalyzerCore,
}

#[wasm_bindgen]
impl Analyzer {
    #[wasm_bindgen(js_name = fromFilters)]
    pub fn from_filters(text: &str) -> Analyzer {
        Analyzer { core: AnalyzerCore::from_filters(text) }
    }

    #[wasm_bindgen(js_name = fromBytes)]
    pub fn from_bytes(bytes: &[u8]) -> Result<Analyzer, JsError> {
        Ok(Analyzer { core: AnalyzerCore::from_bytes(bytes)? })
    }

    #[wasm_bindgen(js_name = toBytes)]
    pub fn to_bytes(&self) -> Vec<u8> {
        self.core.to_bytes()
    }

    /// Returns `{ blocked, filter?, exception?, important, redirect? }`.
    pub fn check(
        &self,
        url: &str,
        source_url: &str,
        request_type: &str,
        method: Option<String>,
    ) -> Result<JsValue, JsError> {
        let verdict =
            self.core.check(url, source_url, request_type, method.as_deref().unwrap_or("GET"))?;
        Ok(serde_wasm_bindgen::to_value(&verdict)?)
    }
}

// ---------------------------------------------------------------------------
// The filter compiler.

use hormuz_filters::lines::{kind_and_scope, line_info, LineInfo, OFF_PREFIX};
use hormuz_filters::resources::{Resource, Resources};
use hormuz_filters::{compile as compile_lists, CompileOptions, CompileUnit, ListSource};
use serde::Deserialize;
use std::collections::HashMap;

/// Compile options as JavaScript passes them (camelCase JSON).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsCompileOptions {
    pub id_base: u32,
    #[serde(default)]
    pub priority_offset: u32,
    #[serde(default)]
    pub max_rules: Option<usize>,
    #[serde(default)]
    pub max_regex: Option<usize>,
    #[serde(default)]
    pub max_unsafe: Option<usize>,
    #[serde(default)]
    pub merge: bool,
    #[serde(default)]
    pub trusted: bool,
    /// regexFilter values Chromium refused, with the reason.
    #[serde(default)]
    pub rejected_regex: HashMap<String, String>,
    /// The redirect resources (extension/src/war/resources.json, `resources`).
    #[serde(default)]
    pub resources: Vec<Resource>,
    /// Add per-line status for the first list (`lines`).
    #[serde(default)]
    pub lines: bool,
}

impl JsCompileOptions {
    fn to_options(&self) -> CompileOptions {
        CompileOptions {
            id_base: self.id_base,
            priority_offset: self.priority_offset,
            max_rules: self.max_rules,
            max_regex: self.max_regex,
            max_unsafe: self.max_unsafe,
            merge: self.merge,
            trusted: self.trusted,
            resources: Resources::from_list(&self.resources),
            rejected_regex: self.rejected_regex.clone(),
        }
    }
}

#[derive(Serialize)]
struct CompileOutput<'a> {
    #[serde(flatten)]
    unit: &'a CompileUnit,
    #[serde(skip_serializing_if = "Option::is_none")]
    lines: Option<Vec<LineInfo>>,
}

/// Native core of `compile`, also used by `cargo test`.
pub fn compile_json(ids: &[String], texts: &[String], options_json: &str) -> Result<String, String> {
    if ids.len() != texts.len() {
        return Err("ids and texts differ in length".into());
    }
    let js: JsCompileOptions = serde_json::from_str(options_json).map_err(|e| format!("options: {e}"))?;
    let lists: Vec<ListSource> = ids.iter().zip(texts).map(|(id, text)| ListSource { id, text }).collect();
    let unit = compile_lists(&lists, &js.to_options());
    let lines = (js.lines && !texts.is_empty()).then(|| line_info(&texts[0], &unit.report, 0));
    serde_json::to_string(&CompileOutput { unit: &unit, lines }).map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Validation<'a> {
    kind: &'static str,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    scope: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<Preview<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview<'a> {
    dnr: &'a [hormuz_dnr::Rule],
    hide: &'a [hormuz_filters::SourcedHide],
    scriptlets: &'a [hormuz_filters::SourcedScriptlet],
    cosmetic_off: &'a [hormuz_filters::CosmeticOff],
}

/// Native core of `validateFilter`, also used by `cargo test`.
pub fn validate_json(line: &str, options_json: &str) -> Result<String, String> {
    let js: JsCompileOptions = serde_json::from_str(options_json).map_err(|e| format!("options: {e}"))?;
    let t = line.trim();
    if let Some(rest) = t.strip_prefix(OFF_PREFIX) {
        let (kind, scope) = kind_and_scope(rest).unwrap_or(("comment", Vec::new()));
        let v = Validation { kind, status: "off", reason: None, scope, preview: None };
        return serde_json::to_string(&v).map_err(|e| e.to_string());
    }
    let Some((kind, scope)) = kind_and_scope(t) else {
        let v = Validation { kind: "comment", status: "ok", reason: None, scope: Vec::new(), preview: None };
        return serde_json::to_string(&v).map_err(|e| e.to_string());
    };
    let unit = compile_lists(&[ListSource { id: "line", text: t }], &js.to_options());
    let info = line_info(t, &unit.report, 0).into_iter().next();
    let (status, reason) = match info {
        Some(i) => (i.state, i.reason),
        None => ("dropped", Some("not-a-filter".to_string())),
    };
    let preview = Preview { dnr: &unit.dnr, hide: &unit.content.hide, scriptlets: &unit.content.scriptlets, cosmetic_off: &unit.content.cosmetic_off };
    let v = Validation { kind, status, reason, scope, preview: Some(preview) };
    serde_json::to_string(&v).map_err(|e| e.to_string())
}

/// Compiles filter lists. `ids[i]` names `texts[i]`; `options` is JSON
/// (`JsCompileOptions`). Returns the compile unit as JSON:
/// `{ dnr, map, content, report, lines? }`.
#[wasm_bindgen]
pub fn compile(ids: Vec<String>, texts: Vec<String>, options: &str) -> Result<String, JsError> {
    compile_json(&ids, &texts, options).map_err(|e| JsError::new(&e))
}

/// Checks one filter line with the given compile options. Returns JSON:
/// `{ kind, status, reason?, scope, preview? }`.
#[wasm_bindgen(js_name = validateFilter)]
pub fn validate_filter(line: &str, options: &str) -> Result<String, JsError> {
    validate_json(line, options).map_err(|e| JsError::new(&e))
}

#[cfg(test)]
mod compile_tests {
    use super::*;

    const USER: &str = r#"{"idBase":100000,"priorityOffset":100,"merge":false,"trusted":true,"lines":true,
        "resources":[{"name":"noopjs","aliases":["noop.js"],"file":"noop.js","types":["script"]}]}"#;

    #[test]
    fn compiles_user_filters_with_lines() {
        let out = compile_json(&["user".into()], &["||ads.example^\nsite.example##.promo\n||r.example/x.js$script,redirect=noopjs".into()], USER).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let dnr = v["dnr"].as_array().unwrap();
        assert_eq!(dnr[0]["id"], 100000);
        assert_eq!(dnr[0]["priority"], 110);
        assert!(dnr.iter().any(|r| r["action"]["type"] == "redirect"), "{out}");
        assert_eq!(v["content"]["hide"][0]["selector"], ".promo");
        assert_eq!(v["lines"].as_array().unwrap().len(), 3);
        assert_eq!(v["lines"][1]["scope"][0], "site.example");
    }

    #[test]
    fn same_json_as_the_native_writer() {
        // The list updater compares rules by their JSON (DESIGN.md 21.3).
        let unit = compile_lists(&[ListSource { id: "l", text: "||a.example^$script\n" }], &CompileOptions::default());
        let out = compile_json(&["l".into()], &["||a.example^$script\n".into()], r#"{"idBase":1,"merge":true,"trusted":true}"#).unwrap();
        let native = serde_json::to_string(&unit.dnr).unwrap();
        assert!(out.starts_with(&format!("{{\"dnr\":{native},")), "{out}");
    }

    #[test]
    fn validates_one_line() {
        let v: serde_json::Value = serde_json::from_str(&validate_json("site.example##.ad", USER).unwrap()).unwrap();
        assert_eq!((v["kind"].as_str(), v["status"].as_str()), (Some("cosmetic"), Some("ok")));
        assert_eq!(v["preview"]["hide"][0]["selector"], ".ad");
        let v: serde_json::Value = serde_json::from_str(&validate_json("||x.example^$popup", USER).unwrap()).unwrap();
        assert_eq!(v["status"], "dropped");
        assert!(v["reason"].is_string());
        let v: serde_json::Value = serde_json::from_str(&validate_json("!~ site.example##.ad", USER).unwrap()).unwrap();
        assert_eq!((v["kind"].as_str(), v["status"].as_str()), (Some("cosmetic"), Some("off")));
        let v: serde_json::Value = serde_json::from_str(&validate_json("! a comment", USER).unwrap()).unwrap();
        assert_eq!(v["kind"], "comment");
        let v: serde_json::Value = serde_json::from_str(&validate_json("||ads.example^$domain=site.example", USER).unwrap()).unwrap();
        assert_eq!(v["preview"]["dnr"][0]["priority"], 110);
        assert_eq!(v["scope"][0], "site.example");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILTERS: &str = "\
! comment
||ads.example^
@@||ads.example/allowed/
||tracker.example^$third-party,important
";

    #[test]
    fn debug_mode_returns_the_matching_filter_text() {
        let a = AnalyzerCore::from_filters(FILTERS);
        let v = a.check("https://ads.example/banner.js", "https://site.example/", "script", "GET").unwrap();
        assert!(v.blocked);
        assert_eq!(v.filter.as_deref(), Some("||ads.example^"));
        assert_eq!(v.exception, None);
    }

    #[test]
    fn exception_is_reported() {
        let a = AnalyzerCore::from_filters(FILTERS);
        let v = a.check("https://ads.example/allowed/x.js", "https://site.example/", "script", "GET").unwrap();
        assert!(!v.blocked);
        assert_eq!(v.filter.as_deref(), Some("||ads.example^"));
        assert_eq!(v.exception.as_deref(), Some("@@||ads.example/allowed/"));
    }

    #[test]
    fn important_is_reported() {
        let a = AnalyzerCore::from_filters(FILTERS);
        let v = a.check("https://tracker.example/p.gif", "https://site.example/", "image", "GET").unwrap();
        assert!(v.blocked);
        assert!(v.important);
    }

    #[test]
    fn unmatched_request_is_allowed() {
        let a = AnalyzerCore::from_filters(FILTERS);
        let v = a.check("https://cdn.example/lib.js", "https://site.example/", "script", "GET").unwrap();
        assert_eq!(
            v,
            Verdict { blocked: false, filter: None, exception: None, important: false, redirect: None }
        );
    }

    #[test]
    fn bad_url_is_an_error() {
        let a = AnalyzerCore::from_filters(FILTERS);
        assert_eq!(a.check("not a url", "https://site.example/", "script", "GET"), Err(AnalyzerError::BadUrl));
    }

    /// The logger caches engines as snapshots (DESIGN.md section 9), which only
    /// works if the filter text survives the round trip. Verified in M0.
    #[test]
    fn snapshot_round_trip_keeps_filter_text() {
        let a = AnalyzerCore::from_filters(FILTERS);
        let b = AnalyzerCore::from_bytes(&a.to_bytes()).unwrap();
        let v = b.check("https://ads.example/allowed/x.js", "https://site.example/", "script", "GET").unwrap();
        assert!(!v.blocked);
        assert_eq!(v.filter.as_deref(), Some("||ads.example^"));
        assert_eq!(v.exception.as_deref(), Some("@@||ads.example/allowed/"));
    }

    #[test]
    fn corrupt_snapshot_is_rejected() {
        assert!(matches!(AnalyzerCore::from_bytes(b"garbage"), Err(AnalyzerError::BadSnapshot)));
    }
}
