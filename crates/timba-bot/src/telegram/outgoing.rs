//! A message on its way to Telegram: sent, or edited into an existing one.

use frankenstein::types::{
    EphemeralMessageParameters, InlineKeyboardButton, InlineKeyboardMarkup, Message, ReplyMarkup,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use timba_runtime::warn;

use super::api::Upload;
use super::{Telegram, TgError};

/// Where a message is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct MessageRef {
    pub chat_id: i64,
    pub message_id: i32,
}

impl From<&Message> for MessageRef {
    fn from(message: &Message) -> Self {
        Self { chat_id: message.chat.id, message_id: message.message_id }
    }
}

/// Media of a message, whose text is then its caption. A `String` is a file ID or a URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Media {
    Video(String),
    Photo(String),
    Animation(String),
    PhotoFile(Upload),
}

impl Media {
    fn kind(&self) -> &'static str {
        match self {
            Self::Video(_) => "video",
            Self::Photo(_) | Self::PhotoFile(_) => "photo",
            Self::Animation(_) => "animation",
        }
    }
}

/// Plain text unless made with [`Outgoing::html`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Outgoing {
    pub text: String,
    pub(super) html: bool,
    pub(super) media: Option<Media>,
    pub(super) markup: Option<ReplyMarkup>,
    pub(super) reply_to: Option<i32>,
    pub(super) standalone: bool,
    pub(super) silent: bool,
    pub(super) no_preview: bool,
    pub(super) thread: Option<i32>,
    pub(super) direct_topic: Option<i64>,
    pub(super) ephemeral: Option<EphemeralMessageParameters>,
}

impl Outgoing {
    pub fn text(text: impl Into<String>) -> Self {
        Self { text: text.into(), ..Self::default() }
    }

    pub fn html(text: impl Into<String>) -> Self {
        Self { html: true, ..Self::text(text) }
    }

    pub fn media(mut self, media: Media) -> Self {
        self.media = Some(media);
        self
    }

    pub fn photo_file(self, file: Upload) -> Self {
        self.media(Media::PhotoFile(file))
    }

    pub fn keyboard(self, keyboard: InlineKeyboardMarkup) -> Self {
        self.markup(ReplyMarkup::InlineKeyboardMarkup(keyboard))
    }

    pub fn markup(mut self, markup: ReplyMarkup) -> Self {
        self.markup = Some(markup);
        self
    }

    /// Replies to this message instead of the one that caused the update.
    pub fn reply_to(mut self, message_id: i32) -> Self {
        self.reply_to = Some(message_id);
        self
    }

    /// Replies to no message.
    pub fn standalone(mut self) -> Self {
        self.standalone = true;
        self
    }

    /// Makes no sound.
    pub fn silent(mut self) -> Self {
        self.silent = true;
        self
    }

    pub fn no_preview(mut self) -> Self {
        self.no_preview = true;
        self
    }

    /// Only this user sees the message. The press that caused it lets a bot without admin
    /// rights send it, for 15 seconds.
    pub(super) fn only_for(mut self, user_id: u64, press: Option<String>) -> Self {
        let audience = EphemeralMessageParameters::builder().receiver_user_id(user_id).maybe_callback_query_id(press);
        self.ephemeral = Some(audience.build());
        self
    }

    /// The parameters that a new message and an edited one share.
    fn content(&self, text_key: &str) -> Map<String, Value> {
        let mut fields = Map::new();
        fields.insert(text_key.into(), json!(self.text));
        if self.html {
            fields.insert("parse_mode".into(), json!("HTML"));
        }
        if self.no_preview && text_key == "text" {
            fields.insert("link_preview_options".into(), json!({ "is_disabled": true }));
        }
        if let Some(markup) = &self.markup {
            fields.insert("reply_markup".into(), json!(markup));
        }
        fields
    }
}

/// A keyboard with one button.
pub fn one_button(text: &str, data: &str) -> InlineKeyboardMarkup {
    let button = InlineKeyboardButton::builder().text(text).callback_data(data).build();
    InlineKeyboardMarkup::builder().inline_keyboard(vec![vec![button]]).build()
}

