//! Redirect resources (`redirect=` targets), vendored from uBlock Origin by
//! scripts/vendor-ubo.mjs into extension/src/war/resources.json.

use hormuz_dnr::ResourceType;
use serde::Deserialize;
use std::collections::BTreeMap;

/// One entry of resources.json.
#[derive(Debug, Clone, Deserialize)]
pub struct Resource {
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub file: String,
    pub types: Vec<String>,
}

/// The shape of resources.json.
#[derive(Debug, Clone, Deserialize)]
pub struct ResourceFile {
    pub resources: Vec<Resource>,
}

/// Name or alias -> (extension path, compatible request types).
#[derive(Debug, Clone, Default)]
pub struct Resources {
    by_name: BTreeMap<String, (String, Vec<ResourceType>)>,
}

impl Resources {
    pub fn from_list(list: &[Resource]) -> Self {
        let mut by_name = BTreeMap::new();
        for r in list {
            let types: Vec<ResourceType> = r.types.iter().filter_map(|t| ResourceType::parse(t)).collect();
            let entry = (format!("/war/{}", r.file), types);
            by_name.insert(r.name.clone(), entry.clone());
            for a in &r.aliases {
                by_name.insert(a.clone(), entry.clone());
            }
        }
        Resources { by_name }
    }

    /// Looks up a `redirect=` value; a `:priority` suffix is ignored.
    pub fn get(&self, name: &str) -> Option<&(String, Vec<ResourceType>)> {
        let base = match name.rsplit_once(':') {
            Some((b, p)) if !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()) => b,
            _ => name,
        };
        self.by_name.get(base)
    }
}
