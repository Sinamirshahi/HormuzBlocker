//! A naive reference implementation of declarativeNetRequest matching.
//!
//! Used by the compiler's tests (differential testing against adblock-rust) and
//! by the URL tester. It follows Chrome's documented semantics plus the
//! behaviour verified in M0 (docs/VERIFIED.md):
//! - redirected requests are matched again;
//! - a transform redirect that changes nothing ends matching: the request
//!   proceeds and lower-priority rules are not consulted;
//! - for main_frame requests the "top domain" is the request's own domain;
//! - an allow rule at a priority >= a modifyHeaders rule disables it.
//!
//! It is linear in the number of rules and compiles a regex per URL filter.
//! That is fine for tests; it is not meant for production matching.

use crate::rule::*;
use regex::{Regex, RegexBuilder};

/// One network request, as the matcher sees it.
#[derive(Debug, Clone)]
pub struct Request<'a> {
    pub url: &'a str,
    /// URL (or origin) of the document that made the request. None for typed navigations.
    pub initiator: Option<&'a str>,
    /// URL of the top-level document, if different from the initiator.
    pub top_url: Option<&'a str>,
    pub resource_type: ResourceType,
    /// Lower-case HTTP method.
    pub method: &'a str,
}

impl<'a> Request<'a> {
    pub fn new(url: &'a str, initiator: Option<&'a str>, resource_type: ResourceType) -> Self {
        Request { url, initiator, top_url: None, resource_type, method: "get" }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// No rule decided, or an allow rule won (its id).
    Allowed(Option<u32>),
    Blocked(u32),
    /// Redirected to an extension resource or URL.
    Redirected { rule_id: u32, target: String },
    /// URL rewritten by transform rules (ids), then the final outcome.
    Rewritten { rule_ids: Vec<u32>, url: String, then: Box<Outcome> },
    Upgraded(u32),
}

impl Outcome {
    /// True if the request does not reach the server as asked: blocked, or
    /// replaced by a resource.
    pub fn is_blocked(&self) -> bool {
        match self {
            Outcome::Blocked(_) | Outcome::Redirected { .. } => true,
            Outcome::Rewritten { then, .. } => then.is_blocked(),
            _ => false,
        }
    }

    /// The rule that decided the final outcome, if any.
    pub fn deciding_rule(&self) -> Option<u32> {
        match self {
            Outcome::Allowed(id) => *id,
            Outcome::Blocked(id) | Outcome::Upgraded(id) => Some(*id),
            Outcome::Redirected { rule_id, .. } => Some(*rule_id),
            Outcome::Rewritten { then, .. } => then.deciding_rule(),
        }
    }
}

pub struct Matcher {
    rules: Vec<Rule>,
    url_res: Vec<Option<Regex>>,
    /// Longest literal run of each urlFilter (lower-case unless case-sensitive):
    /// a cheap test before the regex.
    literals: Vec<Option<(String, bool)>>,
}

impl Matcher {
    pub fn new(rules: Vec<Rule>) -> Self {
        let url_res = rules
            .iter()
            .map(|r| {
                let cs = r.condition.is_url_filter_case_sensitive.unwrap_or(false);
                if let Some(f) = &r.condition.url_filter {
                    url_filter_regex(f, cs)
                } else if let Some(re) = &r.condition.regex_filter {
                    RegexBuilder::new(re).case_insensitive(!cs).build().ok()
                } else {
                    None
                }
            })
            .collect();
        let literals = rules
            .iter()
            .map(|r| {
                let f = r.condition.url_filter.as_ref()?;
                let cs = r.condition.is_url_filter_case_sensitive.unwrap_or(false);
                let lit = f.split(['*', '^', '|']).max_by_key(|s| s.len())?;
                (!lit.is_empty()).then(|| (if cs { lit.to_string() } else { lit.to_ascii_lowercase() }, cs))
            })
            .collect();
        Matcher { rules, url_res, literals }
    }

    pub fn rules(&self) -> &[Rule] {
        &self.rules
    }

    pub fn rule(&self, id: u32) -> Option<&Rule> {
        self.rules.iter().find(|r| r.id == id)
    }

    /// All rules whose condition matches the request.
    pub fn matching(&self, req: &Request) -> Vec<&Rule> {
        self.rules.iter().enumerate().filter(|(i, r)| self.matches(*i, r, req)).map(|(_, r)| r).collect()
    }

