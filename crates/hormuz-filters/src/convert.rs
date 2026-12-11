//! Converts a parsed network filter into declarativeNetRequest rules
//! (DESIGN.md sections 5 and 6).
//!
//! Rules of conversion:
//! 1. Never broaden: what cannot be expressed exactly is dropped with a reason.
//! 6. A transform redirect never matches its own output.
//! 7. Every emitted rule is valid in Chromium.

use crate::network::{DomainList, Modifier, NetworkFilter, Party, Pattern};
use crate::resources::Resources;
use hormuz_dnr::*;

/// Priority steps within a band (DESIGN.md section 6). User filters add 100.
pub mod priority {
    pub const BLOCK: u32 = 10;
    pub const REDIRECT: u32 = 11;
    pub const EXCEPTION: u32 = 20;
    pub const MODIFIER: u32 = 25;
    pub const IMPORTANT_BLOCK: u32 = 30;
    pub const IMPORTANT_REDIRECT: u32 = 31;
}

/// A rule before ids are assigned.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Draft {
    pub priority: u32,
    pub action: Action,
    pub condition: Condition,
}

impl Draft {
    pub fn is_regex(&self) -> bool {
        self.condition.regex_filter.is_some()
    }
}

#[derive(Debug, Clone)]
pub struct ConvertOptions<'a> {
    pub priority_offset: u32,
    pub trusted: bool,
    pub resources: &'a Resources,
}

const FRAMES: [ResourceType; 2] = [ResourceType::MainFrame, ResourceType::SubFrame];
/// Types a removeparam filter without type options applies to.
const REMOVEPARAM_DEFAULT: [ResourceType; 3] = [ResourceType::MainFrame, ResourceType::SubFrame, ResourceType::Xmlhttprequest];

/// The filter's resource types: None means "no type condition" (all but main_frame).
fn resource_types(f: &NetworkFilter) -> Result<Option<Vec<ResourceType>>, String> {
    if f.only_unsupported_types {
        return Err("type-unsupported-only".into());
    }
    if f.types.is_empty() && f.not_types.is_empty() {
        return Ok(None);
    }
    let base: Vec<ResourceType> = if f.types.is_empty() { ResourceType::NETWORK.to_vec() } else { f.types.clone() };
    let set: Vec<ResourceType> = base.into_iter().filter(|t| !f.not_types.contains(t)).collect();
    if set.is_empty() {
        return Err("no-resource-types".into());
    }
    Ok(Some(set))
}

fn domains_condition(list: &DomainList, what: &str) -> Result<(Option<Vec<String>>, Option<Vec<String>>), String> {
    if list.exclude_entities > 0 {
        return Err(format!("{what}-negated-entity"));
    }
    if list.include_entities > 0 && list.include.is_empty() {
        return Err(format!("{what}-entity-only"));
    }
    let inc = (!list.include.is_empty()).then(|| list.include.clone());
    let exc = (!list.exclude.is_empty()).then(|| list.exclude.clone());
    Ok((inc, exc))
}

/// The condition shared by every rule a filter produces (types excluded).
fn base_condition(f: &NetworkFilter) -> Result<Condition, String> {
    let mut c = Condition::default();
    match &f.pattern {
        Pattern::Any => {}
        Pattern::Host(h) => {
            if f.to.include.is_empty() && f.to.include_entities == 0 {
                c.request_domains = Some(vec![h.clone()]);
            } else {
                c.url_filter = Some(format!("||{h}^"));
            }
        }
        Pattern::UrlFilter(u) => c.url_filter = Some(u.clone()),
        Pattern::Regex(r) => {
            if regex::Regex::new(r).is_err() {
                return Err("regex-invalid".into());
            }
            c.regex_filter = Some(r.clone());
        }
    }
    if f.match_case && (c.url_filter.is_some() || c.regex_filter.is_some()) {
        c.is_url_filter_case_sensitive = Some(true);
    }
    let (inc, exc) = domains_condition(&f.domains, "domain")?;
    c.initiator_domains = inc;
    c.excluded_initiator_domains = exc;
    let (to_inc, to_exc) = domains_condition(&f.to, "to")?;
    if let Some(t) = to_inc {
        let mut rd = c.request_domains.take().unwrap_or_default();
        rd.extend(t);
        rd.sort();
        rd.dedup();
        c.request_domains = Some(rd);
    }
    let mut excluded: Vec<String> = to_exc.unwrap_or_default();
    excluded.extend(f.denyallow.iter().cloned());
    excluded.sort();
    excluded.dedup();
    if !excluded.is_empty() {
        c.excluded_request_domains = Some(excluded);
    }
    c.domain_type = f.party.map(|p| match p {
        Party::First => DomainType::FirstParty,
        Party::Third => DomainType::ThirdParty,
    });
    if !f.methods.is_empty() {
        c.request_methods = Some(f.methods.clone());
    }
    if !f.not_methods.is_empty() {
        c.excluded_request_methods = Some(f.not_methods.clone());
    }
    if let Some((h, v)) = &f.header {
        c.response_headers = Some(vec![HeaderInfo { header: h.clone(), values: v.as_ref().map(|x| vec![x.clone()]) }]);
    }
    Ok(c)
}

