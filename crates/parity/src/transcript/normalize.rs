//! Replaces what differs between two runs with labels that keep the relations.
//!
//! `{tx 2}` is the same signature everywhere in one transcript, `{ana's wallet}` the same address,
//! and `{ms: step 3 +1h}` a time one hour after step 3.

use std::collections::HashMap;

use anyhow::Result;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use indexmap::IndexMap;
use regex::{Captures, Regex};
use serde_json::{json, Map, Value};

use crate::chain::message::ParsedTransaction;
use crate::clock::START_MS;
use crate::record::StepSpan;

/// Offsets that programs use on purpose: seconds, and how the label shows them. The first one that
/// fits names a time, so round numbers come first.
const OFFSETS: &[(i64, i64, &str)] =
    &[(86_400, 1, "d"), (3600, 1, "h"), (1800, 30, "m"), (900, 15, "m"), (300, 5, "m"), (60, 1, "m")];
/// How long an authorization for a new game or an invited player is valid.
const AUTHORIZATION_SECONDS: u64 = 300;
const YEAR_MS: u64 = 366 * 86_400_000;

pub struct Normalizer {
    names: IndexMap<String, String>,
    steps: Vec<StepSpan>,
    /// Values that got a number, by kind.
    seen: HashMap<&'static str, IndexMap<String, usize>>,
    /// Signatures and addresses, to recognize shortened forms.
    long: Vec<(String, String)>,
    pattern: Regex,
    /// Texts with a name of their own, such as a private key that the bot shows.
    exact: Vec<(String, String)>,
}

fn epoch_days(year: i64, month: i64, day: i64) -> i64 {
    // Days from civil, by Howard Hinnant.
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let of_era = year - era * 400;
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468
}

/// Random parts of the data of a button: `wrapped:post:<id>`, `swap_retry_<id>` and
/// `swap_to_SOL_<id>`. Tickers next to them are upper case.
fn button_ids(data: &str) -> Vec<&str> {
    if data.starts_with("wrapped:") {
        return data.rsplit(':').take(1).collect();
    }
    if let Some(id) = data.strip_prefix("swap_retry_") {
        return vec![id];
    }
    let is_id = |part: &&str| {
        (8..=13).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    };
    data.split('_').filter(is_id).collect()
}

