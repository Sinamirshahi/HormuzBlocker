//! One test per row of the option table in DESIGN.md section 5, for the
//! supported form and for each drop reason.

mod common;
use common::*;
use hormuz_filters::{CompileOptions, ListSource, compile};
use serde_json::json;

// --- patterns ---------------------------------------------------------------

#[test]
fn url_filter_passes_through() {
    assert_eq!(one("||ads.example/banner^*.gif|"), json!({"priority":10,"action":{"type":"block"},"condition":{"urlFilter":"||ads.example/banner^*.gif|"}}));
    assert_eq!(one("|https://x.example/ad"), json!({"priority":10,"action":{"type":"block"},"condition":{"urlFilter":"|https://x.example/ad"}}));
    assert_eq!(one("/ads/*$script"), json!({"priority":10,"action":{"type":"block"},"condition":{"urlFilter":"/ads/","resourceTypes":["script"]}}));
}

#[test]
fn url_filter_is_lowercased_unless_match_case() {
    assert_eq!(one("/AdBanner.")["condition"]["urlFilter"], "/adbanner.");
    assert_eq!(one("/AdBanner.$match-case"), json!({"priority":10,"action":{"type":"block"},"condition":{"urlFilter":"/AdBanner.","isUrlFilterCaseSensitive":true}}));
}

#[test]
fn hostname_filters_become_request_domains() {
    assert_eq!(one("||ads.example^"), json!({"priority":10,"action":{"type":"block"},"condition":{"requestDomains":["ads.example"]}}));
    assert_eq!(one("0.0.0.0 ads.example"), json!({"priority":10,"action":{"type":"block"},"condition":{"requestDomains":["ads.example"]}}));
    assert_eq!(one("ads.example"), json!({"priority":10,"action":{"type":"block"},"condition":{"requestDomains":["ads.example"]}}));
    assert_eq!(one("||1.2.3.4^"), json!({"priority":10,"action":{"type":"block"},"condition":{"requestDomains":["1.2.3.4"]}}));
}

#[test]
fn hostname_filters_with_the_same_options_merge() {
    let u = compile_text("||a.example^$3p\n||b.example^$third-party\n||sub.a.example^$3p\n||c.example^");
    assert_eq!(u.dnr.len(), 2);
    assert_eq!(u.dnr[0].condition.request_domains.as_deref(), Some(&["a.example".to_string(), "b.example".to_string()][..]));
    assert_eq!(u.map[0].split('\u{1F}').count(), 3, "map keeps every source filter");
}

#[test]
fn non_ascii_hosts_become_punycode() {
    assert_eq!(one("||bücher.example^")["condition"]["requestDomains"], json!(["xn--bcher-kva.example"]));
    assert_eq!(dropped("/wérbung/"), "non-ascii");
}

#[test]
fn leading_domain_wildcard_is_dropped() {
    assert_eq!(dropped("||*.example^"), "pattern-leading-domain-wildcard");
}

#[test]
fn empty_pattern_needs_some_constraint() {
    assert_eq!(one("*$script,domain=x.example"), json!({"priority":10,"action":{"type":"block"},"condition":{"initiatorDomains":["x.example"],"resourceTypes":["script"]}}));
    assert_eq!(dropped("*"), "pattern-matches-everything");
    assert_eq!(dropped("|"), "pattern-matches-everything");
    assert_eq!(dropped("|*^"), "pattern-matches-everything");
    // Whole-web blocks by type or party alone are never meant.
    assert_eq!(dropped("$script"), "pattern-too-broad");
    assert_eq!(dropped("$third-party,domain=~x.example"), "pattern-too-broad");
    // Global modifiers are meant.
    assert_eq!(rules("$removeparam=utm_source").len(), 2);
}

#[test]
fn plain_regex_becomes_a_url_filter() {
    assert_eq!(one("/AdServer/")["condition"], json!({"urlFilter":"adserver"}));
    assert_eq!(one("/ads/banner/$match-case")["condition"], json!({"urlFilter":"ads/banner","isUrlFilterCaseSensitive":true}));
    assert!(one("/ad[0-9]/")["condition"]["regexFilter"].is_string());
}