    /// The final outcome for a request, following transform redirects.
    pub fn evaluate(&self, req: &Request) -> Outcome {
        let mut url = req.url.to_string();
        let mut rewrites = Vec::new();
        for _ in 0..8 {
            let r = Request { url: &url, ..req.clone() };
            let outcome = match self.decide(&r) {
                None => Outcome::Allowed(None),
                Some(rule) => match rule.action.kind {
                    ActionType::Allow | ActionType::AllowAllRequests => Outcome::Allowed(Some(rule.id)),
                    ActionType::Block => Outcome::Blocked(rule.id),
                    ActionType::UpgradeScheme => Outcome::Upgraded(rule.id),
                    ActionType::Redirect => {
                        let red = rule.action.redirect.as_ref();
                        if let Some(p) = red.and_then(|r| r.extension_path.clone()) {
                            Outcome::Redirected { rule_id: rule.id, target: p }
                        } else if let Some(u) = red.and_then(|r| r.url.clone()) {
                            Outcome::Redirected { rule_id: rule.id, target: u }
                        } else if let Some(t) = red.and_then(|r| r.transform.as_ref()) {
                            let next = apply_transform(&url, t);
                            if next == url {
                                // No-op: the request proceeds; lower rules are not consulted.
                                Outcome::Allowed(Some(rule.id))
                            } else {
                                rewrites.push(rule.id);
                                url = next;
                                continue;
                            }
                        } else {
                            Outcome::Allowed(Some(rule.id))
                        }
                    }
                    ActionType::ModifyHeaders => unreachable!("modifyHeaders is not a deciding action"),
                },
            };
            return if rewrites.is_empty() {
                outcome
            } else {
                Outcome::Rewritten { rule_ids: rewrites, url, then: Box::new(outcome) }
            };
        }
        Outcome::Allowed(None)
    }

    /// modifyHeaders rules that apply: matching, and above every matching allow rule.
    pub fn header_rules(&self, req: &Request) -> Vec<&Rule> {
        let matching = self.matching(req);
        let allow_floor = matching
            .iter()
            .filter(|r| matches!(r.action.kind, ActionType::Allow | ActionType::AllowAllRequests))
            .map(|r| r.priority)
            .chain(self.inherited_allow_all(req).map(|r| r.priority))
            .max();
        matching
            .into_iter()
            .filter(|r| r.action.kind == ActionType::ModifyHeaders)
            .filter(|r| allow_floor.is_none_or(|f| r.priority > f))
            .collect()
    }

    fn decide(&self, req: &Request) -> Option<&Rule> {
        let is_frame = matches!(req.resource_type, ResourceType::MainFrame | ResourceType::SubFrame);
        self.matching(req)
            .into_iter()
            .filter(|r| match r.action.kind {
                ActionType::ModifyHeaders => false,
                ActionType::AllowAllRequests => is_frame,
                _ => true,
            })
            .chain(self.inherited_allow_all(req))
            .max_by_key(|r| (r.priority, rank(r.action.kind)))
    }

    /// allowAllRequests rules matched by the document that made the request.
    fn inherited_allow_all(&self, req: &Request) -> Option<&Rule> {
        let doc = req.top_url.or(req.initiator)?;
        if req.resource_type == ResourceType::MainFrame {
            return None;
        }
        let doc_req = Request { url: doc, initiator: None, top_url: None, resource_type: ResourceType::MainFrame, method: "get" };
        self.rules
            .iter()
            .enumerate()
            .filter(|(_, r)| r.action.kind == ActionType::AllowAllRequests)
            .filter(|(i, r)| self.matches(*i, r, &doc_req))
            .map(|(_, r)| r)
            .max_by_key(|r| r.priority)
    }

