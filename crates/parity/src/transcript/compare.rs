//! Compares two transcripts of one scenario and explains every difference.

use std::collections::{BTreeSet, HashMap};
use std::fmt::Write;
use std::path::Path;

use anyhow::{Context, Result};
use regex::{Captures, Regex};
use serde::Deserialize;
use serde_json::{Map, Value};

/// Cost of an entry that only one side has. Two of them cost more than any change of one entry,
/// so an entry that changed is shown as a change and not as one missing and one extra entry.
const GAP: f64 = 0.55;
/// Lists whose order says nothing.
const UNORDERED: &[&str] = &["bot", "lookups", "reads"];
/// The field with the money and the games on the EVM chain.
const EVM: &str = "evm";

#[derive(Debug, Clone, PartialEq)]
pub struct Difference {
    pub scenario: String,
    /// For example `step 2 > chat ana > sendMessage > text line 3`.
    pub place: String,
    pub what: String,
    pub reference: Option<String>,
    pub candidate: Option<String>,
    /// The difference is in a transaction.
    pub money: bool,
    /// Why this difference is fine, from the list of expected differences.
    pub reason: Option<String>,
}

/// A deliberate difference between the two bots.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Expected {
    /// Name of the scenario. `*` stands for any text here and in `place`.
    pub scenario: String,
    pub place: String,
    /// Text that the reference shows.
    #[serde(default)]
    pub reference: Option<String>,
    /// Text that the candidate shows.
    #[serde(default)]
    pub candidate: Option<String>,
    pub reason: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExpectedFile {
    #[serde(default)]
    difference: Vec<Expected>,
}

pub fn load_expected(path: &Path) -> Result<Vec<Expected>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(path)?;
    let file: ExpectedFile = toml::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
    Ok(file.difference)
}

fn glob(pattern: &str, text: &str) -> bool {
    let mut parts = pattern.split('*');
    let first = parts.next().unwrap_or_default();
    let Some(mut rest) = text.strip_prefix(first) else { return false };
    let mut parts: Vec<&str> = parts.collect();
    let Some(last) = parts.pop() else { return rest.is_empty() };
    for part in parts {
        let Some(at) = rest.find(part) else { return false };
        rest = rest.get(at + part.len()..).unwrap_or_default();
    }
    rest.ends_with(last)
}

impl Expected {
    fn fits(&self, difference: &Difference) -> bool {
        let has = |wanted: &Option<String>, shown: &Option<String>| {
            wanted.as_ref().is_none_or(|wanted| shown.as_ref().is_some_and(|shown| shown.contains(wanted.as_str())))
        };
        glob(&self.scenario, &difference.scenario)
            && glob(&self.place, &difference.place)
            && has(&self.reference, &difference.reference)
            && has(&self.candidate, &difference.candidate)
    }
}

/// Numbered labels of both sides that mean the same thing.
struct Pairs {
    label: Regex,
    forward: HashMap<String, String>,
    back: HashMap<String, String>,
}

impl Pairs {
    fn new() -> Result<Self> {
        Ok(Self { label: Regex::new(r"\b(tx|id|address|game) \d+\b")?, forward: HashMap::new(), back: HashMap::new() })
    }