#[test]
fn domain_on_page_level_rules_uses_top_domains_for_main_frame() {
    // The CSP goes into site.example's own pages (topDomains = destination for
    // main_frame) and into frames embedded by site.example (initiatorDomains).
    let r = serde_json::to_value(rules("*$csp=script-src 'none',domain=site.example|~sub.site.example")).unwrap();
    assert_eq!(r.as_array().unwrap().len(), 2);
    let main = r.as_array().unwrap().iter().find(|x| x["condition"]["resourceTypes"] == json!(["main_frame"])).unwrap();
    assert_eq!(main["condition"]["topDomains"], json!(["site.example"]));
    assert_eq!(main["condition"]["excludedTopDomains"], json!(["sub.site.example"]));
    assert!(main["condition"]["initiatorDomains"].is_null());
    let frame = r.as_array().unwrap().iter().find(|x| x["condition"]["resourceTypes"] == json!(["sub_frame"])).unwrap();
    assert_eq!(frame["condition"]["initiatorDomains"], json!(["site.example"]));
    // Rules without main_frame keep initiatorDomains.
    assert_eq!(one("||x.example/a$script,domain=site.example")["condition"]["initiatorDomains"], json!(["site.example"]));
}

#[test]
fn regex_filters() {
    assert_eq!(one("/ad[0-9]+\\.js/$script"), json!({"priority":10,"action":{"type":"block"},"condition":{"regexFilter":"ad[0-9]+\\.js","resourceTypes":["script"]}}));
    assert_eq!(dropped("/^https:\\/\\/(?=x)ads/"), "regex-invalid");
    let mut opts = options();
    opts.rejected_regex.insert("too(big)+".into(), "memoryLimitExceeded".into());
    assert_eq!(compile_with("/too(big)+/", &opts).report.dropped[0].reason, "regex-chromium:memoryLimitExceeded");
    opts.max_regex = Some(1);
    let u = compile_with("/a[0-9]/\n/b[0-9]/", &opts);
    assert_eq!(u.dnr.len(), 1);
    assert_eq!(u.report.dropped[0].reason, "regex-over-budget");
}

// --- types and party ----------------------------------------------------------

#[test]
fn type_options_and_negations() {
    assert_eq!(one("||x.example/a$css,xhr,frame")["condition"]["resourceTypes"], json!(["sub_frame", "stylesheet", "xmlhttprequest"]));
    let all_but = one("||x.example/a$~image,~script");
    let types: Vec<String> = serde_json::from_value(all_but["condition"]["resourceTypes"].clone()).unwrap();
    assert!(!types.contains(&"image".to_string()) && !types.contains(&"script".to_string()) && !types.contains(&"main_frame".to_string()));
    assert_eq!(types.len(), 12);
    assert_eq!(one("||x.example/a$ping,beacon,object-subrequest")["condition"]["resourceTypes"], json!(["object", "ping"]));
}

#[test]
fn document_and_all() {
    assert_eq!(one("||x.example^$document")["condition"]["resourceTypes"], json!(["main_frame"]));
    assert_eq!(one("||x.example^$all")["condition"]["resourceTypes"].as_array().unwrap().len(), 15);
}

#[test]
fn party() {
    assert_eq!(one("||x.example/a$3p")["condition"]["domainType"], "thirdParty");
    assert_eq!(one("||x.example/a$1p")["condition"]["domainType"], "firstParty");
    assert_eq!(one("||x.example/a$~third-party")["condition"]["domainType"], "firstParty");
}

#[test]
fn unsupported_types_and_options_are_dropped() {
    assert_eq!(dropped("||x.example^$popup"), "type-unsupported-only");
    assert_eq!(dropped("||x.example^$inline-script"), "type-unsupported-only");
    assert_eq!(one("||x.example/a$script,popup")["condition"]["resourceTypes"], json!(["script"]));
    for opt in ["strict1p", "strict3p", "genericblock", "cname", "replace=/a/b/", "urltransform=/a/b/", "urlskip=?url", "ipaddress=1.2.3.4", "sitekey=abc"] {
        let name = opt.split('=').next().unwrap();
        assert_eq!(dropped(&format!("||x.example^${opt}")), format!("option-unsupported:{name}"), "{opt}");
    }
}

// --- domains ------------------------------------------------------------------

#[test]
fn domain_option() {
    assert_eq!(
        one("||x.example/a$domain=a.example|~b.a.example|c.example")["condition"],
        json!({"urlFilter":"||x.example/a","initiatorDomains":["a.example","c.example"],"excludedInitiatorDomains":["b.a.example"]})
    );
    assert_eq!(one("||x.example/a$from=a.example")["condition"]["initiatorDomains"], json!(["a.example"]));
}

