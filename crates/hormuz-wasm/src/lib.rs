//! WebAssembly API of HormuzBlocker (DESIGN.md section 5, "Analyzer").
//!
//! The Analyzer wraps adblock-rust's `Engine`. It answers "which filter would
//! match this request?" for the logger, dry runs and the URL tester. It never
//! makes a blocking decision (decision D5).
//!
//! M0 provides only the Analyzer. `compile()` and `validateFilter()` arrive in M4.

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
