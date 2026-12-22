//! The Bot API: chats, messages, buttons and the update queue.

use std::collections::{BTreeMap, HashMap, VecDeque};

use anyhow::{bail, Context, Result};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::html::visible_text;
use crate::cast::{Cast, Group, User};

pub const BOT_ID: i64 = 700_000_000;
pub const BOT_USERNAME: &str = "timba_parity_bot";
/// Made up. It has the shape of a real token and works nowhere.
pub const TOKEN: &str = "700000000:PARITY-made-up-token-for-the-fake-bot";
const TEXT_LIMIT: usize = 4096;
const CAPTION_LIMIT: usize = 1024;
const MEDIA: &[(&str, &str)] =
    &[("sendPhoto", "photo"), ("sendVideo", "video"), ("sendAnimation", "animation"), ("sendDocument", "document")];

#[derive(Debug, Clone)]
struct Message {
    json: Value,
    from_bot: bool,
    /// The bot asked a question that Telegram shows as a reply box.
    asks: bool,
    /// The id of the button that lets a person pick a group.
    group_request: Option<i64>,
    /// Text with markup as the bot sent it, to detect an edit that changes nothing.
    source: (Value, Value),
}

impl Message {
    fn shows(&self, text: &str) -> bool {
        let content = |field| self.json.get(field).and_then(Value::as_str).unwrap_or_default();
        content("text").contains(text) || content("caption").contains(text)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Refused {
    pub code: u16,
    pub text: String,
}

fn refuse(text: impl Into<String>) -> Refused {
    Refused { code: 400, text: text.into() }
}

pub struct Telegram {
    cast: Cast,
    queue: VecDeque<Value>,
    next_update: i64,
    chats: HashMap<i64, BTreeMap<i64, Message>>,
    callbacks: u64,
}

pub fn bot_user() -> Value {
    json!({ "id": BOT_ID, "is_bot": true, "first_name": "Timba Parity", "username": BOT_USERNAME })
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

impl Telegram {
    pub fn new(cast: Cast) -> Self {
        Self { cast, queue: VecDeque::new(), next_update: 1000, chats: HashMap::new(), callbacks: 0 }
    }

    pub fn cast(&self) -> &Cast {
        &self.cast
    }

    fn chat_json(&self, id: i64) -> Option<Value> {
        if let Some(user) = self.cast.user_by_id(id) {
            let mut chat = user.json();
            let fields = chat.as_object_mut()?;
            fields.remove("is_bot");
            fields.remove("language_code");
            fields.insert("type".into(), json!("private"));
            return Some(chat);
        }
        self.cast.group_by_id(id).map(Group::json)
    }

    // Updates that people send.

    pub fn push_update(&mut self, kind: &str, body: Value) -> Value {
        let mut update = Map::new();
        update.insert("update_id".into(), json!(self.next_update));
        update.insert(kind.to_owned(), body);
        self.next_update += 1;
        let update = Value::Object(update);
        self.queue.push_back(update.clone());
        update
    }

    /// Delivers an update again, with the same id, as Telegram does after a lost answer.
    pub fn push_again(&mut self, update: Value) {
        self.queue.push_back(update);
    }

    pub fn push_raw(&mut self, mut update: Value) {
        if let Some(fields) = update.as_object_mut() {
            fields.entry("update_id").or_insert(json!(self.next_update));
        }
        self.queue.push_back(update);
        self.next_update += 1;
    }

    fn next_message_id(&self, chat: i64) -> i64 {
        self.chats.get(&chat).and_then(|messages| messages.keys().next_back()).copied().unwrap_or(0) + 1
    }

    /// Marks commands and mentions. `@[ana]` mentions a person without using a username.
    fn entities(&self, text: &str) -> Result<(String, Vec<Value>)> {
        let mut plain = String::new();
        let mut entities = Vec::new();
        for (index, word) in text.split_inclusive([' ', '\n']).enumerate() {
            let token = word.trim_end();
            let offset = utf16_len(&plain);
            if index == 0 && token.starts_with('/') && token.len() > 1 {
                entities.push(json!({ "type": "bot_command", "offset": offset, "length": utf16_len(token) }));
            } else if let Some(name) = token.strip_prefix("@[").and_then(|name| name.strip_suffix(']')) {
                let user = self.cast.user(name)?;
                entities.push(json!({
                    "type": "text_mention", "offset": offset, "length": utf16_len(&user.first_name), "user": user.json(),
                }));
                plain.push_str(&user.first_name);
                plain.push_str(word.get(token.len()..).unwrap_or_default());
                continue;
            } else if token.len() > 1 && token.starts_with('@') {
                entities.push(json!({ "type": "mention", "offset": offset, "length": utf16_len(token) }));
            }
            plain.push_str(word);
        }
        Ok((plain, entities))
    }

    /// Stores a message of a person and returns its JSON. The caller puts it in the queue.
    pub fn user_message(
        &mut self,
        from: &User,
        chat: i64,
        text: &str,
        media: Option<(&str, &str)>,
        reply_to: Option<i64>,
        now: u64,
    ) -> Result<Value> {
        let id = self.next_message_id(chat);
        let (plain, entities) = self.entities(text)?;
        let mut message = json!({
            "message_id": id, "from": from.json(), "chat": self.chat_json(chat).context("unknown chat")?, "date": now,
        });
        let fields = message.as_object_mut().context("message is not an object")?;
        let (text_field, entity_field) =
            if media.is_some() { ("caption", "caption_entities") } else { ("text", "entities") };
        if media.is_none() || !plain.is_empty() {
            fields.insert(text_field.into(), json!(plain));
        }
        if !entities.is_empty() {
            fields.insert(entity_field.into(), json!(entities));
        }
        if let Some((kind, file_id)) = media {
            fields.extend(media_fields(kind, file_id));
        }
        if let Some(target) = reply_to {
            let mut target = self.message(chat, target).context("message to reply to is gone")?.json.clone();
            if let Some(target) = target.as_object_mut() {
                target.remove("reply_to_message");
            }
            fields.insert("reply_to_message".into(), target);
        }
        self.store(
            chat,
            id,
            Message {
                json: message.clone(),
                from_bot: false,
                asks: false,
                group_request: None,
                source: Default::default(),
            },
        );
        Ok(message)
    }

    pub fn callback(&mut self, from: &User, chat: i64, message: i64, data: &str) -> Result<Value> {
        self.callbacks += 1;
        let message = &self.message(chat, message).context("message with the button is gone")?.json;
        Ok(json!({
            "id": format!("{}", 9_000_000_000_000_000_000u64 + self.callbacks),
            "from": from.json(),
            "message": message,
            "chat_instance": format!("{}", chat.unsigned_abs()),
            "data": data,
        }))
    }

    fn store(&mut self, chat: i64, id: i64, message: Message) {
        self.chats.entry(chat).or_default().insert(id, message);
    }

    /// A deleted message is stored as null.
    fn message(&self, chat: i64, id: i64) -> Option<&Message> {
        self.chats.get(&chat)?.get(&id).filter(|message| !message.json.is_null())
    }

    /// The newest message of the bot in a chat that passes the check.
    fn newest(&self, chat: i64, check: impl Fn(&Message) -> bool) -> Option<(i64, &Message)> {
        let messages = self.chats.get(&chat)?;
        messages
            .iter()
            .rev()
            .find(|(_, message)| message.from_bot && check(message))
            .map(|(id, message)| (*id, message))
    }

    /// The newest message that asks for an answer, with a reply box or in words.
    pub fn newest_question(&self, chat: i64) -> Option<i64> {
        self.newest(chat, |message| message.asks || message.shows("Reply to this message")).map(|(id, _)| id)
    }

    /// The id of the newest button that asks a person to pick a group.
    pub fn newest_group_request(&self, chat: i64) -> Option<i64> {
        self.chats.get(&chat)?.values().rev().find_map(|message| message.group_request)
    }

    /// The newest message that shows this text. People reply to messages of the bot and of each other.
    pub fn newest_with_text(&self, chat: i64, text: &str) -> Option<i64> {
        let messages = self.chats.get(&chat)?;
        messages.iter().rev().find(|(_, message)| message.shows(text)).map(|(id, _)| *id)
    }

    /// Finds a button by its label, or by the start of its data after `data:`.
    pub fn button(&self, chat: i64, wanted: &str) -> Result<(i64, String)> {
        let matches = |button: &Value| {
            let field = |name| button.get(name).and_then(Value::as_str).unwrap_or_default();
            match wanted.strip_prefix("data:") {
                Some(prefix) => field("callback_data").starts_with(prefix),
                None => field("text").contains(wanted),
            }
        };
        let buttons = |message: &Message| -> Vec<Value> {
            let rows = message.json.pointer("/reply_markup/inline_keyboard").and_then(Value::as_array);
            rows.into_iter().flatten().filter_map(Value::as_array).flatten().cloned().collect()
        };
        let found = self.newest(chat, |message| buttons(message).iter().any(matches));
        let Some((id, message)) = found else {
            let last = self.newest(chat, |message| !buttons(message).is_empty());
            let labels = last.map(|(_, message)| {
                let show = |button: &Value| format!("{} [{}]", button["text"], button["callback_data"]);
                buttons(message).iter().map(show).collect::<Vec<_>>().join(", ")
            });
            bail!("no button {wanted:?}. The newest buttons are: {}", labels.unwrap_or_else(|| "none".into()));
        };
        let button = buttons(message).into_iter().find(matches).unwrap_or_default();
        let data = button.get("callback_data").and_then(Value::as_str).context("the button is a link")?;
        Ok((id, data.to_owned()))
    }

    // Methods that the bot calls.

    /// Updates from this offset on. Older ones count as received.
    pub fn updates(&mut self, offset: i64, limit: usize) -> Vec<Value> {
        let id = |update: &Value| update.get("update_id").and_then(Value::as_i64).unwrap_or(i64::MAX);
        self.queue.retain(|update| id(update) >= offset);
        self.queue.iter().take(limit).cloned().collect()
    }

    pub fn call(&mut self, method: &str, params: &Map<String, Value>, now: u64) -> Option<Result<Value, Refused>> {
        Some(match method {
            "getMe" => {
                let mut me = bot_user();
                if let Some(fields) = me.as_object_mut() {
                    fields.insert("can_join_groups".into(), json!(true));
                    fields.insert("can_read_all_group_messages".into(), json!(false));
                    fields.insert("supports_inline_queries".into(), json!(false));
                    fields.insert("can_connect_to_business".into(), json!(false));
                    fields.insert("has_main_web_app".into(), json!(false));
                }
                Ok(me)
            }
            "deleteWebhook" | "setMyCommands" | "deleteMyCommands" | "sendChatAction" | "setMessageReaction"
            | "pinChatMessage" | "unpinChatMessage" | "logOut" | "close" => Ok(json!(true)),
            "sendMessage" => self.send(params, None, now),
            "sendPhoto" | "sendVideo" | "sendAnimation" | "sendDocument" => {
                let kind = MEDIA.iter().find(|(name, _)| *name == method).map(|(_, kind)| *kind);
                self.send(params, kind, now)
            }
            "editMessageText" | "editMessageCaption" | "editMessageReplyMarkup" | "editMessageMedia" => {
                self.edit(method, params, now)
            }
            "deleteMessage" => self.delete(params),
            "answerCallbackQuery" => Ok(json!(true)),
            "getChat" => {
                let id = params.get("chat_id").and_then(Value::as_i64).unwrap_or(0);
                self.chat_json(id).ok_or_else(|| refuse("Bad Request: chat not found"))
            }
            "getChatMember" => self.member(params),
            "getChatAdministrators" => {
                let id = params.get("chat_id").and_then(Value::as_i64).unwrap_or(0);
                match self.cast.group_by_id(id) {
                    Some(group) => Ok(group
                        .admins
                        .iter()
                        .filter_map(|name| self.cast.user(name).ok())
                        .map(|user| json!({ "status": "administrator", "user": user.json() }))
                        .collect()),
                    None => Err(refuse("Bad Request: there are no administrators in the private chat")),
                }
            }
            "savePreparedInlineMessage" => Ok(json!({ "id": "prepared-1", "expiration_date": now + 3600 })),
            _ => return None,
        })
    }

    fn member(&self, params: &Map<String, Value>) -> Result<Value, Refused> {
        let id = |name: &str| params.get(name).and_then(Value::as_i64).unwrap_or(0);
        let user =
            self.cast.user_by_id(id("user_id")).ok_or_else(|| refuse("Bad Request: invalid user_id specified"))?;
        let Some(group) = self.cast.group_by_id(id("chat_id")) else {
            // A private chat has two members.
            return if id("chat_id") == user.id {
                Ok(json!({ "status": "member", "user": user.json() }))
            } else {
                Err(refuse("Bad Request: chat not found"))
            };
        };
        let status = if group.owner == user.key {
            "creator"
        } else if group.admins.contains(&user.key) {
            "administrator"
        } else if group.members.contains(&user.key) {
            "member"
        } else {
            "left"
        };
        Ok(json!({ "status": status, "user": user.json(), "is_anonymous": false }))
    }

    fn check_chat(&self, params: &Map<String, Value>) -> Result<(i64, Value), Refused> {
        let raw = params.get("chat_id").cloned().unwrap_or_default();
        let id = raw.as_i64().or_else(|| raw.as_str().and_then(|text| text.parse().ok())).unwrap_or(0);
        if self.cast.user_by_id(id).is_some_and(|user| user.blocked) {
            return Err(Refused { code: 403, text: "Forbidden: bot was blocked by the user".into() });
        }
        if self.cast.group_by_id(id).is_some_and(|group| group.left) {
            return Err(Refused { code: 403, text: "Forbidden: bot was kicked from the supergroup chat".into() });
        }
        let chat = self.chat_json(id).ok_or_else(|| refuse("Bad Request: chat not found"))?;
        Ok((id, chat))
    }

    fn check_text(&self, params: &Map<String, Value>, field: &str, limit: usize) -> Result<Option<String>, Refused> {
        let Some(text) = params.get(field).and_then(Value::as_str) else { return Ok(None) };
        let html =
            params.get("parse_mode").and_then(Value::as_str).is_some_and(|mode| mode.eq_ignore_ascii_case("html"));
        let visible = if html { visible_text(text).map_err(refuse)? } else { text.to_owned() };
        if utf16_len(visible.trim()) > limit {
            return Err(refuse(if field == "text" {
                "Bad Request: message is too long"
            } else {
                "Bad Request: message caption is too long"
            }));
        }
        Ok(Some(visible))
    }

    fn check_markup(&self, params: &Map<String, Value>) -> Result<Option<Value>, Refused> {
        let Some(markup) = params.get("reply_markup") else { return Ok(None) };
        let rows = markup.get("inline_keyboard").and_then(Value::as_array);
        for button in rows.into_iter().flatten().filter_map(Value::as_array).flatten() {
            let data = button.get("callback_data").and_then(Value::as_str);
            if data.is_some_and(|data| data.is_empty() || data.len() > 64) {
                return Err(refuse("Bad Request: BUTTON_DATA_INVALID"));
            }
            if button.get("text").and_then(Value::as_str).is_none_or(str::is_empty) {
                return Err(refuse("Bad Request: can't parse inline keyboard button: Text buttons are unallowed in the inline keyboard"));
            }
        }
        Ok(Some(markup.clone()))
    }

    fn send(&mut self, params: &Map<String, Value>, media: Option<&str>, now: u64) -> Result<Value, Refused> {
        let (chat, chat_json) = self.check_chat(params)?;
        let (field, limit) = if media.is_some() { ("caption", CAPTION_LIMIT) } else { ("text", TEXT_LIMIT) };
        let text = self.check_text(params, field, limit)?;
        if media.is_none() && text.as_deref().is_none_or(|text| text.trim().is_empty()) {
            return Err(refuse("Bad Request: message text is empty"));
        }
        let markup = self.check_markup(params)?;
        let id = self.next_message_id(chat);
        let mut message = json!({ "message_id": id, "from": bot_user(), "chat": chat_json, "date": now });
        let fields = message.as_object_mut().ok_or_else(|| refuse("Internal Server Error"))?;
        if let Some(text) = text {
            fields.insert(field.into(), json!(text));
        }
        if let Some(kind) = media {
            let file =
                params.get(kind).ok_or_else(|| refuse(format!("Bad Request: there is no {kind} in the request")))?;
            fields.extend(media_fields(kind, &file_id(file)));
        }
        let target = params.get("reply_parameters").and_then(|reply| reply.get("message_id"));
        let target = target.or_else(|| params.get("reply_to_message_id")).and_then(Value::as_i64);
        if let Some(target) = target {
            let optional = [params.get("reply_parameters"), Some(&json!(params))]
                .into_iter()
                .flatten()
                .any(|options| options.get("allow_sending_without_reply") == Some(&json!(true)));
            match self.message(chat, target) {
                Some(original) => {
                    let mut original = original.json.clone();
                    if let Some(original) = original.as_object_mut() {
                        original.remove("reply_to_message");
                    }
                    fields.insert("reply_to_message".into(), original);
                }
                None if optional => {}
                None => return Err(refuse("Bad Request: message to be replied not found")),
            }
        }
        let request = "/keyboard/0/0/request_chat/request_id";
        let group_request = markup.as_ref().and_then(|markup| markup.pointer(request)?.as_i64());
        let asks = markup.as_ref().is_some_and(|markup| markup.get("force_reply") == Some(&json!(true)));
        if let Some(markup) = markup.clone().filter(|markup| markup.get("inline_keyboard").is_some()) {
            fields.insert("reply_markup".into(), markup);
        }
        let source = (params.get(field).cloned().unwrap_or_default(), inline_markup(markup));
        self.store(chat, id, Message { json: message.clone(), from_bot: true, asks, group_request, source });
        Ok(message)
    }

    fn edit(&mut self, method: &str, params: &Map<String, Value>, now: u64) -> Result<Value, Refused> {
        let (chat, _) = self.check_chat(params)?;
        let id = params.get("message_id").and_then(Value::as_i64).unwrap_or(0);
        let markup = inline_markup(self.check_markup(params)?);
        let current = self.message(chat, id).filter(|message| message.from_bot).cloned();
        let mut message = current.ok_or_else(|| refuse("Bad Request: message to edit not found"))?;
        let has_text = message.json.get("text").is_some();
        let mut content = message.source.0.clone();
        let mut new_fields = Map::new();
        match method {
            "editMessageText" => {
                if !has_text {
                    return Err(refuse("Bad Request: there is no text in the message to edit"));
                }
                let text = self.check_text(params, "text", TEXT_LIMIT)?;
                let text = text.filter(|text| !text.trim().is_empty());
                new_fields
                    .insert("text".into(), json!(text.ok_or_else(|| refuse("Bad Request: message text is empty"))?));
                content = params.get("text").cloned().unwrap_or_default();
            }
            "editMessageCaption" => {
                if has_text {
                    return Err(refuse("Bad Request: there is no caption in the message to edit"));
                }
                let caption = self.check_text(params, "caption", CAPTION_LIMIT)?;
                new_fields.insert("caption".into(), json!(caption.unwrap_or_default()));
                content = params.get("caption").cloned().unwrap_or_default();
            }
            "editMessageMedia" => {
                let media = params.get("media").and_then(Value::as_object).cloned().unwrap_or_default();
                let kind = media.get("type").and_then(Value::as_str).unwrap_or("photo").to_owned();
                let caption = self.check_text(&media, "caption", CAPTION_LIMIT)?;
                new_fields.extend(media_fields(&kind, &file_id(media.get("media").unwrap_or(&Value::Null))));
                new_fields.insert("caption".into(), json!(caption.unwrap_or_default()));
                content = json!(media);
                if let Some(fields) = message.json.as_object_mut() {
                    for field in ["text", "photo", "video", "animation", "document"] {
                        fields.remove(field);
                    }
                }
            }
            _ => {}
        }
        let source = (content, markup.clone());
        if source == message.source {
            return Err(refuse("Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message"));
        }
        message.source = source;
        let fields = message.json.as_object_mut().ok_or_else(|| refuse("Internal Server Error"))?;
        fields.extend(new_fields);
        fields.insert("edit_date".into(), json!(now));
        if markup.is_null() {
            fields.remove("reply_markup");
        } else {
            fields.insert("reply_markup".into(), markup);
        }
        let json = message.json.clone();
        self.store(chat, id, message);
        Ok(json)
    }

    fn delete(&mut self, params: &Map<String, Value>) -> Result<Value, Refused> {
        let (chat, _) = self.check_chat(params)?;
        let id = params.get("message_id").and_then(Value::as_i64).unwrap_or(0);
        match self.chats.get_mut(&chat).and_then(|messages| messages.get_mut(&id)) {
            Some(message) if !message.json.is_null() => {
                // The id stays used: Telegram never gives it to another message.
                message.json = Value::Null;
                message.asks = false;
                Ok(json!(true))
            }
            _ => Err(refuse("Bad Request: message to delete not found")),
        }
    }
}

fn inline_markup(markup: Option<Value>) -> Value {
    let has_buttons =
        |markup: &Value| markup.get("inline_keyboard").and_then(Value::as_array).is_some_and(|rows| !rows.is_empty());
    markup.filter(has_buttons).unwrap_or_default()
}

/// A stable file id for an upload, or the id that the bot sent.
fn file_id(file: &Value) -> String {
    match file {
        Value::String(id) => id.clone(),
        other => {
            let hash = other.get("sha256").and_then(Value::as_str).map(str::to_owned);
            let hash = hash.unwrap_or_else(|| hex::encode(Sha256::digest(other.to_string())));
            format!("file-{}", hash.get(..12).unwrap_or_default())
        }
    }
}

fn media_fields(kind: &str, file_id: &str) -> Map<String, Value> {
    let file = json!({
        "file_id": file_id, "file_unique_id": format!("u-{file_id}"), "file_size": 1000, "width": 320, "height": 320,
        "duration": 3,
    });
    let mut out = Map::new();
    if kind == "photo" {
        out.insert(kind.into(), json!([file]));
    } else {
        if kind == "animation" {
            // Telegram also fills `document` for an animation.
            out.insert("document".into(), file.clone());
        }
        out.insert(kind.into(), file);
    }
    out
}