#[test]
fn entities_cannot_be_expressed() {
    assert_eq!(one("||x.example/a$domain=a.example|b.*")["condition"]["initiatorDomains"], json!(["a.example"]));
    assert_eq!(dropped("||x.example/a$domain=b.*"), "domain-entity-only");
    assert_eq!(dropped("||x.example/a$domain=~b.*"), "domain-negated-entity");
    assert_eq!(dropped("||x.example/a$domain=/re/"), "domain-regex");
}

#[test]
fn to_and_denyallow() {
    assert_eq!(one("*$script,to=a.example|~b.a.example,domain=s.example")["condition"]["requestDomains"], json!(["a.example"]));
    assert_eq!(one("*$script,to=a.example")["condition"]["requestDomains"], json!(["a.example"]));
    assert_eq!(one("*$script,to=a.example|~b.a.example,domain=s.example")["condition"]["excludedRequestDomains"], json!(["b.a.example"]));
    assert_eq!(one("*$script,3p,denyallow=cdn.example,domain=s.example")["condition"]["excludedRequestDomains"], json!(["cdn.example"]));
    // A host pattern plus to= keeps the host as a urlFilter.
    assert_eq!(one("||x.example^$to=y.example")["condition"]["urlFilter"], "||x.example^");
}

#[test]
fn method_option() {
    assert_eq!(one("||x.example/a$method=post|put")["condition"]["requestMethods"], json!(["post", "put"]));
    assert_eq!(one("||x.example/a$method=~get")["condition"]["excludedRequestMethods"], json!(["get"]));
    assert_eq!(dropped("||x.example/a$method=fetch"), "method-unsupported:fetch");
}

#[test]
fn header_option() {
    assert_eq!(one("||x.example/a$header=via:1.1 google")["condition"]["responseHeaders"], json!([{"header":"via","values":["1.1 google"]}]));
    assert_eq!(one("||x.example/a$header=x-ad")["condition"]["responseHeaders"], json!([{"header":"x-ad"}]));
    assert_eq!(dropped("||x.example/a$header=via:/re/"), "header-value-unsupported");
}

// --- priorities -----------------------------------------------------------------

#[test]
fn important_and_exceptions() {
    assert_eq!(one("||x.example/a$important")["priority"], 30);
    assert_eq!(one("@@||x.example/a"), json!({"priority":20,"action":{"type":"allow"},"condition":{"urlFilter":"||x.example/a"}}));
    assert_eq!(dropped("@@||x.example/a$important"), "important-exception");
}

#[test]
fn document_exception_allows_all_requests() {
    assert_eq!(
        one("@@||x.example^$document"),
        json!({"priority":20,"action":{"type":"allowAllRequests"},"condition":{"requestDomains":["x.example"],"resourceTypes":["main_frame","sub_frame"]}})
    );
}

#[test]
fn user_filters_use_the_user_band() {
    let opts = CompileOptions { priority_offset: 100, merge: false, ..options() };
    let u = compile(&[ListSource { id: "user", text: "||a.example^\n@@||a.example/ok\n||a.example/x$important" }], &opts);
    assert_eq!(u.dnr.iter().map(|r| r.priority).collect::<Vec<_>>(), [110, 120, 130]);
}

#[test]
fn badfilter_cancels_identical_filters() {
    let u = compile_text("||x.example^$script,3p\n||x.example^$3p,script,badfilter\n||y.example^");
    assert_eq!(u.dnr.len(), 1);
    assert_eq!(u.report.dropped[0].reason, "badfiltered");
}

// --- modifiers ---------------------------------------------------------------------

#[test]
fn redirect_blocks_and_redirects_compatible_types() {
    let r = rules("||x.example/ga.js$script,redirect=googletagmanager_gtm.js");
    let v = serde_json::to_value(&r).unwrap();
    assert_eq!(v[0]["priority"], 10);
    assert_eq!(v[0]["action"]["type"], "block");
    assert_eq!(v[1]["priority"], 11);
    assert_eq!(v[1]["action"], json!({"type":"redirect","redirect":{"extensionPath":"/war/google-analytics_analytics.js"}}));
    assert_eq!(v[1]["condition"]["resourceTypes"], json!(["script"]));
    // Without type options, only compatible types are redirected.
    let r = rules("||x.example/p$redirect=1x1.gif");
    assert_eq!(serde_json::to_value(&r[1]).unwrap()["condition"]["resourceTypes"], json!(["image"]));
    assert_eq!(rules("||x.example/p$important,redirect=noopjs")[1].priority, 31);
    assert_eq!(rules("||x.example/p$script,redirect=noopjs:100")[1].action.redirect.as_ref().unwrap().extension_path.as_deref(), Some("/war/noop.js"));
}