/// Milliseconds of `2027-01-15T12:00:00.123Z` or `2027-01-15 12:00:00`.
fn parse_date(text: &str) -> Option<u64> {
    let number = |from: usize, to: usize| text.get(from..to)?.parse::<i64>().ok();
    let days = epoch_days(number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let seconds = days * 86_400 + number(11, 13)? * 3600 + number(14, 16)? * 60 + number(17, 19)?;
    let millis = text.get(20..23).and_then(|part| part.parse::<i64>().ok()).unwrap_or(0);
    u64::try_from(seconds * 1000 + millis).ok()
}

impl Normalizer {
    /// `names` maps addresses to readable names.
    pub fn new(names: IndexMap<String, String>, steps: Vec<StepSpan>) -> Result<Self> {
        let pattern = Regex::new(concat!(
            r"(?P<button>swap_(?:from|to|amount|retry)_[A-Za-z0-9_-]+|\bwrapped:(?:post|cancel):[0-9a-f-]+)",
            r"|(?P<evm_game>\bevm:[a-z]:[A-Za-z0-9_-]{43}\b)",
            r"|(?P<evm>\b0x[0-9a-fA-F]{40,}\b)",
            r"|(?P<uuid>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})",
            r"|(?P<random>tx_\d{13}_[A-Za-z0-9_-]{22})",
            r"|(?P<date>\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{3})?Z?)",
            r"|(?P<hex>\b[0-9a-f]{16,128}\b)",
            r"|(?P<base64>[A-Za-z0-9+/]{120,}={0,2})",
            r"|(?P<short>(?P<head>[1-9A-HJ-NP-Za-km-z]{3,16})(?P<dots>\.{2,3}|…)(?P<tail>[1-9A-HJ-NP-Za-km-z]{3,16}))",
            r"|(?P<base58>[1-9A-HJ-NP-Za-km-z]{32,90})",
            r"|(?P<epoch>\b1[789]\d{8}(?:\d{3})?\b)",
            r"|(?P<memory>\b\d+ MB\b)",
        ))?;
        let long = names.iter().map(|(address, name)| (address.clone(), name.clone())).collect();
        Ok(Self { names, steps, seen: HashMap::new(), long, pattern, exact: Vec::new() })
    }

    pub fn name_text(&mut self, text: String, name: String) {
        self.exact.push((text, name));
    }

    fn number(&mut self, kind: &'static str, value: &str) -> usize {
        let seen = self.seen.entry(kind).or_default();
        let next = seen.len() + 1;
        *seen.entry(value.to_owned()).or_insert(next)
    }

    fn label(&mut self, kind: &'static str, value: &str) -> String {
        let known = self.seen.get(kind).is_some_and(|seen| seen.contains_key(value));
        let label = format!("{kind} {}", self.number(kind, value));
        if !known {
            self.long.push((value.to_owned(), label.clone()));
        }
        label
    }

    /// The step in which this time is, or a round time before or after a step.
    fn time(&self, ms: u64) -> Option<String> {
        if ms.abs_diff(START_MS) > YEAR_MS {
            return None;
        }
        let inside = |step: &StepSpan| (step.start_ms..=step.end_ms).contains(&ms);
        if let Some(index) = self.steps.iter().rposition(inside) {
            return Some(format!("step {index}"));
        }
        let ms = i64::try_from(ms).ok()?;
        for (unit, shown, letter) in OFFSETS {
            for (index, step) in self.steps.iter().enumerate().rev() {
                let start = ms - i64::try_from(step.start_ms).ok()?;
                let end = ms - i64::try_from(step.end_ms).ok()?;
                let count = start.div_euclid(unit * 1000);
                if count != 0 && count * unit * 1000 >= end {
                    return Some(format!("step {index} {:+}{letter}", count * shown));
                }
            }
        }
        Some(format!("{:+}s", (ms - i64::try_from(START_MS).ok()?).div_euclid(1000)))
    }

    fn base58(&mut self, text: &str) -> Option<String> {
        if let Some(name) = self.names.get(text) {
            return Some(format!("{{{name}}}"));
        }
        let bytes = bs58::decode(text).into_vec().ok()?;
        match bytes.len() {
            64 => Some(format!("{{{}}}", self.label("tx", text))),
            32 => Some(format!("{{{}}}", self.label("address", text))),
            _ => None,
        }
    }

    fn base64(&mut self, text: &str) -> Option<String> {
        let transaction = ParsedTransaction::parse(&STANDARD.decode(text).ok()?).ok()?;
        Some(format!("{{signed {}}}", self.label("tx", &transaction.id())))
    }

    /// Addresses, hashes, signatures and signed bytes of the EVM chain. Upper case is only a check there.
    fn evm(&mut self, text: &str) -> String {
        let text = text.to_ascii_lowercase();
        match self.names.get(&text) {
            Some(name) => format!("{{{name}}}"),
            None if text.len() == 42 => format!("{{{}}}", self.label("address", &text)),
            None => format!("{{{}}}", self.label("id", &text)),
        }
    }

    /// The button of a game on the EVM chain: `evm:j:` and the bytes of its id.
    fn evm_game(&mut self, data: &str) -> Option<String> {
        let (action, id) = data.rsplit_once(':')?;
        let id = URL_SAFE_NO_PAD.decode(id).ok()?;
        Some(format!("{action}:{}", self.evm(&format!("0x{}", hex::encode(id)))))
    }

    fn token(&mut self, found: &Captures<'_>) -> String {
        let whole = found.get(0).map(|part| part.as_str()).unwrap_or_default();
        let part = |name: &str| found.name(name).map(|part| part.as_str());
        let label = if let Some(data) = part("button") {
            let name = |text: String, id: &str| text.replace(id, &format!("{{{}}}", self.label("id", id)));
            Some(button_ids(data).into_iter().fold(data.to_owned(), name))
        } else if part("evm_game").is_some() {
            self.evm_game(whole)
        } else if part("evm").is_some() {
            Some(self.evm(whole))
        } else if part("uuid").is_some() || part("random").is_some() {
            Some(format!("{{{}}}", self.label("id", whole)))
        } else if let Some(date) = part("date") {
            let kind = if date.contains('T') { "iso" } else { "date" };
            parse_date(date).and_then(|ms| self.time(ms)).map(|time| format!("{{{kind}: {time}}}"))
        } else if part("hex").is_some() {
            // A long decimal number is an amount or an id of Telegram, not a random value.
            (!whole.bytes().all(|byte| byte.is_ascii_digit())).then(|| format!("{{{}}}", self.label("id", whole)))
        } else if part("base64").is_some() {
            // Without `+`, `/` and `=`, base58 text also has this form.
            self.base64(whole).or_else(|| self.base58(whole))
        } else if let (Some(head), Some(dots), Some(tail)) = (part("head"), part("dots"), part("tail")) {
            let full = self.long.iter().find(|(full, _)| full.starts_with(head) && full.ends_with(tail));
            full.map(|(_, label)| format!("{{{label}, {}{dots}{}}}", head.len(), tail.len()))
        } else if part("base58").is_some() {
            self.base58(whole)
        } else if let Some(epoch) = part("epoch") {
            self.epoch(epoch)
        } else if part("memory").is_some() {
            Some("{memory}".into())
        } else {
            None
        };
        label.unwrap_or_else(|| whole.to_owned())
    }

    fn epoch(&self, digits: &str) -> Option<String> {
        let number: u64 = digits.parse().ok()?;
        let (unit, ms) = if digits.len() == 13 { ("ms", number) } else { ("s", number * 1000) };
        self.time(ms).map(|time| format!("{{{unit}: {time}}}"))
    }

    /// The end of an authorization on the EVM chain, as five minutes after the step that asked for it.
    /// Another step is often at that time.
    fn deadline(&self, key: &str, value: &Value) -> Option<String> {
        let digits = value.as_str().filter(|_| key == "deadline")?;
        let asked = digits.parse::<u64>().ok()?.checked_sub(AUTHORIZATION_SECONDS)?;
        self.time(asked * 1000).map(|time| format!("{{s: {time} +5m}}"))
    }

    pub fn text(&mut self, text: &str) -> String {
        let pattern = self.pattern.clone();
        let named =
            self.exact.iter().fold(text.to_owned(), |text, (from, name)| text.replace(from, &format!("{{{name}}}")));
        pattern.replace_all(&named, |found: &Captures<'_>| self.token(found)).into_owned()
    }

    pub fn value(&mut self, value: &Value) -> Value {
        match value {
            Value::String(text) => json!(self.text(text)),
            Value::Number(number) => {
                let digits = number.to_string();
                let is_epoch = matches!(digits.len(), 10 | 13) && digits.starts_with('1');
                is_epoch.then(|| self.epoch(&digits)).flatten().map_or_else(|| value.clone(), Value::String)
            }
            Value::Array(list) => list.iter().map(|item| self.value(item)).collect(),
            Value::Object(map) => {
                let mut out = Map::new();
                for (key, item) in map {
                    // The bot draws this number, to know the answer to a question for a group.
                    let item = if key == "request_id" && item.is_number() {
                        json!(format!("{{{}}}", self.label("request", &item.to_string())))
                    } else if let Some(deadline) = self.deadline(key, item) {
                        json!(deadline)
                    } else {
                        self.value(item)
                    };
                    out.insert(self.text(key), item);
                }
                Value::Object(out)
            }
            other => other.clone(),
        }
    }

    /// A form without numbers, to sort lists whose order has no meaning.
    pub fn masked(&self, value: &Value) -> String {
        let text = value.to_string();
        let replaced = self.pattern.replace_all(&text, |found: &Captures<'_>| {
            let whole = found.get(0).map(|part| part.as_str()).unwrap_or_default();
            if found.name("button").is_some() {
                return button_ids(whole).into_iter().fold(whole.to_owned(), |text, id| text.replace(id, "?"));
            }
            let name = self.names.get(whole).or_else(|| self.names.get(&whole.to_ascii_lowercase()));
            name.cloned().unwrap_or_else(|| "?".into())
        });
        replaced.into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn normalizer() -> Normalizer {
        let step = |start: u64, end: u64| StepSpan {
            title: String::new(),
            start_ms: START_MS + start * 1000,
            end_ms: START_MS + end * 1000,
        };
        let names =
            IndexMap::from([("F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump".to_owned(), "TIMBA mint".to_owned())]);
        Normalizer::new(names, vec![step(0, 8), step(8, 20), step(20, 31)]).unwrap()
    }

    #[test]
    fn times_name_their_step() {
        let normalizer = normalizer();
        let at = |seconds: i64| normalizer.time(START_MS.checked_add_signed(seconds * 1000).unwrap()).unwrap();
        assert_eq!(at(10), "step 1");
        assert_eq!(at(10 + 3600), "step 1 +1h");
        assert_eq!(at(25 - 86_400), "step 2 -1d");
        assert_eq!(normalizer.epoch("1800014405"), Some("{s: step 0}".into()));
        assert_eq!(normalizer.deadline("deadline", &json!("1800014710")), Some("{s: step 1 +5m}".into()));
        assert_eq!(normalizer.deadline("deadline", &json!("0")), None);
        assert_eq!(normalizer.deadline("amount", &json!("1800014710")), None);
        assert_eq!(parse_date("2027-01-15T12:00:00.000Z"), Some(START_MS));
        assert_eq!(parse_date("2027-01-15 12:00:01"), Some(START_MS + 1000));
    }

    #[test]
    fn the_same_value_keeps_its_label() {
        let mut normalizer = normalizer();
        let first = bs58::encode([7u8; 64]).into_string();
        let second = bs58::encode([8u8; 64]).into_string();
        let short = format!("{}...{}", &first[..8], &first[first.len() - 8..]);
        assert_eq!(normalizer.text(&format!("tx/{second}")), "tx/{tx 1}");
        assert_eq!(normalizer.text(&format!("{first} {second}")), "{tx 2} {tx 1}");
        assert_eq!(normalizer.text(&short), "{tx 2, 8...8}");
        assert_eq!(normalizer.text("F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump"), "{TIMBA mint}");
        assert_eq!(normalizer.text("F3A1…pump and more..."), "{TIMBA mint, 4…4} and more...");
    }

    #[test]
    fn random_parts_of_buttons_get_a_label() {
        let mut normalizer = normalizer();
        assert_eq!(normalizer.text("swap_to_SOL_adoopgawf3t"), "swap_to_SOL_{id 1}");
        assert_eq!(normalizer.text("swap_amount_adoopgawf3t_USDC_25%"), "swap_amount_{id 1}_USDC_25%");
        assert_eq!(normalizer.text("swap_retry_a_-Zb19Q"), "swap_retry_{id 2}");
        assert_eq!(normalizer.masked(&json!("swap_to_SOL_adoopgawf3t")), "\"swap_to_SOL_?\"");
        assert_eq!(normalizer.text("swap_from_MAGAIBA"), "swap_from_MAGAIBA");
        // One in the range of seconds since 1970 is not a time.
        assert_eq!(normalizer.text("wrapped:post:1790000000"), "wrapped:post:{id 3}");
        assert_eq!(normalizer.text("wrapped:cancel:1790000000"), "wrapped:cancel:{id 3}");
        assert_eq!(normalizer.text("wrapped:post:00000000-0000-0000-0000-000000000000"), "wrapped:post:{id 4}");
    }

    #[test]
    fn evm_values_have_names_in_any_case() {
        let owner = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
        let game = format!("0x{}", "ab".repeat(32));
        let names = [(owner.to_ascii_lowercase(), "ana's evm wallet"), (game.clone(), "evm game 1")];
        let names = names.map(|(value, name)| (value, name.to_owned())).into();
        let mut normalizer = Normalizer::new(names, Vec::new()).unwrap();
        assert_eq!(normalizer.text(&format!("<code>{owner}</code>")), "<code>{ana's evm wallet}</code>");
        assert_eq!(
            normalizer.text(&format!("https://x/games/{game}?deployment={owner}")),
            "https://x/games/{evm game 1}?deployment={ana's evm wallet}"
        );
        let button = format!("evm:j:{}", URL_SAFE_NO_PAD.encode([0xab; 32]));
        assert_eq!(normalizer.text(&button), "evm:j:{evm game 1}");
        assert_eq!(normalizer.text(&format!("0x{}", "11".repeat(20))), "{address 1}");
        assert_eq!(normalizer.text(&format!("0x{}", "11".repeat(65))), "{id 1}");
        assert_eq!(normalizer.masked(&json!(owner)), "\"ana's evm wallet\"");
        assert_eq!(normalizer.text("evm:w:12"), "evm:w:12");
    }

    #[test]
    fn memory_use_has_no_number() {
        assert_eq!(normalizer().text("Memory: 98 MB RSS, heap 15 MB"), "Memory: {memory} RSS, heap {memory}");
    }

    #[test]
    fn ordinary_numbers_and_words_stay() {
        let mut normalizer = normalizer();
        for text in ["9000000000000000001", "700000001", "1.5 SOL", "wait... done", "1801 games"] {
            assert_eq!(normalizer.text(text), text);
        }
    }
}