/// A block with no pattern and no positive domain list applies to the whole
/// web (`$script`, `$third-party`): never what a list means to do.
fn is_unconstrained(c: &Condition, _types: &Option<Vec<ResourceType>>) -> bool {
    c.url_filter.is_none() && c.regex_filter.is_none() && c.request_domains.is_none() && c.initiator_domains.is_none() && c.top_domains.is_none()
}

/// `domain=` names the document a request belongs to. For a main_frame request
/// that is the page being loaded, but declarativeNetRequest's initiatorDomains
/// is the page navigated *from*. So the main_frame part of a rule moves its
/// domain lists to topDomains, which for main_frame is the destination
/// (docs/VERIFIED.md check 1); every other type keeps initiatorDomains.
fn split_document_domains(drafts: Vec<Draft>) -> Vec<Draft> {
    let mut out = Vec::new();
    for d in drafts {
        let c = &d.condition;
        let has_domains = c.initiator_domains.is_some() || c.excluded_initiator_domains.is_some();
        let types = c.resource_types.clone().unwrap_or_default();
        if !has_domains || !types.contains(&ResourceType::MainFrame) {
            out.push(d);
            continue;
        }
        let mut main = d.clone();
        main.condition.resource_types = Some(vec![ResourceType::MainFrame]);
        main.condition.top_domains = main.condition.initiator_domains.take();
        main.condition.excluded_top_domains = main.condition.excluded_initiator_domains.take();
        out.push(main);
        let rest: Vec<ResourceType> = types.into_iter().filter(|t| *t != ResourceType::MainFrame).collect();
        if !rest.is_empty() {
            let mut other = d;
            other.condition.resource_types = Some(rest);
            out.push(other);
        }
    }
    out
}

fn with_types(c: &Condition, types: Option<Vec<ResourceType>>) -> Condition {
    let mut c = c.clone();
    c.resource_types = types;
    c
}

fn draft(priority: u32, action: Action, condition: Condition) -> Draft {
    Draft { priority, action, condition }
}

/// Converts one filter. Cosmetic-exception filters (`$elemhide` etc.) and
/// `$badfilter` are handled by the caller and never reach this function.
pub fn convert(f: &NetworkFilter, o: &ConvertOptions) -> Result<Vec<Draft>, String> {
    convert_inner(f, o).map(split_document_domains)
}

fn convert_inner(f: &NetworkFilter, o: &ConvertOptions) -> Result<Vec<Draft>, String> {
    let p0 = o.priority_offset;
    let types = resource_types(f)?;
    let base = base_condition(f)?;

    if let Some(m) = &f.modifier {
        return convert_modifier(f, m, &base, types, o);
    }

    if f.exception {
        let mut out = Vec::new();
        let frame_types: Vec<ResourceType>;
        let other_types: Option<Vec<ResourceType>>;
        match &types {
            Some(ts) if ts.contains(&ResourceType::MainFrame) => {
                // `@@…$document`: everything on matching pages is allowed.
                frame_types = FRAMES.to_vec();
                let rest: Vec<ResourceType> = ts.iter().copied().filter(|t| *t != ResourceType::MainFrame && *t != ResourceType::SubFrame).collect();
                other_types = (!rest.is_empty()).then_some(rest);
                out.push(draft(p0 + priority::EXCEPTION, Action::of(ActionType::AllowAllRequests), with_types(&base, Some(frame_types))));
                if let Some(rest) = other_types {
                    out.push(draft(p0 + priority::EXCEPTION, Action::of(ActionType::Allow), with_types(&base, Some(rest))));
                }
            }
            _ => out.push(draft(p0 + priority::EXCEPTION, Action::of(ActionType::Allow), with_types(&base, types))),
        }
        return Ok(out);
    }

    if is_unconstrained(&base, &types) {
        return Err(if types.is_none() && base.domain_type.is_none() { "pattern-matches-everything" } else { "pattern-too-broad" }.into());
    }
    let prio = p0 + if f.important { priority::IMPORTANT_BLOCK } else { priority::BLOCK };
    Ok(vec![draft(prio, Action::of(ActionType::Block), with_types(&base, types))])
}

