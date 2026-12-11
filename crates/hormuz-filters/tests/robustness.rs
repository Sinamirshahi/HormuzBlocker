//! Robustness (ROADMAP M1): list text is hostile input. The compiler must not
//! panic on anything and must give byte-identical output for the same input.
//!
//! Longer runs: PROPTEST_CASES=200000 cargo test --release -p hormuz-filters --test robustness

mod common;
use common::*;
use proptest::prelude::*;

/// Filter-shaped lines: anchors, pattern characters and real option names.
fn filter_like() -> impl Strategy<Value = String> {
    let prefix = prop::sample::select(vec!["", "@@", "||", "|", "/", "@@||", "0.0.0.0 ", "##", "!#if ", "!#endif", "example.com##", "#@#"]);
    let body = "[a-zA-Z0-9./*^|_:?&=%-]{0,40}";
    let opt = prop::sample::select(vec![
        "script", "~image", "3p", "1p", "important", "match-case", "document", "all", "popup", "badfilter",
        "domain=a.com|~b.a.com", "domain=x.*", "to=c.com", "denyallow=d.com", "method=post|~get", "header=via:1.1",
        "redirect=noopjs", "redirect=1x1.gif:5", "redirect-rule=noopjs", "removeparam", "removeparam=utm", "removeparam=/x/",
        "csp=script-src 'none'", "permissions=a=()|b=()", "generichide", "elemhide", "xhr", "frame", "css", "", "~", "=", "domain=",
    ]);
    let opts = prop::collection::vec(opt, 0..5).prop_map(|v| if v.is_empty() { String::new() } else { format!("${}", v.join(",")) });
    (prefix, body, opts).prop_map(|(p, b, o)| format!("{p}{b}{o}"))
}

fn line() -> impl Strategy<Value = String> {
    prop_oneof![
        4 => filter_like(),
        1 => "\\PC{0,60}",
        1 => any::<String>(),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 2000, .. ProptestConfig::default() })]

    #[test]
    fn never_panics_and_is_deterministic(lines in prop::collection::vec(line(), 0..30)) {
        let text = lines.join("\n");
        let a = compile_text(&text);
        let b = compile_text(&text);
        prop_assert_eq!(serde_json::to_string(&a).unwrap(), serde_json::to_string(&b).unwrap());
        // Every emitted rule serialises and has a positive id and priority.
        for r in &a.dnr {
            prop_assert!(r.id >= 1 && r.priority >= 1);
        }
        prop_assert_eq!(a.dnr.len(), a.map.len());
    }
}

#[test]
fn real_lists_compile_deterministically_and_fast() {
    let ids = ["ublock-filters", "easylist", "easyprivacy"];
    let Some(texts) = ids.iter().map(|id| cached_list(id)).collect::<Option<Vec<_>>>() else {
        eprintln!("robustness: lists/cache missing; run `npm run fetch-lists` (test skipped)");
        return;
    };
    let sources: Vec<hormuz_filters::ListSource> = ids.iter().zip(&texts).map(|(id, text)| hormuz_filters::ListSource { id, text }).collect();
    let t = std::time::Instant::now();
    let a = hormuz_filters::compile(&sources, &options());
    let elapsed = t.elapsed();
    let b = hormuz_filters::compile(&sources, &options());
    assert_eq!(serde_json::to_string(&a).unwrap(), serde_json::to_string(&b).unwrap());
    eprintln!("robustness: core lists compiled in {elapsed:?} ({} rules)", a.dnr.len());
    if !cfg!(debug_assertions) {
        assert!(elapsed.as_secs() < 10, "compiling the core lists took {elapsed:?}");
    }
}
