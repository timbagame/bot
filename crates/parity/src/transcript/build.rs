//! Puts the recorded events of one run in a fixed order.
//!
//! The bot works on several things at once, so the order of two calls to different chats is chance.
//! The order inside one chat is not: every chat has its own list.

use std::path::Path;

use anyhow::Result;
use base64::{engine::general_purpose::STANDARD, Engine};
use indexmap::IndexMap;
use serde_json::{json, Map, Value};

use super::database;
use super::normalize::Normalizer;
use crate::cast::{wallet_key, Cast};
use crate::fakes;
use crate::record::Event;
use crate::scenario::Scenario;
use crate::sync::lock;
use crate::world::World;

const LOOKUPS: &[&str] = &["getChat", "getChatMember", "getChatAdministrators", "sendChatAction"];

fn sorted(map: Map<String, Value>) -> Map<String, Value> {
    let mut fields: Vec<(String, Value)> = map.into_iter().collect();
    fields.sort_by(|left, right| left.0.cmp(&right.0));
    fields.into_iter().collect()
}

/// Buttons as `label => callback data`.
fn button(button: &Value) -> Value {
    let field = |name: &str| button.get(name).and_then(Value::as_str);
    let simple = button.as_object().is_some_and(|fields| fields.len() == 2);
    match (field("text"), field("callback_data"), field("url")) {
        (Some(text), Some(data), _) if simple => json!(format!("{text} => {data}")),
        (Some(text), _, Some(url)) if simple => json!(format!("{text} -> {url}")),
        _ => button.clone(),
    }
}

/// The Bot API has two ways to say which message a message answers. Both become the newer one.
fn use_reply_parameters(params: &mut Map<String, Value>) {
    let Some(message) = params.shift_remove("reply_to_message_id") else { return };
    let mut reply = Map::new();
    if let Some(optional) = params.shift_remove("allow_sending_without_reply") {
        reply.insert("allow_sending_without_reply".into(), optional);
    }
    reply.insert("message_id".into(), message);
    params.insert("reply_parameters".into(), Value::Object(reply));
}

fn shown_params(params: &Value) -> Map<String, Value> {
    let mut out = params.as_object().cloned().unwrap_or_default();
    out.shift_remove("chat_id");
    use_reply_parameters(&mut out);
    let mut out = sorted(out);
    for value in out.values_mut() {
        if let Some(rows) = value.get_mut("inline_keyboard").and_then(Value::as_array_mut) {
            // Telegram ignores a row without buttons.
            rows.retain(|row| row.as_array().is_none_or(|row| !row.is_empty()));
            for row in rows.iter_mut().filter_map(Value::as_array_mut) {
                row.iter_mut().for_each(|item| *item = button(item));
            }
        }
    }
    out
}

/// Long texts become lists of lines.
fn lines(value: Value) -> Value {
    match value {
        Value::String(text) if text.contains('\n') => text.split('\n').collect(),
        Value::Array(list) => list.into_iter().map(lines).collect(),
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, value)| (key, lines(value))).collect()),
        other => other,
    }
}

fn chat_name(cast: &Cast, params: &Value) -> Option<String> {
    let id = params.get("chat_id")?;
    let number = id.as_i64().or_else(|| id.as_str().and_then(|text| text.parse().ok()));
    let known = number.and_then(|id| {
        cast.user_by_id(id).map(|user| user.key.clone()).or_else(|| cast.group_by_id(id).map(|group| group.key.clone()))
    });
    Some(known.unwrap_or_else(|| id.to_string()))
}

/// The events of one step, sorted into lists.
#[derive(Default)]
struct Lists {
    presses: Vec<Value>,
    chats: IndexMap<String, Vec<Value>>,
    answers: Vec<(String, Value)>,
    general: Vec<Value>,
    lookups: Vec<Value>,
    transactions: Vec<Value>,
    writes: Vec<Value>,
    reads: Vec<Value>,
    output: Vec<Value>,
}