#[test]
fn redirect_drops() {
    assert_eq!(dropped("||x.example/p$redirect=nonexistent.js"), "redirect-resource-unknown:nonexistent.js");
    assert_eq!(dropped("||x.example/p$redirect-rule=noopjs"), "redirect-rule");
    assert_eq!(dropped("@@||x.example/p$redirect-rule"), "redirect-rule");
    assert_eq!(dropped("@@||x.example/p$redirect"), "redirect-exception");
}

#[test]
fn removeparam_requires_the_parameter() {
    let r = rules("$removeparam=utm_source");
    let v = serde_json::to_value(&r).unwrap();
    assert_eq!(v.as_array().unwrap().len(), 2);
    assert_eq!(v[0]["priority"], 25);
    let mut filters: Vec<&str> = r.iter().map(|x| x.condition.url_filter.as_deref().unwrap()).collect();
    filters.sort();
    assert_eq!(filters, ["&utm_source=", "?utm_source="]);
    assert_eq!(v[0]["condition"]["isUrlFilterCaseSensitive"], true);
    assert_eq!(v[0]["condition"]["resourceTypes"], json!(["main_frame", "sub_frame", "xmlhttprequest"]));
    assert_eq!(v[0]["action"]["redirect"], json!({"transform":{"queryTransform":{"removeParams":["utm_source"]}}}));
    // A host pattern moves into requestDomains.
    assert_eq!(rules("||x.example^$removeparam=ref")[0].condition.request_domains.as_deref(), Some(&["x.example".to_string()][..]));
    // Bare removeparam clears the query, only when there is one.
    let bare = serde_json::to_value(&rules("||x.example^$removeparam")).unwrap();
    assert_eq!(bare[0]["condition"]["urlFilter"], "?");
    assert_eq!(bare[0]["action"]["redirect"], json!({"transform":{"query":""}}));
}

#[test]
fn removeparam_drops() {
    assert_eq!(dropped("$removeparam=/^utm_/"), "removeparam-regex");
    assert_eq!(dropped("$removeparam=~keep"), "removeparam-negated");
    assert_eq!(dropped("||x.example/path?$removeparam=ref"), "removeparam-with-pattern");
}

#[test]
fn csp_and_permissions_append_headers_on_documents() {
    assert_eq!(
        one("||x.example^$csp=script-src 'self'"),
        json!({"priority":25,"action":{"type":"modifyHeaders","responseHeaders":[{"header":"content-security-policy","operation":"append","value":"script-src 'self'"}]},"condition":{"requestDomains":["x.example"],"resourceTypes":["main_frame","sub_frame"]}})
    );
    assert_eq!(rules("*$permissions=browsing-topics=()|interest-cohort=(),domain=x.example")[0].action.response_headers.as_ref().unwrap()[0].value.as_deref(), Some("browsing-topics=(), interest-cohort=()"));
    assert_eq!(dropped("||x.example^$csp"), "csp-without-value");
}

#[test]
fn untrusted_sources_cannot_modify_headers_or_redirect() {
    let opts = CompileOptions { trusted: false, ..options() };
    for (f, why) in [("||x.example^$csp=script-src 'none'", "untrusted:csp"), ("||x.example/a.js$script,redirect=noopjs", "untrusted:redirect"), ("*$permissions=camera=(),domain=x.example", "untrusted:permissions")] {
        assert_eq!(compile_with(f, &opts).report.dropped[0].reason, why);
    }
}

// --- exceptions to modifiers ---------------------------------------------------------

#[test]
fn modifier_exception_cancels_its_target() {
    let u = compile_text("$removeparam=utm_source\n@@$removeparam=utm_source");
    assert!(u.dnr.is_empty());
    assert_eq!(u.report.dropped[0].reason, "cancelled-by-exception");
}

