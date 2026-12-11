//! Rule merging for static rulesets (DESIGN.md section 5, rule 4).
//!
//! Every merge is exact: two rules that differ only in one list-valued field
//! (requestDomains, initiatorDomains or resourceTypes) match the union of what
//! each matched, so they become one rule whose field is the union. The source
//! map keeps every filter of a merged rule.

use crate::SourcedDraft;
use crate::convert::Draft;
use std::collections::BTreeMap;

#[derive(Clone, Copy)]
enum Field {
    RequestDomains,
    InitiatorDomains,
    ResourceTypes,
}

/// Identical drafts become one, with the union of their sources.
pub fn dedupe(drafts: Vec<SourcedDraft>) -> Vec<SourcedDraft> {
    let mut map: BTreeMap<Draft, Vec<crate::SourceRef>> = BTreeMap::new();
    for d in drafts {
        map.entry(d.draft).or_default().extend(d.sources);
    }
    map.into_iter().map(|(draft, sources)| SourcedDraft { draft, sources: tidy_sources(sources) }).collect()
}

pub fn merge(drafts: Vec<SourcedDraft>) -> Vec<SourcedDraft> {
    let mut d = dedupe(drafts);
    for _ in 0..4 {
        let n = d.len();
        d = merge_on(d, Field::RequestDomains);
        d = merge_on(d, Field::InitiatorDomains);
        d = merge_on(d, Field::ResourceTypes);
        d = dedupe(d);
        if d.len() == n {
            break;
        }
    }
    d
}

fn tidy_sources(mut s: Vec<crate::SourceRef>) -> Vec<crate::SourceRef> {
    s.sort();
    s.dedup();
    s
}

fn merge_on(drafts: Vec<SourcedDraft>, field: Field) -> Vec<SourcedDraft> {
    let mut out = Vec::new();
    let mut groups: BTreeMap<Draft, Vec<SourcedDraft>> = BTreeMap::new();
    for d in drafts {
        let c = &d.draft.condition;
        let eligible = match field {
            Field::RequestDomains => c.request_domains.is_some() && c.url_filter.is_none() && c.regex_filter.is_none(),
            Field::InitiatorDomains => c.initiator_domains.is_some(),
            Field::ResourceTypes => c.resource_types.is_some() && c.excluded_resource_types.is_none(),
        };
        if !eligible {
            out.push(d);
            continue;
        }
        let mut key = d.draft.clone();
        match field {
            Field::RequestDomains => key.condition.request_domains = None,
            Field::InitiatorDomains => key.condition.initiator_domains = None,
            Field::ResourceTypes => key.condition.resource_types = None,
        }
        groups.entry(key).or_default().push(d);
    }
    for (key, group) in groups {
        if group.len() == 1 {
            out.extend(group);
            continue;
        }
        let mut merged = key;
        let mut sources = Vec::new();
        match field {
            Field::RequestDomains | Field::InitiatorDomains => {
                let mut all: Vec<String> = Vec::new();
                for g in &group {
                    let c = &g.draft.condition;
                    let list = match field {
                        Field::RequestDomains => c.request_domains.as_ref(),
                        _ => c.initiator_domains.as_ref(),
                    };
                    all.extend(list.into_iter().flatten().cloned());
                }
                let all = prune_subdomains(all);
                match field {
                    Field::RequestDomains => merged.condition.request_domains = Some(all),
                    _ => merged.condition.initiator_domains = Some(all),
                }
            }
            Field::ResourceTypes => {
                let mut all = Vec::new();
                for g in &group {
                    all.extend(g.draft.condition.resource_types.iter().flatten().copied());
                }
                all.sort();
                all.dedup();
                merged.condition.resource_types = Some(all);
            }
        }
        for g in group {
            sources.extend(g.sources);
        }
        out.push(SourcedDraft { draft: merged, sources: tidy_sources(sources) });
    }
    out
}

/// Sorted, deduplicated, without entries already covered by a parent domain
/// (declarativeNetRequest domain lists match subdomains).
pub fn prune_subdomains(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v.dedup();
    let set: std::collections::BTreeSet<&str> = v.iter().map(String::as_str).collect();
    let covered = |d: &str| {
        let mut rest = d;
        while let Some((_, parent)) = rest.split_once('.') {
            if set.contains(parent) {
                return true;
            }
            rest = parent;
        }
        false
    };
    v.iter().filter(|d| !covered(d)).cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prune() {
        let v = prune_subdomains(vec!["b.a.com".into(), "a.com".into(), "x.org".into(), "a.com".into()]);
        assert_eq!(v, ["a.com", "x.org"]);
    }
}
