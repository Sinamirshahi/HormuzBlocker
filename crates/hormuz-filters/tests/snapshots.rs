//! Snapshot of filter -> declarativeNetRequest output for hand-picked filters,
//! many taken verbatim from EasyList, EasyPrivacy, uBlock filters and AdGuard.
//! Review the snapshot file when it changes: it is the compiler's behaviour.

mod common;
use common::*;

const FILTERS: &[&str] = &[
    // Hostname filters
    "||doubleclick.net^",
    "||googlesyndication.com^",
    "||ads.example.com^$third-party",
    "||tracker.example^$3p,~script",
    "||adserver.example^$important",
    "||sub.ads.example^$1p",
    "0.0.0.0 hosts-entry.example",
    "127.0.0.1 another-hosts.example # comment",
    "plain-hostname.example",
    "||1.2.3.4^",
    "||bücher.example^",
    "||xn--80ak6aa92e.com^",
    "||cdn.example^$script,font",
    "||example.org^$document",
    "||example.org^$all",
    // URL patterns
    "/adbanner.",
    "-ad-300x250.",
    "/ads/*$image",
    "||example.com/ads/",
    "||example.com/ads/*.js|",
    "|https://ads.example/",
    "|http://*/ad.php?",
    "&ad_type=",
    "?adzone=",
    "/pagead/js/adsbygoogle.js",
    "_advertisement.",
    ".com/ads/$image,script",
    "/banner/*/img^",
    "*/ads/*",
    "||ads.example/*/banner",
    "/AdServer/$match-case",
    "|data:text/html;base64,",
    "^ad.example^",
    "||example.com^*/ads/",
    "/tracker.js$script,third-party",
    "||cdn.example/lib.js$script,domain=site.example",
    // Regex
    "/^https?:\\/\\/[a-z]{8,15}\\.com\\/[a-z]{4}\\.js$/$script,3p",
    "/\\/ad[0-9]{3}\\.gif$/",
    "/^https:\\/\\/(?:www\\.)?example\\.com\\/[0-9a-f]{32}\\.js/$script,1p",
    "/(?<=x)ads/",
    "/ads$/$xhr",
    "/[/",
    // Types
    "||example.com/a$css",
    "||example.com/a$xhr",
    "||example.com/a$frame",
    "||example.com/a$subdocument,~third-party",
    "||example.com/a$object",
    "||example.com/a$object-subrequest",
    "||example.com/a$ping",
    "||example.com/a$beacon",
    "||example.com/a$media",
    "||example.com/a$websocket",
    "||example.com/a$other",
    "||example.com/a$font,image",
    "||example.com/a$~image",
    "||example.com/a$~script,~stylesheet,~image",
    "||example.com/a$script,~script",
    "||example.com/a$doc",
    "||example.com/a$popup",
    "||example.com/a$popup,third-party",
    "||example.com/a$script,popup",
    "||example.com/a$inline-script",
    "||example.com/a$webrtc",
    // Domains
    "||example.com/a$domain=site.example",
    "||example.com/a$domain=site.example|other.example",
    "||example.com/a$domain=~site.example",
    "||example.com/a$domain=site.example|~www.site.example",
    "||example.com/a$domain=site.*",
    "||example.com/a$domain=site.example|site2.*",
    "||example.com/a$domain=~site.*",
    "||example.com/a$domain=/site\\.example/",
    "||example.com/a$from=site.example",
    "||example.com/a$domain=Site.Example",
    "||example.com/a$domain=bücher.example",
    "*$script,domain=site.example",
    "*$third-party,domain=site.example",
    "*$script,3p,denyallow=cdn.example|gstatic.com,domain=site.example",
    "*$image,to=img.example|~safe.img.example,domain=site.example",
    "||example.com^$to=other.example",
    "*$permissions=compute-pressure=(),from=~localhost|~127.0.0.1|~[::1]",
    // Methods, headers
    "||example.com/api$method=post",
    "||example.com/api$method=post|put,xhr",
    "||example.com/api$method=~get",
    "||example.com/api$method=bogus",
    "||example.com/a$header=x-ad-server",
    "||example.com/a$header=via:1.1 google",
    "||example.com/a$header=via:/regex/",
    // Exceptions
    "@@||example.com/ads.js",
    "@@||example.com^$script",
    "@@||example.com^$document",
    "@@||example.com^$document,script",
    "@@||example.com^$doc,domain=site.example",
    "@@/adbanner.$domain=site.example",
    "@@||example.com/a$third-party",
    "@@||example.com^$important",
    "@@||example.com^$elemhide",
    "@@||example.com^$generichide",
    "@@||example.com^$ghide",
    "@@||example.com^$specifichide",
    "@@||example.com^$genericblock",
    "@@*$image,domain=site.example",
    // Important
    "||example.com/a$important,script",
    "||example.com^$important,third-party",
    // Redirects
    "||example.com/gtm.js$script,redirect=googletagmanager_gtm.js",
    "||example.com/ga.js$script,redirect=google-analytics_analytics.js,domain=site.example",
    "||example.com/pixel$image,redirect=1x1.gif",
    "||example.com/pixel$redirect=1x1.gif",
    "||example.com/x$xhr,redirect=nooptext",
    "||example.com/x$script,redirect=noopjs:10",
    "||example.com/x$script,important,redirect=noopjs",
    "||example.com/x$image,redirect=noopjs",
    "||example.com/x$redirect=unknown-resource.js",
    "||example.com/x$script,redirect-rule=noopjs",
    "@@||example.com/x$redirect-rule",
    "@@||example.com/x$redirect",
    "||example.com/x$empty",
    "||example.com/x$redirect=none:5",
    // removeparam
    "$removeparam=utm_source",
    "$removeparam=fbclid",
    "$removeparam=gclid,domain=site.example",
    "||example.com^$removeparam=ref",
    "||example.com^$removeparam",
    "$removeparam=/^utm_/",
    "$removeparam=~keep",
    "||example.com/path?$removeparam=ref",
    "$queryprune=utm_campaign",
    "$removeparam=cid,xhr",
    "$removeparam=x*y",
    // csp / permissions
    "||example.com^$csp=script-src 'self' * 'unsafe-inline'",
    "||example.com^$csp=worker-src 'none',subdocument",
    "||example.com^$csp=default-src 'self'\\, img-src *",
    "*$csp=script-src 'none',domain=site.example",
    "||example.com^$csp",
    "*$permissions=browsing-topics=()|interest-cohort=(),domain=site.example",
    "||example.com^$csp=x,image",
    // Unsupported options
    "||example.com^$strict1p",
    "||example.com^$strict3p",
    "||example.com^$replace=/ads/xx/",
    "||example.com^$urltransform=/a/b/",
    "||example.com^$urlskip=?url",
    "||example.com^$ipaddress=10.0.0.1",
    "||example.com^$cname",
    "||example.com^$genericblock",
    "||example.com^$sitekey=abc",
    "||example.com^$unknownoption",
    "||example.com^$_,script",
    "||example.com^$script,reason=Tracking",
    "||example.com^$redirect=noopjs,removeparam=x",
    // Cosmetic filters
    "##.ad-banner",
    "##div[id^=\"google_ads_\"]",
    "example.com##.sponsored",
    "example.com,~sub.example.com##.ad",
    "example.com,google.*##.ad",
    "example.com#@#.ad-banner",
    "#@#.ad-banner",
    "youtube.com###contents > ytd-rich-item-renderer:has(> ytd-ad-slot-renderer)",
    "youtube.com##.ytd-section-list-renderer > ytd-search-pyv-renderer",
    "example.com##div:has-text(Sponsored)",
    "example.com#?#.post:has(> .label:has-text(/^Ad$/))",
    "example.com##.box:upward(2)",
    "example.com##.modal:remove()",
    "example.com##body:style(overflow: auto !important)",
    "example.com##a.out:remove-attr(onclick)",
    "example.com##.x:style(background: url(evil))",
    "##div:has-text(ad)",
    "example.com##a{} body",
    "/regex/##.ad",
    "example.com#$#body { overflow: auto }",
    "example.com#%#window.x = 1",
    "example.com##^script:has-text(ad)",
    // Scriptlets
    "youtube.com##+js(set, ytInitialPlayerResponse.adPlacements, undefined)",
    "youtube.com##+js(json-prune, playerResponse.adPlacements playerResponse.playerAds adPlacements playerAds)",
    "www.youtube.com##+js(trusted-rpfr, '\"adPlacements\"', '\"no_ads\"', player?)",
    "www.youtube.com##+js(trusted-replace-xhr-response, /\"adPlacements.*?([A-Z]\"\\}|\"\\}{2\\,4})\\}\\]\\,/, , /\\/player(?:\\?.+)?$/)",
    "www.youtube.com##+js(json-prune-fetch-response, adPlacements adSlots, , propsToMatch, /\\/player(\\?|$)/)",
    "example.com##+js(set-constant.js, canRunAds, true)",
    "example.com,~www.example.com##+js(nano-stb)",
    "example.com#@#+js(set, canRunAds, true)",
    "example.com#@#+js()",
    "example.com##+js()",
    // Cosmetic switches
    "@@||example.com^$generichide",
    "@@*$elemhide,domain=a.example|b.example",
    "@@||example.com/path$specifichide",
    // Odd patterns
    "*",
    "",
    "||*.example.com^",
    "||example.com^|",
    "||example.com",
    "|",
    "/wérbung/",
    "$script",
    "$third-party",
    "*$websocket,3p",
];