fn convert_modifier(f: &NetworkFilter, m: &Modifier, base: &Condition, types: Option<Vec<ResourceType>>, o: &ConvertOptions) -> Result<Vec<Draft>, String> {
    let p0 = o.priority_offset;
    if f.exception {
        // Exceptions to modifiers are resolved against their targets by the caller.
        return Err("modifier-exception".into());
    }
    match m {
        Modifier::RedirectRule(_) => Err("redirect-rule".into()),
        Modifier::Redirect(name) => {
            if !o.trusted {
                return Err("untrusted:redirect".into());
            }
            let Some((path, compatible)) = o.resources.get(name) else {
                return Err(format!("redirect-resource-unknown:{name}"));
            };
            let wanted: Vec<ResourceType> = types.clone().unwrap_or_else(|| ResourceType::NETWORK.to_vec());
            let redirect_types: Vec<ResourceType> = wanted.iter().copied().filter(|t| compatible.contains(t)).collect();
            if is_unconstrained(base, &types) {
                return Err("pattern-matches-everything".into());
            }
            let (pb, pr) = if f.important {
                (priority::IMPORTANT_BLOCK, priority::IMPORTANT_REDIRECT)
            } else {
                (priority::BLOCK, priority::REDIRECT)
            };
            // redirect= also blocks (uBO semantics); the redirect wins one step higher.
            let mut out = vec![draft(p0 + pb, Action::of(ActionType::Block), with_types(base, types))];
            if !redirect_types.is_empty() {
                let action = Action {
                    kind: ActionType::Redirect,
                    redirect: Some(Redirect { extension_path: Some(path.clone()), transform: None, url: None, regex_substitution: None }),
                    request_headers: None,
                    response_headers: None,
                };
                out.push(draft(p0 + pr, action, with_types(base, Some(redirect_types))));
            }
            Ok(out)
        }
        Modifier::RemoveParam(name) => {
            let rtypes = types.unwrap_or_else(|| REMOVEPARAM_DEFAULT.to_vec());
            // The parameter test needs the urlFilter slot; the pattern must fit elsewhere.
            if base.url_filter.is_some() || base.regex_filter.is_some() {
                return Err("removeparam-with-pattern".into());
            }
            let mk = |url_filter: &str, transform: UrlTransform| {
                let mut c = with_types(base, Some(rtypes.clone()));
                c.url_filter = Some(url_filter.to_string());
                c.is_url_filter_case_sensitive = Some(true);
                let action = Action {
                    kind: ActionType::Redirect,
                    redirect: Some(Redirect { extension_path: None, transform: Some(transform), url: None, regex_substitution: None }),
                    request_headers: None,
                    response_headers: None,
                };
                draft(p0 + priority::MODIFIER, action, c)
            };
            Ok(match name {
                None => vec![mk("?", UrlTransform { query: Some(String::new()), query_transform: None })],
                Some(n) => {
                    let t = UrlTransform { query: None, query_transform: Some(QueryTransform { remove_params: Some(vec![n.clone()]) }) };
                    vec![mk(&format!("?{n}="), t.clone()), mk(&format!("&{n}="), t)]
                }
            })
        }
        Modifier::Csp(value) => {
            if !o.trusted {
                return Err("untrusted:csp".into());
            }
            let v = value.as_ref().ok_or("csp-without-value")?;
            header_rule(base, types, "content-security-policy", v.clone(), p0)
        }
        Modifier::Permissions(value) => {
            if !o.trusted {
                return Err("untrusted:permissions".into());
            }
            let v = value.split('|').map(str::trim).collect::<Vec<_>>().join(", ");
            header_rule(base, types, "permissions-policy", v, p0)
        }
    }
}

/// A value-less modifier exception (`@@…$removeparam`, `@@…$csp`) that matches
/// no single target filter: an allow one step above the modifier band, limited
/// to the modifier's request types. Approximation (DESIGN.md section 5): it
/// also lifts ordinary blocks for those requests. Dropping it would break the
/// site the exception exists for.
pub fn modifier_exception_allow(f: &NetworkFilter, o: &ConvertOptions) -> Result<Vec<Draft>, String> {
    let default: &[ResourceType] = match &f.modifier {
        Some(Modifier::RemoveParam(None)) => &REMOVEPARAM_DEFAULT,
        Some(Modifier::Csp(None)) => &FRAMES,
        _ => return Err("modifier-exception-unresolved".into()),
    };
    let rtypes: Vec<ResourceType> = match resource_types(f)? {
        None => default.to_vec(),
        Some(ts) => ts.into_iter().filter(|t| default.contains(t)).collect(),
    };
    if rtypes.is_empty() {
        return Err("modifier-exception-unresolved".into());
    }
    let base = base_condition(f)?;
    Ok(split_document_domains(vec![draft(o.priority_offset + priority::MODIFIER + 1, Action::of(ActionType::Allow), with_types(&base, Some(rtypes)))]))
}

fn header_rule(base: &Condition, types: Option<Vec<ResourceType>>, header: &str, value: String, p0: u32) -> Result<Vec<Draft>, String> {
    let rtypes: Vec<ResourceType> = match types {
        None => FRAMES.to_vec(),
        Some(ts) => ts.into_iter().filter(|t| FRAMES.contains(t)).collect(),
    };
    if rtypes.is_empty() {
        return Err("header-modifier-no-document-types".into());
    }
    if !value.is_ascii() || value.contains(['\r', '\n']) {
        return Err("header-value-invalid".into());
    }
    let action = Action {
        kind: ActionType::ModifyHeaders,
        redirect: None,
        request_headers: None,
        response_headers: Some(vec![ModifyHeaderInfo { header: header.into(), operation: HeaderOperation::Append, value: Some(value) }]),
    };
    Ok(vec![draft(p0 + priority::MODIFIER, action, with_types(base, Some(rtypes)))])
}