impl Lists {
    fn add_telegram(&mut self, cast: &Cast, method: &str, params: &Value, refused: Option<&String>) {
        let mut entry = Map::new();
        entry.insert(method.to_owned(), Value::Object(shown_params(params)));
        if let Some(refused) = refused {
            entry.insert("refused".into(), json!(refused));
        }
        let mut entry = Value::Object(entry);
        let chat = chat_name(cast, params);
        if LOOKUPS.contains(&method) {
            if let Some(fields) = entry.get_mut(method).and_then(Value::as_object_mut) {
                fields.shift_insert(0, "chat".into(), json!(chat));
            }
            self.lookups.push(entry);
        } else if method == "answerCallbackQuery" {
            let query = params.get("callback_query_id").map(Value::to_string).unwrap_or_default();
            self.answers.push((query, entry));
        } else if let Some(chat) = chat {
            self.chats.entry(chat).or_default().push(entry);
        } else {
            self.general.push(entry);
        }
    }

    /// Labels everything in a fixed order, so that the numbers of the labels are stable.
    fn finish(mut self, title: &str, normalizer: &mut Normalizer) -> Value {
        // Reads and lookups have no order, and how often the bot repeats them is its own business.
        for list in [&mut self.lookups, &mut self.reads] {
            list.sort_by_cached_key(|value| normalizer.masked(value));
            list.dedup();
        }
        self.general.sort_by_cached_key(|value| normalizer.masked(value));
        self.answers.sort_by(|left, right| left.0.cmp(&right.0));
        self.chats.sort_keys();
        let mut out = Map::new();
        out.insert("step".into(), json!(title));
        let mut put = |name: &str, list: Vec<Value>| {
            if !list.is_empty() {
                out.insert(name.into(), list.iter().map(|item| lines(normalizer.value(item))).collect());
            }
        };
        put("presses", self.presses);
        put("transactions", self.transactions);
        for (chat, calls) in self.chats {
            put(&format!("chat {chat}"), calls);
        }
        put("button answers", self.answers.into_iter().map(|(_, entry)| entry).collect());
        put("bot", self.general);
        put("lookups", self.lookups);
        put("writes", self.writes);
        put("reads", self.reads);
        put("answers to the harness", self.output);
        Value::Object(out)
    }
}

pub fn transcript(world: &World, scenario: &Scenario, state: &Path) -> Result<Value> {
    let spans = world.recorder.steps();
    let mut names = world.names.clone();
    for (index, game) in lock(&world.chain).games.iter().enumerate() {
        names.insert(game.to_base58(), format!("game {}", index + 1));
    }
    let cast = lock(&world.telegram).cast().clone();
    let evm = world.evm.as_ref().map(lock);
    let evm = evm.map(|evm| fakes::evm::summary(&evm, &cast)).transpose()?;
    names.extend(evm.iter().flat_map(|(_, names)| names.clone()));
    let mut normalizer = Normalizer::new(names, spans.clone())?;
    for user in cast.users.values() {
        // The keys are made up, but a scanner for secrets cannot know that.
        let key = STANDARD.encode(wallet_key(user.id)?.to_keypair_bytes());
        normalizer.name_text(key, format!("{}'s private key", user.key));
    }
    let mut lists: Vec<Lists> = spans.iter().map(|_| Lists::default()).collect();
    for entry in world.recorder.entries() {
        let Some(list) = lists.get_mut(entry.step) else { continue };
        match entry.event {
            Event::Telegram { method, params, refused } => list.add_telegram(&cast, &method, &params, refused.as_ref()),
            Event::Transaction(value) => list.transactions.push(value),
            Event::Service { service, call, request, writes } => {
                let mut value = Map::new();
                value.insert(format!("{service}: {call}"), request);
                if writes { &mut list.writes } else { &mut list.reads }.push(Value::Object(value));
            }
            Event::Press(data) => list.presses.push(json!(data)),
            Event::Answer(value) => list.output.push(value),
        }
    }
    let steps: Vec<Value> =
        lists.into_iter().zip(&spans).map(|(list, span)| list.finish(&span.title, &mut normalizer)).collect();
    let mut out = json!({ "scenario": scenario.name, "title": scenario.title, "steps": steps });
    if let Some(fields) = out.as_object_mut() {
        if let Some((summary, _)) = &evm {
            fields.insert("evm".into(), normalizer.value(summary));
        }
        fields.insert("database".into(), lines(normalizer.value(&database::dump(state)?)));
    }
    Ok(out)
}