    fn mask(&self, text: &str) -> String {
        self.label.replace_all(text, |found: &Captures<'_>| format!("{} #", &found[1])).into_owned()
    }

    /// Equal texts, where a label may have another number if it has it everywhere.
    fn same(&mut self, left: &str, right: &str) -> bool {
        if self.mask(left) != self.mask(right) {
            return false;
        }
        let labels = |text: &str| self.label.find_iter(text).map(|found| found.as_str().to_owned()).collect::<Vec<_>>();
        let pairs: Vec<(String, String)> = labels(left).into_iter().zip(labels(right)).collect();
        let fits = pairs.iter().all(|(left, right)| {
            self.forward.get(left).is_none_or(|known| known == right)
                && self.back.get(right).is_none_or(|known| known == left)
        });
        if fits {
            for (left, right) in pairs {
                self.forward.insert(left.clone(), right.clone());
                self.back.insert(right, left);
            }
        }
        fits
    }
}

/// What the alignment needs to know about one entry.
struct Shape {
    /// The method or kind. Entries of different kinds are never the same entry.
    kind: String,
    text: String,
    words: BTreeSet<String>,
}

fn kind(value: &Value) -> String {
    let first = value.as_object().and_then(|fields| fields.iter().next());
    match first {
        Some((key, Value::Object(_))) => key.clone(),
        _ => String::new(),
    }
}

impl Shape {
    fn of(value: &Value, pairs: &Pairs) -> Self {
        let text = pairs.mask(&canonical(value).to_string());
        let words = text.split(|c: char| !c.is_alphanumeric()).map(str::to_owned).collect();
        Self { kind: kind(value), text, words }
    }

    fn cost(&self, other: &Self) -> f64 {
        if self.text == other.text {
            return 0.0;
        }
        if self.kind != other.kind {
            return 3.0 * GAP;
        }
        let shared = self.words.intersection(&other.words).count();
        let all = self.words.union(&other.words).count().max(1);
        // Even two entries without a common word can be one entry that changed.
        1.0 - shared as f64 / all as f64
    }
}

/// The same JSON with sorted keys.
fn canonical(value: &Value) -> Value {
    match value {
        Value::Array(list) => list.iter().map(canonical).collect(),
        Value::Object(map) => {
            let mut fields: Vec<_> = map.iter().map(|(key, value)| (key.clone(), canonical(value))).collect();
            fields.sort_by(|left, right| left.0.cmp(&right.0));
            Value::Object(fields.into_iter().collect())
        }
        other => other.clone(),
    }
}

/// Pairs the entries of two lists with the lowest total cost. The order stays.
fn align(left: &[Shape], right: &[Shape]) -> Vec<(Option<usize>, Option<usize>)> {
    let width = right.len() + 1;
    let mut costs = vec![0.0; (left.len() + 1) * width];
    let at = |row: usize, column: usize| row * width + column;
    let get = |costs: &[f64], row: usize, column: usize| costs.get(at(row, column)).copied().unwrap_or(f64::MAX);
    for row in (0..=left.len()).rev() {
        for column in (0..=right.len()).rev() {
            let mut best = if row == left.len() && column == right.len() { 0.0 } else { f64::MAX };
            if row < left.len() {
                best = f64::min(best, GAP + get(&costs, row + 1, column));
            }
            if column < right.len() {
                best = f64::min(best, GAP + get(&costs, row, column + 1));
            }
            if let (Some(a), Some(b)) = (left.get(row), right.get(column)) {
                best = f64::min(best, a.cost(b) + get(&costs, row + 1, column + 1));
            }
            if let Some(cell) = costs.get_mut(at(row, column)) {
                *cell = best;
            }
        }
    }
    let (mut row, mut column) = (0, 0);
    let mut out = Vec::new();
    while row < left.len() || column < right.len() {
        let here = get(&costs, row, column);
        let pair = left.get(row).zip(right.get(column)).map(|(a, b)| a.cost(b) + get(&costs, row + 1, column + 1));
        if pair.is_some_and(|cost| cost <= here) {
            out.push((Some(row), Some(column)));
            row += 1;
            column += 1;
        } else if row < left.len() && GAP + get(&costs, row + 1, column) <= here {
            out.push((Some(row), None));
            row += 1;
        } else {
            out.push((None, Some(column)));
            column += 1;
        }
    }
    out
}

struct Comparison {
    scenario: String,
    pairs: Pairs,
    found: Vec<Difference>,
}

fn shown(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => super::write::render(other).trim_end().to_owned(),
    }
}

fn join(place: &str, name: &str) -> String {
    if place.is_empty() {
        name.to_owned()
    } else {
        format!("{place} > {name}")
    }
}