#[test]
fn modifier_exception_with_domains_adds_exclusions() {
    let u = compile_text("$removeparam=utm_source\n@@$removeparam=utm_source,domain=a.example");
    // ?/& rules, each split into main_frame (by top domain) and the other types.
    assert_eq!(u.dnr.len(), 4);
    let a = Some(&["a.example".to_string()][..]);
    for r in &u.dnr {
        let main = r.condition.resource_types.as_deref() == Some(&[hormuz_dnr::ResourceType::MainFrame][..]);
        if main {
            assert_eq!(r.condition.excluded_top_domains.as_deref(), a);
        } else {
            assert_eq!(r.condition.excluded_initiator_domains.as_deref(), a);
        }
    }
}

#[test]
fn valueless_modifier_exception_becomes_an_allow_above_the_band() {
    let u = compile_text("@@||archive.example/*/http$removeparam");
    assert_eq!(u.report.approximated.get("modifier-exception-as-allow"), Some(&1));
    let v = serde_json::to_value(&u.dnr).unwrap();
    assert_eq!(v[0]["priority"], 26);
    assert_eq!(v[0]["action"]["type"], "allow");
    assert_eq!(v[0]["condition"]["resourceTypes"], json!(["main_frame", "sub_frame", "xmlhttprequest"]));
}

// --- not network filters --------------------------------------------------------------

#[test]
fn cosmetic_and_scriptlet_lines_become_content() {
    let u = compile_text(
        "##.ad\nexample.com##.banner\nexample.com##.banner\nexample.com##+js(set-constant, x, 1)\n@@||x.example^$generichide\n@@||x.example/path$elemhide\nexample.com##^script",
    );
    assert!(u.dnr.is_empty());
    assert_eq!(u.report.cosmetic_out, 2, "duplicates are merged");
    assert_eq!(u.report.scriptlet_out, 1);
    assert_eq!(u.content.hide[1].filter.selector, ".banner");
    assert_eq!(u.content.hide[1].src, "t:2");
    assert_eq!(u.content.scriptlets[0].filter.args, ["set-constant", "x", "1"]);
    assert_eq!(u.content.cosmetic_off.len(), 1);
    assert_eq!((u.content.cosmetic_off[0].kind.as_str(), u.content.cosmetic_off[0].hosts.as_slice()), ("generichide", &["x.example".to_string()][..]));
    let reasons: Vec<&str> = u.report.dropped.iter().map(|d| d.reason.as_str()).collect();
    assert_eq!(reasons, ["cosmetic-off-pattern", "html-filter"]);
    assert!(u.content.trusted);
}

#[test]
fn preprocessor_directives() {
    let u = compile_text("!#if env_firefox\n||ff.example^\n!#else\n||cr.example^\n!#endif\n!#include other.txt");
    assert_eq!(u.dnr[0].condition.request_domains.as_deref(), Some(&["cr.example".to_string()][..]));
    assert_eq!(u.report.dropped[0].reason, "preprocessor-include");
}

#[test]
fn comments_and_blank_lines() {
    let u = compile_text("! Title: x\n[Adblock Plus 2.0]\n# hosts comment\n\n||a.example^");
    assert_eq!(u.dnr.len(), 1);
    assert!(u.report.dropped.is_empty());
}

#[test]
fn rule_budget_cuts_in_list_order() {
    let opts = CompileOptions { max_rules: Some(2), merge: false, ..options() };
    let u = compile_with("||a.example/1\n||a.example/2\n||a.example/3", &opts);
    assert_eq!(u.dnr.len(), 2);
    assert_eq!(u.report.dropped[0].text, "||a.example/3");
    assert_eq!(u.report.dropped[0].reason, "over-budget");
}

#[test]
fn ids_are_sequential_from_id_base() {
    let opts = CompileOptions { id_base: 100_000, merge: false, ..options() };
    let u = compile_with("||a.example/1\n||a.example/2", &opts);
    assert_eq!(u.dnr.iter().map(|r| r.id).collect::<Vec<_>>(), [100_000, 100_001]);
}

#[test]
fn every_drop_is_reported_with_its_line() {
    let u = compile_text("||ok.example^\n||x.example^$popup\n\n@@||y.example^$important");
    assert_eq!(u.report.dropped.len(), 2);
    assert_eq!((u.report.dropped[0].line, u.report.dropped[0].exception), (2, false));
    assert_eq!((u.report.dropped[1].line, u.report.dropped[1].exception), (4, true));
    assert_eq!(u.report.dropped_exceptions, 1);
}
