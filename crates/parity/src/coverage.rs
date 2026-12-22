//! Which features of the bot have a scenario and which do not.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use std::path::Path;

use anyhow::{Context, Result};
use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::Value;

use crate::runner::scenario_files;
use crate::scenario::{Scenario, Step};

const FILE: &str = "COVERAGE.md";
const SHOWN: usize = 4;

/// Everything that needs a scenario: names with a short explanation.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Features {
    /// Found in the messages of the scenarios.
    commands: IndexMap<String, String>,
    /// Starts of callback data, found in the transcripts.
    buttons: IndexMap<String, String>,
    /// Found in the `http` steps.
    endpoints: IndexMap<String, String>,
    // Scenarios name these in `covers`, as `prompt: withdraw address`.
    prompts: IndexMap<String, String>,
    jobs: IndexMap<String, String>,
    failures: IndexMap<String, String>,
    /// What no scenario can cover, and why.
    gaps: IndexMap<String, String>,
}

type Found = BTreeMap<String, BTreeSet<String>>;

fn walk<'a>(steps: &'a [Step], visit: &mut impl FnMut(&'a Step)) {
    for step in steps {
        visit(step);
        walk(&step.together, visit);
    }
}

/// The feature with the longest name that the text starts with.
fn longest<'a>(names: &'a IndexMap<String, String>, text: &str) -> Option<&'a String> {
    names.keys().filter(|name| text.starts_with(name.as_str())).max_by_key(|name| name.len())
}

struct Search<'a> {
    features: &'a Features,
    found: Found,
    unknown: BTreeSet<String>,
}

impl Search<'_> {
    fn add(&mut self, section: &str, name: Option<&str>, shown: &str, scenario: &str) {
        match name {
            Some(name) => {
                self.found.entry(format!("{section}: {name}")).or_default().insert(scenario.to_owned());
            }
            None => {
                self.unknown.insert(format!("{section}: {shown} (in {scenario})"));
            }
        }
    }

    fn scenario(&mut self, scenario: &Scenario) {
        let name = &scenario.name;
        let features = self.features;
        walk(&scenario.steps, &mut |step| {
            let word = step.say.as_deref().and_then(|text| text.split_whitespace().next()).unwrap_or_default();
            if let Some(command) = word.strip_prefix('/') {
                let command = command.split('@').next().unwrap_or_default().to_lowercase();
                // Text that is no command of the bot is a scenario too, but not a feature.
                if let Some((known, _)) = features.commands.get_key_value(&command) {
                    self.add("command", Some(known), &command, name);
                }
            }
            if let Some(http) = &step.http {
                let path = http.path.split('?').next().unwrap_or_default();
                if let Some((known, _)) = features.endpoints.get_key_value(path) {
                    self.add("endpoint", Some(known), path, name);
                }
            }
        });
        for covered in &scenario.covers {
            let (section, wanted) = covered.split_once(": ").unwrap_or((covered, ""));
            let names = match section {
                "prompt" => Some(&features.prompts),
                "job" => Some(&features.jobs),
                "failure" => Some(&features.failures),
                _ => None,
            };
            let known = names.and_then(|names| names.get_key_value(wanted)).map(|(known, _)| known.as_str());
            self.add(section, known, wanted, name);
        }
    }

    fn transcript(&mut self, name: &str, transcript: &Value) {
        let steps = transcript.get("steps").and_then(Value::as_array);
        for step in steps.into_iter().flatten() {
            let pressed = step.get("presses").and_then(Value::as_array);
            for data in pressed.into_iter().flatten().filter_map(Value::as_str) {
                let known = longest(&self.features.buttons, data).map(String::as_str);
                self.add("button", known, data, name);
            }
        }
    }
}

fn table(out: &mut String, title: &str, section: &str, names: &IndexMap<String, String>, found: &Found) {
    let covered = names.keys().filter(|name| found.contains_key(&format!("{section}: {name}"))).count();
    // Writing to a String cannot fail.
    let _ = writeln!(
        out,
        "\n## {title}: {covered} of {}\n\n| Name | What it is | Scenarios |\n| --- | --- | --- |",
        names.len()
    );
    for (name, what) in names {
        let scenarios = found.get(&format!("{section}: {name}")).cloned().unwrap_or_default();
        let mut shown: Vec<String> = scenarios.iter().take(SHOWN).cloned().collect();
        if scenarios.len() > SHOWN {
            shown.push(format!("{} more", scenarios.len() - SHOWN));
        }
        let shown = if shown.is_empty() { "**none**".to_owned() } else { shown.join(", ") };
        let _ = writeln!(out, "| `{}` | {what} | {shown} |", name.replace('|', "\\|"));
    }
}

/// The coverage list as Markdown.
pub fn render(home: &Path) -> Result<String> {
    let text = std::fs::read_to_string(home.join("coverage.toml")).context("read coverage.toml")?;
    let features: Features = toml::from_str(&text).context("parse coverage.toml")?;
    let mut search = Search { features: &features, found: Found::new(), unknown: BTreeSet::new() };
    let mut missing = Vec::new();
    let mut count = 0;
    for path in scenario_files(&home.join("scenarios"))? {
        let scenario = Scenario::load(&path)?;
        search.scenario(&scenario);
        count += 1;
        match std::fs::read_to_string(home.join("transcripts").join(format!("{}.json", scenario.name))) {
            Ok(text) => search.transcript(&scenario.name, &serde_json::from_str(&text)?),
            Err(_) => missing.push(scenario.name),
        }
    }
    anyhow::ensure!(
        search.unknown.is_empty(),
        "coverage.toml does not have: {}",
        search.unknown.into_iter().collect::<Vec<_>>().join(", ")
    );
    let mut out = format!(
        "# Coverage\n\nMade by `parity coverage` from {count} scenarios. Do not edit it: change `coverage.toml`.\n"
    );
    let found = &search.found;
    table(&mut out, "Commands", "command", &features.commands, found);
    table(&mut out, "Buttons", "button", &features.buttons, found);
    table(&mut out, "Answers to questions of the bot", "prompt", &features.prompts, found);
    table(&mut out, "Background jobs", "job", &features.jobs, found);
    table(&mut out, "Internal HTTP endpoints", "endpoint", &features.endpoints, found);
    table(&mut out, "Failures", "failure", &features.failures, found);
    out.push_str("\n## Not covered on purpose\n\n");
    for (name, reason) in &features.gaps {
        let _ = writeln!(out, "- **{name}**: {reason}");
    }
    if !missing.is_empty() {
        let _ = writeln!(out, "\nScenarios without a transcript: {}", missing.join(", "));
    }
    Ok(out)
}

pub fn write(home: &Path) -> Result<()> {
    let text = render(home)?;
    for line in text.lines().filter(|line| line.starts_with("## ") || line.ends_with("**none** |")) {
        println!("{line}");
    }
    std::fs::write(home.join(FILE), text).context("write the coverage list")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_committed_list_is_current() {
        let home = Path::new(env!("CARGO_MANIFEST_DIR"));
        let committed = std::fs::read_to_string(home.join(FILE)).unwrap();
        assert!(render(home).unwrap() == committed, "run `parity coverage` and commit COVERAGE.md");
    }
}