fn is_number_change(left: &str, right: &str) -> bool {
    let without =
        |text: &str| text.chars().filter(|c| !c.is_ascii_digit() && !matches!(c, '.' | ',')).collect::<String>();
    without(left) == without(right) && left.contains(|c: char| c.is_ascii_digit())
}

impl Comparison {
    fn add(&mut self, place: &str, what: &str, left: Option<&Value>, right: Option<&Value>) {
        self.found.push(Difference {
            scenario: self.scenario.clone(),
            place: place.to_owned(),
            what: what.to_owned(),
            reference: left.map(shown),
            candidate: right.map(shown),
            money: place.contains("> transactions") || place.starts_with(EVM),
            reason: None,
        });
    }

    fn value(&mut self, place: &str, left: &Value, right: &Value) {
        match (left, right) {
            (Value::Object(left), Value::Object(right)) => self.object(place, left, right),
            (Value::Array(left), Value::Array(right)) => self.list(place, left, right, true),
            (Value::String(a), Value::String(b)) if self.pairs.same(a, b) => {}
            _ if left == right => {}
            _ => {
                let (a, b) = (shown(left), shown(right));
                let what = if self.pairs.mask(&a) == self.pairs.mask(&b) {
                    "points to another transaction, game or id"
                } else if is_number_change(&a, &b) {
                    "number changed"
                } else {
                    "changed"
                };
                self.add(place, what, Some(left), Some(right));
            }
        }
    }

    fn object(&mut self, place: &str, left: &Map<String, Value>, right: &Map<String, Value>) {
        // Keys can contain labels, for example the addresses in a list of balances.
        let mut open: Vec<(&String, &Value)> = right.iter().collect();
        for (key, value) in left {
            let exact = open.iter().position(|(other, _)| *other == key);
            let found = exact.or_else(|| open.iter().position(|(other, _)| self.pairs.same(key, other)));
            match found {
                Some(index) => {
                    let (_, other) = open.remove(index);
                    self.value(&join(place, key), value, other);
                }
                None => self.add(&join(place, key), "missing", Some(value), None),
            }
        }
        for (key, value) in open {
            self.add(&join(place, key), "extra", None, Some(value));
        }
    }

    fn list(&mut self, place: &str, left: &[Value], right: &[Value], ordered: bool) {
        let shapes =
            |list: &[Value], pairs: &Pairs| list.iter().map(|value| Shape::of(value, pairs)).collect::<Vec<_>>();
        let (left_shapes, right_shapes) = (shapes(left, &self.pairs), shapes(right, &self.pairs));
        let (mut only_left, mut only_right) = (Vec::new(), Vec::new());
        let text = left.iter().chain(right).all(Value::is_string);
        let name = |index: usize, shape: Option<&Shape>| match shape.map(|shape| shape.kind.as_str()) {
            Some("") | None if text => format!("line {}", index + 1),
            Some("") | None => format!("{}", index + 1),
            Some(kind) => format!("{} {kind}", index + 1),
        };
        for pair in align(&left_shapes, &right_shapes) {
            match pair {
                (Some(a), Some(b)) => {
                    // The kind is the next part of the place, because it is the only field.
                    let place = join(place, &name(a, None));
                    if let (Some(a), Some(b)) = (left.get(a), right.get(b)) {
                        self.value(&place, a, b);
                    }
                }
                (Some(a), None) => only_left.push(a),
                (None, Some(b)) => only_right.push(b),
                (None, None) => {}
            }
        }
        for a in only_left {
            let same = |b: &usize| {
                let texts = (left_shapes.get(a), right_shapes.get(*b));
                matches!(texts, (Some(a), Some(b)) if a.text == b.text)
            };
            let place = join(place, &name(a, left_shapes.get(a)));
            if let Some(index) = only_right.iter().position(same) {
                let b = only_right.remove(index);
                if ordered {
                    let what = if b < a { "happens earlier" } else { "happens later" };
                    self.add(&place, what, left.get(a), None);
                }
                if let (Some(a), Some(b)) = (left.get(a), right.get(b)) {
                    self.value(&place, a, b);
                }
            } else {
                self.add(&place, "missing", left.get(a), None);
            }
        }
        for b in only_right {
            self.add(&join(place, &name(b, right_shapes.get(b))), "extra", None, right.get(b));
        }
    }