impl From<&str> for Outgoing {
    fn from(text: &str) -> Self {
        Self::text(text)
    }
}

impl From<String> for Outgoing {
    fn from(text: String) -> Self {
        Self::text(text)
    }
}

impl Telegram {
    /// Sends a message. When the message it replies to is gone, sends it without the reply.
    pub async fn send(&self, chat_id: i64, message: impl Into<Outgoing>) -> Result<Message, TgError> {
        let message = message.into();
        let (method, text_key) = match &message.media {
            None => ("sendMessage", "text"),
            Some(Media::Video(_)) => ("sendVideo", "caption"),
            Some(Media::Photo(_) | Media::PhotoFile(_)) => ("sendPhoto", "caption"),
            Some(Media::Animation(_)) => ("sendAnimation", "caption"),
        };
        let mut fields = message.content(text_key);
        fields.insert("chat_id".into(), json!(chat_id));
        let mut file = None;
        match message.media {
            Some(Media::PhotoFile(upload)) => file = Some(("photo", upload)),
            Some(ref media @ (Media::Video(ref id) | Media::Photo(ref id) | Media::Animation(ref id))) => {
                fields.insert(media.kind().into(), json!(id));
            }
            None => {}
        }
        if message.silent {
            fields.insert("disable_notification".into(), json!(true));
        }
        if let Some(thread) = message.thread {
            fields.insert("message_thread_id".into(), json!(thread));
        }
        if let Some(topic) = message.direct_topic {
            fields.insert("direct_messages_topic_id".into(), json!(topic));
        }
        if let Some(audience) = &message.ephemeral {
            fields.insert("ephemeral_message_parameters".into(), json!(audience));
        }
        let Some(reply_to) = message.reply_to else { return self.call_for_message(method, fields, file).await };
        let without_reply = fields.clone();
        fields.insert("reply_parameters".into(), json!({ "message_id": reply_to }));
        match self.call_for_message(method, fields, file.clone()).await {
            Err(error) if error.is_reply_target_missing() => self.call_for_message(method, without_reply, file).await,
            sent => sent,
        }
    }

    /// Sends a message only this user sees. Outside a button press, Telegram lets only chat admins
    /// send those. When Telegram refuses it, everyone sees the message, so the user still gets it.
    pub async fn send_ephemeral(&self, chat_id: i64, user_id: u64, message: Outgoing) -> Result<Message, TgError> {
        match self.send_secret(chat_id, user_id, message.clone()).await {
            Err(error) if error.is_refused() => {
                if !error.needs_admin() {
                    warn!("Telegram refused an ephemeral message: {}", error.description());
                }
                self.send(chat_id, message).await
            }
            sent => sent,
        }
    }

    /// Sends a message only this user sees, or none when Telegram refuses that.
    pub async fn send_secret(&self, chat_id: i64, user_id: u64, message: Outgoing) -> Result<Message, TgError> {
        self.send(chat_id, message.only_for(user_id, None)).await
    }

    /// Replaces the text and the buttons of a message.
    pub async fn edit_text(&self, at: MessageRef, message: &Outgoing) -> Result<(), TgError> {
        self.edit("editMessageText", at, message.content("text"), None).await
    }

    /// Replaces the caption and the buttons of a message with media.
    pub async fn edit_caption(&self, at: MessageRef, message: &Outgoing) -> Result<(), TgError> {
        self.edit("editMessageCaption", at, message.content("caption"), None).await
    }

    /// Replaces everything in a message, also one with only text, with media.
    pub async fn edit_media(&self, at: MessageRef, message: &Outgoing) -> Result<(), TgError> {
        let method = "editMessageMedia";
        let Some(media) = &message.media else {
            return Err(TgError::decode(method, "the message has no media to edit in"));
        };
        let (id, file) = match media {
            Media::Video(id) | Media::Photo(id) | Media::Animation(id) => (id.as_str(), None),
            Media::PhotoFile(upload) => ("attach://file", Some(("file", upload.clone()))),
        };
        let mut content = message.content("caption");
        let markup = content.remove("reply_markup");
        content.insert("type".into(), json!(media.kind()));
        content.insert("media".into(), json!(id));
        let mut fields = Map::from_iter([("media".to_string(), Value::Object(content))]);
        fields.extend(markup.map(|markup| ("reply_markup".to_string(), markup)));
        self.edit(method, at, fields, file).await
    }

