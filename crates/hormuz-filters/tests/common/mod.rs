//! Helpers shared by the integration tests.
#![allow(dead_code)]

use hormuz_dnr::Rule;
use hormuz_filters::resources::{Resource, Resources};
use hormuz_filters::{CompileOptions, CompileUnit, ListSource, compile};
use std::path::PathBuf;

/// A small resource table like the vendored one.
pub fn resources() -> Resources {
    let r = |name: &str, aliases: &[&str], types: &[&str]| Resource {
        name: name.into(),
        aliases: aliases.iter().map(|s| s.to_string()).collect(),
        file: name.into(),
        types: types.iter().map(|s| s.to_string()).collect(),
    };
    Resources::from_list(&[
        r("noop.js", &["noopjs"], &["script"]),
        r("1x1.gif", &["1x1-transparent.gif"], &["image"]),
        r("noop.txt", &["nooptext"], &["xmlhttprequest", "other"]),
        r("google-analytics_analytics.js", &["googletagmanager_gtm.js"], &["script"]),
    ])
}

pub fn options() -> CompileOptions {
    CompileOptions { resources: resources(), ..CompileOptions::default() }
}

pub fn compile_text(text: &str) -> CompileUnit {
    compile(&[ListSource { id: "t", text }], &options())
}

pub fn compile_with(text: &str, opts: &CompileOptions) -> CompileUnit {
    compile(&[ListSource { id: "t", text }], opts)
}

/// Rules for one filter (panics if it was dropped).
pub fn rules(filter: &str) -> Vec<Rule> {
    let u = compile_text(filter);
    assert!(u.report.dropped.is_empty(), "{filter} dropped: {:?}", u.report.dropped);
    u.dnr
}

/// The rule for a filter that compiles to exactly one rule, as JSON.
pub fn one(filter: &str) -> serde_json::Value {
    let r = rules(filter);
    assert_eq!(r.len(), 1, "{filter} gave {} rules", r.len());
    let mut v = serde_json::to_value(&r[0]).unwrap();
    v.as_object_mut().unwrap().remove("id");
    v
}

/// The drop reason for a filter that is dropped.
pub fn dropped(filter: &str) -> String {
    let u = compile_text(filter);
    assert!(u.dnr.is_empty(), "{filter} produced rules: {:?}", u.dnr);
    assert_eq!(u.report.dropped.len(), 1, "{filter}: {:?}", u.report.dropped);
    u.report.dropped[0].reason.clone()
}

/// lists/cache/<id>.txt, if fetched.
pub fn cached_list(id: &str) -> Option<String> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../lists/cache").join(format!("{id}.txt"));
    std::fs::read_to_string(p).ok()
}