#[test]
fn filter_snapshots() {
    assert!(FILTERS.len() >= 150, "the snapshot must cover at least 150 filters (has {})", FILTERS.len());
    let mut out = String::new();
    for f in FILTERS {
        let u = compile_text(f);
        out.push_str(f);
        out.push('\n');
        for r in &u.dnr {
            let mut v = serde_json::to_value(r).unwrap();
            v.as_object_mut().unwrap().remove("id");
            out.push_str(&format!("  -> {}\n", serde_json::to_string(&v).unwrap()));
        }
        let strip_src = |mut v: serde_json::Value| {
            v.as_object_mut().unwrap().remove("src");
            serde_json::to_string(&v).unwrap()
        };
        for h in &u.content.hide {
            out.push_str(&format!("  -> HIDE {}\n", strip_src(serde_json::to_value(h).unwrap())));
        }
        for s in &u.content.scriptlets {
            out.push_str(&format!("  -> SCRIPTLET {}\n", strip_src(serde_json::to_value(s).unwrap())));
        }
        for c in &u.content.cosmetic_off {
            out.push_str(&format!("  -> COSMETIC-OFF {}\n", strip_src(serde_json::to_value(c).unwrap())));
        }
        for d in &u.report.dropped {
            out.push_str(&format!("  -> DROP {}\n", d.reason));
        }
        for (k, n) in &u.report.pending {
            out.push_str(&format!("  -> PENDING {k} ({n})\n"));
        }
        for (k, n) in &u.report.approximated {
            out.push_str(&format!("  -> APPROXIMATED {k} ({n})\n"));
        }
        let has_content = !u.content.hide.is_empty() || !u.content.scriptlets.is_empty() || !u.content.cosmetic_off.is_empty();
        if u.dnr.is_empty() && u.report.dropped.is_empty() && u.report.pending.is_empty() && !has_content {
            out.push_str("  -> (nothing)\n");
        }
    }
    insta::assert_snapshot!(out);
}