    fn matches(&self, idx: usize, rule: &Rule, req: &Request) -> bool {
        let c = &rule.condition;
        let t = req.resource_type;
        match (&c.resource_types, &c.excluded_resource_types) {
            (Some(ts), ex) => {
                if !ts.contains(&t) || ex.as_ref().is_some_and(|e| e.contains(&t)) {
                    return false;
                }
            }
            (None, Some(ex)) => {
                if ex.contains(&t) || t == ResourceType::MainFrame {
                    return false;
                }
            }
            (None, None) => {
                if t == ResourceType::MainFrame {
                    return false;
                }
            }
        }
        if let Some(m) = &c.request_methods {
            if !m.iter().any(|x| x == req.method) {
                return false;
            }
        }
        if let Some(m) = &c.excluded_request_methods {
            if m.iter().any(|x| x == req.method) {
                return false;
            }
        }
        if c.response_headers.is_some() {
            return false; // not knowable before the response
        }
        let host = host_of(req.url);
        if let Some(d) = &c.request_domains {
            if !domain_in(&host, d) {
                return false;
            }
        }
        if let Some(d) = &c.excluded_request_domains {
            if domain_in(&host, d) {
                return false;
            }
        }
        let initiator_host = req.initiator.map(host_of);
        if let Some(d) = &c.initiator_domains {
            match &initiator_host {
                Some(h) if domain_in(h, d) => {}
                _ => return false,
            }
        }
        if let (Some(d), Some(h)) = (&c.excluded_initiator_domains, &initiator_host) {
            if domain_in(h, d) {
                return false;
            }
        }
        if c.top_domains.is_some() || c.excluded_top_domains.is_some() {
            let top = if t == ResourceType::MainFrame {
                Some(host.clone())
            } else {
                req.top_url.map(host_of).or_else(|| initiator_host.clone())
            };
            if let Some(d) = &c.top_domains {
                match &top {
                    Some(h) if domain_in(h, d) => {}
                    _ => return false,
                }
            }
            if let (Some(d), Some(h)) = (&c.excluded_top_domains, &top) {
                if domain_in(h, d) {
                    return false;
                }
            }
        }
        if let Some(dt) = c.domain_type {
            let third = match &initiator_host {
                Some(ih) => site(ih) != site(&host),
                None => false,
            };
            if (dt == DomainType::ThirdParty) != third {
                return false;
            }
        }
        if let Some((lit, cs)) = &self.literals[idx] {
            let found = if *cs { req.url.contains(lit.as_str()) } else { req.url.to_ascii_lowercase().contains(lit.as_str()) };
            if !found {
                return false;
            }
        }
        if c.url_filter.is_some() || c.regex_filter.is_some() {
            match &self.url_res[idx] {
                Some(re) => {
                    if !re.is_match(req.url) {
                        return false;
                    }
                }
                None => return false,
            }
        }
        true
    }
}

fn rank(kind: ActionType) -> u8 {
    match kind {
        ActionType::Allow | ActionType::AllowAllRequests => 4,
        ActionType::Block => 3,
        ActionType::UpgradeScheme => 2,
        ActionType::Redirect => 1,
        ActionType::ModifyHeaders => 0,
    }
}

/// Translates a urlFilter into an equivalent regex.
pub fn url_filter_regex(filter: &str, case_sensitive: bool) -> Option<Regex> {
    let mut s = String::new();
    let mut rest = filter;
    if let Some(r) = rest.strip_prefix("||") {
        s.push_str(r"^[a-zA-Z][a-zA-Z0-9+.\-]*://(?:[^/?#@]*@)?(?:[^/?#:@]*\.)?");
        rest = r;
    } else if let Some(r) = rest.strip_prefix('|') {
        s.push('^');
        rest = r;
    }
    let (body, end_anchor) = match rest.strip_suffix('|') {
        Some(b) => (b, true),
        None => (rest, false),
    };
    for ch in body.chars() {
        match ch {
            '*' => s.push_str(".*"),
            '^' => s.push_str(r"(?:[^a-zA-Z0-9_.%\-]|$)"),
            c => s.push_str(&regex::escape(c.encode_utf8(&mut [0; 4]))),
        }
    }
    if end_anchor {
        s.push('$');
    }
    RegexBuilder::new(&s).case_insensitive(!case_sensitive).build().ok()
}

/// Lower-case host of a URL or origin, without port or user info.
pub fn host_of(url: &str) -> String {
    let after = url.split_once("://").map_or(url, |(_, r)| r);
    let authority = after.split(['/', '?', '#']).next().unwrap_or("");
    let hostport = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = if let Some(stripped) = hostport.strip_prefix('[') {
        stripped.split(']').next().unwrap_or("")
    } else {
        hostport.split(':').next().unwrap_or("")
    };
    host.trim_end_matches('.').to_ascii_lowercase()
}

/// True if `host` is one of `domains` or a subdomain of one.
pub fn domain_in(host: &str, domains: &[String]) -> bool {
    domains.iter().any(|d| host == d || (host.len() > d.len() && host.ends_with(d.as_str()) && host.as_bytes()[host.len() - d.len() - 1] == b'.'))
}

/// Registrable domain (eTLD+1), or the host itself.
pub fn site(host: &str) -> String {
    psl::domain_str(host).unwrap_or(host).to_string()
}

/// Applies a URL transform (only the query parts are supported).
pub fn apply_transform(url: &str, t: &UrlTransform) -> String {
    let (before_frag, frag) = match url.split_once('#') {
        Some((a, b)) => (a, Some(b)),
        None => (url, None),
    };
    let (base, query) = match before_frag.split_once('?') {
        Some((a, q)) => (a, Some(q)),
        None => (before_frag, None),
    };
    let new_query: Option<String> = if let Some(q) = &t.query {
        if q.is_empty() { None } else { Some(q.trim_start_matches('?').to_string()) }
    } else if let Some(qt) = &t.query_transform {
        query.map(|q| {
            let remove = qt.remove_params.clone().unwrap_or_default();
            q.split('&')
                .filter(|kv| {
                    let key = kv.split('=').next().unwrap_or("");
                    !remove.iter().any(|r| r == key)
                })
                .collect::<Vec<_>>()
                .join("&")
        })
    } else {
        query.map(str::to_string)
    };
    let mut out = base.to_string();
    if let Some(q) = new_query.filter(|q| !q.is_empty()) {
        out.push('?');
        out.push_str(&q);
    }
    if let Some(f) = frag {
        out.push('#');
        out.push_str(f);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: u32, priority: u32, kind: ActionType, condition: Condition) -> Rule {
        Rule { id, priority, action: Action::of(kind), condition }
    }

    fn uf(f: &str) -> Condition {
        Condition { url_filter: Some(f.into()), ..Default::default() }
    }

    fn img<'a>(url: &'a str, from: &'a str) -> Request<'a> {
        Request::new(url, Some(from), ResourceType::Image)
    }

    #[test]
    fn url_filter_anchors_and_separator() {
        let re = |f| url_filter_regex(f, false).unwrap();
        assert!(re("||ads.example^").is_match("https://ads.example/x"));
        assert!(re("||ads.example^").is_match("https://sub.ads.example/x"));
        assert!(re("||ads.example^").is_match("https://ads.example"));
        assert!(!re("||ads.example^").is_match("https://badads.example/x"));
        assert!(!re("||ads.example^").is_match("https://ads.example.org/x"));
        assert!(!re("||ads.example^").is_match("https://site.example/?u=ads.example"));
        assert!(re("|https://a.").is_match("https://a.example/"));
        assert!(!re("|https://a.").is_match("http://x/https://a."));
        assert!(re("/banner.gif|").is_match("https://x/banner.gif"));
        assert!(!re("/banner.gif|").is_match("https://x/banner.gif?x"));
        assert!(re("/ad*.js").is_match("https://x/ads/foo.js"));
        assert!(re("AD.JS").is_match("https://x/ad.js"));
        assert!(!url_filter_regex("AD.JS", true).unwrap().is_match("https://x/ad.js"));
    }

    #[test]
    fn domains_types_and_party() {
        let m = Matcher::new(vec![rule(
            1,
            1,
            ActionType::Block,
            Condition { request_domains: Some(vec!["ads.example".into()]), domain_type: Some(DomainType::ThirdParty), ..Default::default() },
        )]);
        assert!(m.evaluate(&img("https://x.ads.example/a", "https://site.example/")).is_blocked());
        assert!(!m.evaluate(&img("https://ads.example/a", "https://www.ads.example/")).is_blocked());
        assert!(!m.evaluate(&Request::new("https://ads.example/", None, ResourceType::MainFrame)).is_blocked());
    }

    #[test]
    fn priority_and_action_order() {
        let m = Matcher::new(vec![
            rule(1, 10, ActionType::Block, uf("||ads.example^")),
            rule(2, 20, ActionType::Allow, uf("||ads.example/ok/")),
            rule(3, 30, ActionType::Block, uf("||ads.example/ok/important")),
            rule(4, 20, ActionType::Block, uf("||ads.example/ok/tie")),
        ]);
        let from = "https://site.example/";
        assert_eq!(m.evaluate(&img("https://ads.example/x", from)), Outcome::Blocked(1));
        assert_eq!(m.evaluate(&img("https://ads.example/ok/x", from)), Outcome::Allowed(Some(2)));
        assert_eq!(m.evaluate(&img("https://ads.example/ok/important", from)), Outcome::Blocked(3));
        // Equal priority: allow beats block.
        assert_eq!(m.evaluate(&img("https://ads.example/ok/tie", from)), Outcome::Allowed(Some(2)));
    }

    #[test]
    fn allow_all_requests_covers_the_documents_subresources() {
        let m = Matcher::new(vec![
            rule(1, 10, ActionType::Block, uf("||ads.example^")),
            rule(
                2,
                20,
                ActionType::AllowAllRequests,
                Condition { request_domains: Some(vec!["trusted.example".into()]), resource_types: Some(vec![ResourceType::MainFrame]), ..Default::default() },
            ),
        ]);
        assert!(!m.evaluate(&img("https://ads.example/x", "https://trusted.example/page")).is_blocked());
        assert!(m.evaluate(&img("https://ads.example/x", "https://other.example/page")).is_blocked());
    }

    fn strip(id: u32, filter: Option<&str>) -> Rule {
        Rule {
            id,
            priority: 25,
            action: Action {
                kind: ActionType::Redirect,
                redirect: Some(Redirect {
                    extension_path: None,
                    transform: Some(UrlTransform { query: None, query_transform: Some(QueryTransform { remove_params: Some(vec!["utm".into()]) }) }),
                    url: None,
                    regex_substitution: None,
                }),
                request_headers: None,
                response_headers: None,
            },
            condition: Condition {
                url_filter: filter.map(Into::into),
                is_url_filter_case_sensitive: filter.map(|_| true),
                request_domains: Some(vec!["cdn.example".into()]),
                ..Default::default()
            },
        }
    }

    /// Mirrors VERIFIED.md check 3.
    #[test]
    fn transform_redirects_rematch_and_noops_shadow() {
        let block = rule(9, 10, ActionType::Block, uf("/p.gif|"));
        let from = "https://site.example/";
        let precise = Matcher::new(vec![strip(1, Some("?utm=")), block.clone()]);
        assert_eq!(
            precise.evaluate(&img("https://cdn.example/p.gif?utm=1", from)),
            Outcome::Rewritten { rule_ids: vec![1], url: "https://cdn.example/p.gif".into(), then: Box::new(Outcome::Blocked(9)) }
        );
        let broad = Matcher::new(vec![strip(1, None), block]);
        assert!(!broad.evaluate(&img("https://cdn.example/p.gif?utm=1", from)).is_blocked());
        assert!(!broad.evaluate(&img("https://cdn.example/p.gif", from)).is_blocked());
    }

    #[test]
    fn allow_at_equal_priority_disables_modify_headers() {
        let mh = Rule {
            id: 1,
            priority: 25,
            action: Action {
                kind: ActionType::ModifyHeaders,
                redirect: None,
                request_headers: None,
                response_headers: Some(vec![ModifyHeaderInfo { header: "content-security-policy".into(), operation: HeaderOperation::Append, value: Some("x".into()) }]),
            },
            condition: uf("||cdn.example^"),
        };
        let r = img("https://cdn.example/a", "https://site.example/");
        assert_eq!(Matcher::new(vec![mh.clone(), rule(2, 20, ActionType::Allow, uf("||cdn.example^"))]).header_rules(&r).len(), 1);
        assert_eq!(Matcher::new(vec![mh, rule(2, 25, ActionType::Allow, uf("||cdn.example^"))]).header_rules(&r).len(), 0);
    }

    #[test]
    fn transform_query() {
        let t = UrlTransform { query: None, query_transform: Some(QueryTransform { remove_params: Some(vec!["a".into()]) }) };
        assert_eq!(apply_transform("https://x/p?a=1&b=2#f", &t), "https://x/p?b=2#f");
        assert_eq!(apply_transform("https://x/p?a=1", &t), "https://x/p");
        let clear = UrlTransform { query: Some(String::new()), query_transform: None };
        assert_eq!(apply_transform("https://x/p?a=1&b=2", &clear), "https://x/p");
    }

    #[test]
    fn hosts() {
        assert_eq!(host_of("https://User@Sub.Example.COM:8080/x?y"), "sub.example.com");
        assert_eq!(host_of("http://[::1]:80/"), "::1");
        assert!(domain_in("a.b.example", &["b.example".into()]));
        assert!(!domain_in("ab.example", &["b.example".into()]));
        assert_eq!(site("a.b.example.co.uk"), "example.co.uk");
    }
}
