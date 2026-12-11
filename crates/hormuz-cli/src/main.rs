//! Build-time compiler: filter list files in, ruleset artifacts out
//! (DESIGN.md section 4). Driven by scripts/build-rulesets.mjs.
//!
//!   hormuz-cli build <spec.json>
//!   hormuz-cli compile <list.txt>...      (debugging: compile unit as JSON on stdout)
//!   hormuz-cli --version
//!
//! For each ruleset in the spec it writes, under `outDir`:
//!   dnr/<id>.json      declarativeNetRequest rules
//!   map/<id>.txt       line N = source filters of rule N
//!   content/<id>.json  cosmetic and scriptlet filters, packaged by extension/build.mjs
//!   report/<id>.json   conversion report
//! and a summary to `outDir/summary.json`.

use hormuz_filters::resources::{ResourceFile, Resources};
use hormuz_filters::{CompileOptions, ListSource, compile};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Spec {
    out_dir: PathBuf,
    resources: Option<PathBuf>,
    rejected_regex: Option<PathBuf>,
    rulesets: Vec<RulesetSpec>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RulesetSpec {
    id: String,
    lists: Vec<ListSpec>,
    max_rules: Option<usize>,
    max_regex: Option<usize>,
    #[serde(default = "yes")]
    trusted: bool,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
struct ListSpec {
    id: String,
    path: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: String,
    rules: usize,
    regex_rules: usize,
    unsafe_rules: usize,
    network_filters: usize,
    cosmetic_filters: usize,
    scriptlet_filters: usize,
    dropped: usize,
    dropped_exceptions: usize,
    over_budget: usize,
    pending: usize,
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("--version") | Some("-V") => {
            println!("hormuz-cli {}", hormuz_filters::VERSION);
            Ok(())
        }
        Some("build") if args.len() == 2 => build(Path::new(&args[1])),
        Some("compile") if args.len() >= 2 => compile_debug(&args[1..]),
        _ => Err("usage: hormuz-cli build <spec.json> | compile <list.txt>... | --version".to_string()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("hormuz-cli: {e}");
            ExitCode::FAILURE
        }
    }
}

fn read(path: &Path) -> Result<String, String> {
    fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))
}

fn load_resources(path: Option<&Path>) -> Result<Resources, String> {
    let Some(p) = path else { return Ok(Resources::default()) };
    let file: ResourceFile = serde_json::from_str(&read(p)?).map_err(|e| format!("{}: {e}", p.display()))?;
    Ok(Resources::from_list(&file.resources))
}

fn build(spec_path: &Path) -> Result<(), String> {
    let spec: Spec = serde_json::from_str(&read(spec_path)?).map_err(|e| format!("{}: {e}", spec_path.display()))?;
    let resources = load_resources(spec.resources.as_deref())?;
    let rejected_regex: HashMap<String, String> = match &spec.rejected_regex {
        Some(p) if p.exists() => serde_json::from_str(&read(p)?).map_err(|e| format!("{}: {e}", p.display()))?,
        _ => HashMap::new(),
    };
    for dir in ["dnr", "map", "report", "content"] {
        fs::create_dir_all(spec.out_dir.join(dir)).map_err(|e| e.to_string())?;
    }

    let mut summaries = Vec::new();
    for rs in &spec.rulesets {
        let texts: Vec<(String, String)> = rs.lists.iter().map(|l| Ok((l.id.clone(), read(&l.path)?))).collect::<Result<_, String>>()?;
        let sources: Vec<ListSource> = texts.iter().map(|(id, text)| ListSource { id, text }).collect();
        let opts = CompileOptions {
            max_rules: rs.max_rules,
            max_regex: rs.max_regex,
            trusted: rs.trusted,
            resources: resources.clone(),
            rejected_regex: rejected_regex.clone(),
            ..CompileOptions::default()
        };
        let unit = compile(&sources, &opts);
        let write = |dir: &str, ext: &str, data: String| fs::write(spec.out_dir.join(dir).join(format!("{}.{ext}", rs.id)), data).map_err(|e| e.to_string());
        write("dnr", "json", serde_json::to_string(&unit.dnr).map_err(|e| e.to_string())?)?;
        write("map", "txt", unit.map.join("\n") + "\n")?;
        write("content", "json", serde_json::to_string(&unit.content).map_err(|e| e.to_string())?)?;
        write("report", "json", serde_json::to_string_pretty(&unit.report).map_err(|e| e.to_string())?)?;
        let r = &unit.report;
        let s = Summary {
            id: rs.id.clone(),
            rules: r.rules_out,
            regex_rules: r.regex_out,
            unsafe_rules: r.unsafe_out,
            network_filters: r.network_in,
            cosmetic_filters: r.cosmetic_out,
            scriptlet_filters: r.scriptlet_out,
            dropped: r.dropped.len(),
            dropped_exceptions: r.dropped_exceptions,
            over_budget: r.dropped_by_reason.get("over-budget").copied().unwrap_or(0),
            pending: r.pending.values().sum(),
        };
        eprintln!(
            "{:<24} {:>6} rules ({} regex, {} unsafe) from {} network filters; {} cosmetic, {} scriptlet filters; {} dropped ({} exceptions)",
            s.id, s.rules, s.regex_rules, s.unsafe_rules, s.network_filters, s.cosmetic_filters, s.scriptlet_filters, s.dropped, s.dropped_exceptions
        );
        summaries.push(s);
    }
    fs::write(spec.out_dir.join("summary.json"), serde_json::to_string_pretty(&summaries).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    Ok(())
}

fn compile_debug(paths: &[String]) -> Result<(), String> {
    let texts: Vec<(String, String)> = paths.iter().map(|p| Ok((p.clone(), read(Path::new(p))?))).collect::<Result<_, String>>()?;
    let sources: Vec<ListSource> = texts.iter().map(|(id, text)| ListSource { id, text }).collect();
    let unit = compile(&sources, &CompileOptions::default());
    println!("{}", serde_json::to_string_pretty(&unit).map_err(|e| e.to_string())?);
    Ok(())
}