    async fn edit(
        &self,
        method: &str,
        at: MessageRef,
        mut fields: Map<String, Value>,
        file: Option<(&str, Upload)>,
    ) -> Result<(), TgError> {
        fields.insert("chat_id".into(), json!(at.chat_id));
        fields.insert("message_id".into(), json!(at.message_id));
        self.call_raw(method, fields, file).await.map(drop)
    }

    /// Deletes a message.
    pub async fn delete(&self, at: MessageRef) -> Result<(), TgError> {
        let fields = Map::from_iter([
            ("chat_id".to_string(), json!(at.chat_id)),
            ("message_id".to_string(), json!(at.message_id)),
        ]);
        self.call_raw("deleteMessage", fields, None).await.map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::test_app;
    use crate::wallet::testing::child_log;

    const AT: MessageRef = MessageRef { chat_id: -100, message_id: 5 };

    #[tokio::test]
    async fn every_choice_reaches_telegram() {
        let test = test_app();
        let mut message =
            Outgoing::html("<b>hi</b>").keyboard(one_button("Go", "noop")).silent().no_preview().reply_to(3);
        (message.thread, message.direct_topic) = (Some(8), Some(9));
        test.app.tg.send(-100, message.clone().only_for(7, Some("cb1".into()))).await.unwrap();
        let markup = json!({ "inline_keyboard": [[{ "text": "Go", "callback_data": "noop" }]] });
        let sent = json!({
            "text": "<b>hi</b>", "parse_mode": "HTML", "link_preview_options": { "is_disabled": true },
            "reply_markup": markup, "chat_id": -100, "disable_notification": true, "message_thread_id": 8,
            "direct_messages_topic_id": 9, "reply_parameters": { "message_id": 3 },
            "ephemeral_message_parameters": { "receiver_user_id": 7, "callback_query_id": "cb1" },
        });
        assert_eq!(test.tg.calls("sendMessage"), [sent]);
        for (media, method, key) in [
            (Media::Video("v".into()), "sendVideo", "video"),
            (Media::Photo("p".into()), "sendPhoto", "photo"),
            (Media::Animation("a".into()), "sendAnimation", "animation"),
        ] {
            test.app.tg.send(-100, Outgoing::text("cap").no_preview().media(media)).await.unwrap();
            assert_eq!(test.tg.calls(method), [json!({ "caption": "cap", "chat_id": -100, key: key[..1] })]);
        }
    }

    #[tokio::test]
    async fn a_missing_reply_target_does_not_stop_a_message() {
        let test = test_app();
        test.tg.refuse("sendMessage", 400, "Bad Request: message to be replied not found");
        test.app.tg.send(5, Outgoing::text("hi").reply_to(3)).await.unwrap();
        let calls = test.tg.calls("sendMessage");
        assert_eq!(calls[0]["reply_parameters"], json!({ "message_id": 3 }));
        assert_eq!(calls[1], json!({ "chat_id": 5, "text": "hi" }));
        test.tg.refuse("sendMessage", 400, "Bad Request: chat not found");
        assert!(test.app.tg.send(5, Outgoing::text("hi").reply_to(3)).await.is_err());
        assert_eq!(test.tg.calls("sendMessage").len(), 3);
    }

    #[tokio::test]
    async fn a_refused_ephemeral_message_becomes_a_public_one() {
        let test = test_app();
        test.app.tg.send_ephemeral(-100, 7, "hi".into()).await.unwrap();
        assert_eq!(test.tg.calls("sendMessage").len(), 1);
        test.tg.refuse("sendMessage", 400, "Bad Request: BOT_NOT_ADMIN");
        test.app.tg.send_ephemeral(-100, 7, "hi".into()).await.unwrap();
        let calls = test.tg.calls("sendMessage");
        assert_eq!(calls[1]["ephemeral_message_parameters"], json!({ "receiver_user_id": 7 }));
        assert_eq!(calls[2], json!({ "text": "hi", "chat_id": -100 }));
        test.tg.refuse("sendMessage", 429, "Too Many Requests");
        assert!(test.app.tg.send_ephemeral(-100, 7, "hi".into()).await.is_err());
        assert_eq!(test.tg.calls("sendMessage").len(), 4);
    }

    #[tokio::test]
    async fn only_an_unexpected_refusal_of_an_ephemeral_message_is_logged() {
        let test = "telegram::outgoing::tests::only_an_unexpected_refusal_of_an_ephemeral_message_is_logged";
        let Some(log) = child_log(test, tempfile::tempdir().unwrap().path(), &[]) else {
            let test = test_app();
            for description in ["Bad Request: BOT_NOT_ADMIN", "Bad Request: other"] {
                test.tg.refuse("sendMessage", 400, description);
                test.app.tg.send_ephemeral(-100, 7, "hi".into()).await.unwrap();
            }
            return;
        };
        assert_eq!(log.matches("refused an ephemeral message").count(), 1, "{log}");
        assert!(log.contains("refused an ephemeral message: Bad Request: other"), "{log}");
    }

    #[tokio::test]
    async fn edits_name_their_message() {
        let test = test_app();
        let message = Outgoing::html("new").no_preview().keyboard(one_button("Go", "noop"));
        let markup = json!({ "inline_keyboard": [[{ "text": "Go", "callback_data": "noop" }]] });
        test.app.tg.edit_text(AT, &message).await.unwrap();
        test.app.tg.edit_caption(AT, &message).await.unwrap();
        test.app.tg.edit_media(AT, &message.clone().media(Media::Video("v".into()))).await.unwrap();
        test.app.tg.delete(AT).await.unwrap();
        let text = json!({
            "text": "new", "parse_mode": "HTML", "link_preview_options": { "is_disabled": true },
            "reply_markup": markup, "chat_id": -100, "message_id": 5,
        });
        let caption = json!({
            "caption": "new", "parse_mode": "HTML", "reply_markup": markup, "chat_id": -100, "message_id": 5,
        });
        let media = json!({
            "media": { "caption": "new", "parse_mode": "HTML", "type": "video", "media": "v" },
            "reply_markup": markup, "chat_id": -100, "message_id": 5,
        });
        assert_eq!(test.tg.calls("editMessageText"), [text]);
        assert_eq!(test.tg.calls("editMessageCaption"), [caption]);
        assert_eq!(test.tg.calls("editMessageMedia"), [media]);
        assert_eq!(test.tg.calls("deleteMessage"), [json!({ "chat_id": -100, "message_id": 5 })]);
        assert!(test.app.tg.edit_media(AT, &message).await.is_err(), "no media");
        assert_eq!(Outgoing::from("a"), Outgoing::from("a".to_string()));
    }

    #[tokio::test(start_paused = true)]
    async fn a_deletion_gives_up_in_a_long_outage() {
        let test = test_app();
        (0..5).for_each(|_| test.tg.refuse("deleteMessage", 502, "Bad Gateway"));
        let start = tokio::time::Instant::now();
        assert!(test.app.tg.delete(AT).await.unwrap_err().is_outage());
        assert_eq!((test.tg.calls("deleteMessage").len(), start.elapsed().as_secs()), (4, 3 + 6 + 12));
        test.app.tg.delete(AT).await.unwrap();
        assert_eq!(test.tg.calls("deleteMessage")[5], json!({ "chat_id": -100, "message_id": 5 }));
    }

    #[tokio::test]
    async fn an_edit_can_upload_a_photo() {
        let test = test_app();
        let upload = Upload { name: "code.png".into(), bytes: vec![1, 2] };
        test.app.tg.edit_media(AT, &Outgoing::text("scan").photo_file(upload.clone())).await.unwrap();
        let media = json!({ "caption": "scan", "type": "photo", "media": "attach://file" });
        assert_eq!(test.tg.calls("editMessageMedia"), [json!({ "media": media, "chat_id": -100, "message_id": 5 })]);
        assert_eq!(*test.tg.uploads.lock().unwrap(), [("file".to_string(), upload)]);
    }
}