    fn steps(&mut self, left: &[Value], right: &[Value]) {
        let empty = Value::Null;
        for index in 0..left.len().max(right.len()) {
            let (a, b) = (left.get(index).unwrap_or(&empty), right.get(index).unwrap_or(&empty));
            let title = a.get("step").or_else(|| b.get("step")).and_then(Value::as_str).unwrap_or_default().to_owned();
            let place = format!("step {title}");
            let (Some(a), Some(b)) = (a.as_object(), b.as_object()) else {
                self.add(&place, "the scenario ended before this step", None, None);
                continue;
            };
            if a.get("step") != b.get("step") {
                self.add(
                    &place,
                    "another step: record both sides with the same scenario file",
                    a.get("step"),
                    b.get("step"),
                );
                return;
            }
            let mut names: Vec<&String> = a.keys().collect();
            names.extend(b.keys().filter(|key| !a.contains_key(*key)));
            for name in names.into_iter().filter(|name| *name != "step") {
                let entries =
                    |side: &Map<String, Value>| side.get(name).and_then(Value::as_array).cloned().unwrap_or_default();
                self.list(&join(&place, name), &entries(a), &entries(b), !UNORDERED.contains(&name.as_str()));
            }
        }
    }
}

/// Differences between a reference transcript and a candidate, in the order of the scenario.
pub fn compare(reference: &Value, candidate: &Value) -> Result<Vec<Difference>> {
    let name = reference.get("scenario").and_then(Value::as_str).unwrap_or_default().to_owned();
    let mut comparison = Comparison { scenario: name, pairs: Pairs::new()?, found: Vec::new() };
    let steps = |side: &Value| side.get("steps").and_then(Value::as_array).cloned().unwrap_or_default();
    comparison.steps(&steps(reference), &steps(candidate));
    for field in [EVM, "database"] {
        let side = |side: &Value| side.get(field).cloned().unwrap_or_default();
        comparison.value(field, &side(reference), &side(candidate));
    }
    Ok(comparison.found)
}

/// Gives every expected difference its reason. Returns the entries of the list that fit nothing.
pub fn explain<'a>(found: &mut [Difference], expected: &'a [Expected]) -> Vec<&'a Expected> {
    let mut unused = Vec::new();
    for entry in expected {
        let mut used = false;
        for difference in found.iter_mut().filter(|difference| entry.fits(difference)) {
            difference.reason = Some(entry.reason.clone());
            used = true;
        }
        if !used {
            unused.push(entry);
        }
    }
    unused
}

/// The report for people.
pub fn report(found: &[Difference]) -> String {
    let mut out = String::new();
    let mut heading = String::new();
    for difference in found {
        let (step, rest) = difference.place.split_once(" > ").unwrap_or((&difference.place, ""));
        let title = format!("{}: {step}", difference.scenario);
        if title != heading {
            out += &format!("\n{title}\n");
            heading = title;
        }
        let mark = match (&difference.reason, difference.money) {
            (Some(_), _) => "expected",
            (None, true) => "MONEY",
            (None, false) => "different",
        };
        // Writing to a String cannot fail.
        let _ = writeln!(out, "  [{mark}] {rest}: {}", difference.what);
        for (sign, side) in [('-', &difference.reference), ('+', &difference.candidate)] {
            for line in side.iter().flat_map(|text| text.lines()) {
                let _ = writeln!(out, "      {sign} {line}");
            }
        }
        if let Some(reason) = &difference.reason {
            let _ = writeln!(out, "      because {reason}");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn transcript(calls: Value, transactions: Value, rows: Value) -> Value {
        json!({
            "scenario": "s",
            "steps": [{ "step": "1. ana says hi", "chat ana": calls, "transactions": transactions }],
            "database": { "a.db": { "t": rows } },
        })
    }

    fn found(left: &Value, right: &Value) -> Vec<(String, String)> {
        compare(left, right).unwrap().into_iter().map(|found| (found.place, found.what)).collect()
    }

    fn message(text: &str) -> Value {
        json!({ "sendMessage": { "text": text, "parse_mode": "HTML" } })
    }

    #[test]
    fn equal_transcripts_have_no_difference() {
        let side = transcript(json!([message("a"), message("{tx 1}")]), json!([]), json!([{ "id": 1 }]));
        assert_eq!(found(&side, &side), []);
    }

    #[test]
    fn labels_may_have_other_numbers_when_the_relations_are_the_same() {
        let left = transcript(json!([message("{tx 1}"), message("{tx 2}")]), json!([]), json!([{ "tx": "{tx 2}" }]));
        let right = transcript(json!([message("{tx 4}"), message("{tx 1}")]), json!([]), json!([{ "tx": "{tx 1}" }]));
        assert_eq!(found(&left, &right), []);
        let wrong = transcript(json!([message("{tx 4}"), message("{tx 1}")]), json!([]), json!([{ "tx": "{tx 4}" }]));
        let place = "database > a.db > t > 1 > tx".to_owned();
        assert_eq!(found(&left, &wrong), [(place, "points to another transaction, game or id".to_owned())]);
    }

    #[test]
    fn a_changed_text_names_the_line() {
        let call = |line: &str| json!([{ "sendMessage": { "text": ["Balance", line] } }]);
        let left = transcript(call("2 SOL"), json!([]), json!([]));
        let right = transcript(call("3 SOL"), json!([]), json!([]));
        let place = "step 1. ana says hi > chat ana > 1 > sendMessage > text > line 2".to_owned();
        assert_eq!(found(&left, &right), [(place, "number changed".to_owned())]);
    }

    #[test]
    fn missing_extra_and_moved_calls_are_told_apart() {
        let other = json!({ "deleteMessage": { "message_id": 4 } });
        let left = transcript(json!([message("a"), message("b"), other]), json!([]), json!([]));
        let right = transcript(json!([other, message("a"), message("b")]), json!([]), json!([]));
        let kinds = |list: Vec<(String, String)>| list.into_iter().map(|(_, what)| what).collect::<Vec<_>>();
        assert_eq!(kinds(found(&left, &right)), ["happens earlier"]);
        let fewer = transcript(json!([message("a"), message("b")]), json!([]), json!([]));
        assert_eq!(kinds(found(&left, &fewer)), ["missing"]);
        assert_eq!(kinds(found(&fewer, &left)), ["extra"]);
    }

    #[test]
    fn a_changed_amount_in_a_transaction_is_about_money() {
        let transfer = |amount: u64| json!([{ "transaction": "{tx 1}", "instructions": [{ "sol transfer": { "lamports": amount } }] }]);
        let left = transcript(json!([]), transfer(5), json!([]));
        let right = transcript(json!([]), transfer(6), json!([]));
        let mut differences = compare(&left, &right).unwrap();
        assert!(differences.len() == 1 && differences[0].money);
        assert!(report(&differences).contains("[MONEY] transactions > 1 > instructions > 1 > sol transfer"));

        let entry = Expected {
            scenario: "*".into(),
            place: "step * > transactions > * > lamports".into(),
            reference: Some("5".into()),
            candidate: None,
            reason: "a test".into(),
        };
        let other = Expected { place: "nothing".into(), ..entry.clone() };
        let expected = [entry, other];
        let unused = explain(&mut differences, &expected);
        assert_eq!((unused.len(), unused[0].place.as_str()), (1, "nothing"));
        assert_eq!(differences[0].reason.as_deref(), Some("a test"));
    }

    #[test]
    fn stars_stand_for_any_text() {
        assert!(glob("*", "") && glob("a*c", "abc") && glob("a", "a") && glob("*b*", "abc"));
        assert!(!glob("a*c", "abd") && !glob("a", "ab") && !glob("ab*b", "ab"));
    }
}
