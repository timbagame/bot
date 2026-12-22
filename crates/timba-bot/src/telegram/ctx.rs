//! One update, with the replies a handler sends for it.

use std::sync::Arc;

use frankenstein::methods::{AnswerCallbackQueryParams, EditMessageTextParams, SendMessageParams};
use frankenstein::types::{
    CallbackQuery, Chat, ChatType, EphemeralMessageParameters, InlineKeyboardMarkup, LinkPreviewOptions,
    MaybeInaccessibleMessage, Message, ReplyMarkup, ReplyParameters, User,
};
use frankenstein::updates::{Update, UpdateContent};
use frankenstein::{AsyncTelegramApi, ParseMode};

use super::api::TgError;
use crate::app::App;

/// Handle on one incoming update. Cheap to clone into a task.
#[derive(Clone)]
pub struct Ctx {
    pub app: Arc<App>,
    pub update: Arc<Update>,
}

/// A text message to send. Plain text unless made with [`Outgoing::html`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Outgoing {
    pub text: String,
    pub html: bool,
    pub markup: Option<ReplyMarkup>,
    pub reply_to: Option<i32>,
    pub no_preview: bool,
    /// Only this user sees the message.
    pub only_for: Option<u64>,
}

impl Outgoing {
    pub fn text(text: impl Into<String>) -> Self {
        Self { text: text.into(), ..Self::default() }
    }

    pub fn html(text: impl Into<String>) -> Self {
        Self { text: text.into(), html: true, ..Self::default() }
    }

    pub fn keyboard(self, keyboard: InlineKeyboardMarkup) -> Self {
        self.markup(ReplyMarkup::InlineKeyboardMarkup(keyboard))
    }

    pub fn markup(mut self, markup: ReplyMarkup) -> Self {
        self.markup = Some(markup);
        self
    }

    pub fn reply_to(mut self, message_id: i32) -> Self {
        self.reply_to = Some(message_id);
        self
    }

    pub fn no_preview(mut self) -> Self {
        self.no_preview = true;
        self
    }

    pub fn only_for(mut self, user_id: u64) -> Self {
        self.only_for = Some(user_id);
        self
    }

    fn params(&self, chat_id: i64) -> SendMessageParams {
        SendMessageParams::builder()
            .chat_id(chat_id)
            .text(self.text.clone())
            .maybe_parse_mode(self.html.then_some(ParseMode::Html))
            .maybe_reply_markup(self.markup.clone())
            .maybe_reply_parameters(self.reply_to.map(|id| ReplyParameters::builder().message_id(id).build()))
            .maybe_link_preview_options(
                self.no_preview.then(|| LinkPreviewOptions::builder().is_disabled(true).build()),
            )
            .maybe_ephemeral_message_parameters(
                self.only_for.map(|id| EphemeralMessageParameters::builder().receiver_user_id(id).build()),
            )
            .build()
    }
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

impl Ctx {
    pub fn new(app: Arc<App>, update: Update) -> Self {
        Self { app, update: Arc::new(update) }
    }

    /// The new message of this update. For the message under a button, see [`Ctx::menu_message`].
    pub fn message(&self) -> Option<&Message> {
        match &self.update.content {
            UpdateContent::Message(message) => Some(message),
            _ => None,
        }
    }

    pub fn callback(&self) -> Option<&CallbackQuery> {
        match &self.update.content {
            UpdateContent::CallbackQuery(callback) => Some(callback),
            _ => None,
        }
    }

    pub fn callback_data(&self) -> Option<&str> {
        self.callback()?.data.as_deref()
    }

    /// The message whose button was pressed, unless Telegram no longer gives access to it.
    pub fn menu_message(&self) -> Option<&Message> {
        match self.callback()?.message.as_ref()? {
            MaybeInaccessibleMessage::Message(message) => Some(message),
            MaybeInaccessibleMessage::InaccessibleMessage(_) => None,
        }
    }

    pub fn from(&self) -> Option<&User> {
        match &self.update.content {
            UpdateContent::Message(message) => message.from.as_deref(),
            UpdateContent::CallbackQuery(callback) => Some(&callback.from),
            _ => None,
        }
    }

    pub fn user_id(&self) -> Option<u64> {
        self.from().map(|user| user.id)
    }

    pub fn chat(&self) -> Option<&Chat> {
        match &self.update.content {
            UpdateContent::Message(message) => Some(&message.chat),
            UpdateContent::CallbackQuery(callback) => match callback.message.as_ref()? {
                MaybeInaccessibleMessage::Message(message) => Some(&message.chat),
                MaybeInaccessibleMessage::InaccessibleMessage(message) => Some(&message.chat),
            },
            _ => None,
        }
    }

    pub fn chat_id(&self) -> Option<i64> {
        self.chat().map(|chat| chat.id)
    }

    pub fn is_private(&self) -> bool {
        self.chat().is_some_and(|chat| chat.type_field == ChatType::Private)
    }

    pub fn is_group(&self) -> bool {
        self.chat().is_some_and(|chat| matches!(chat.type_field, ChatType::Group | ChatType::Supergroup))
    }

    /// The message this update is about: the new one, or the one under the pressed button.
    pub fn message_id(&self) -> Option<i32> {
        match &self.update.content {
            UpdateContent::Message(message) => Some(message.message_id),
            UpdateContent::CallbackQuery(callback) => match callback.message.as_ref()? {
                MaybeInaccessibleMessage::Message(message) => Some(message.message_id),
                MaybeInaccessibleMessage::InaccessibleMessage(message) => Some(message.message_id),
            },
            _ => None,
        }
    }

    /// Sends a message to the chat of this update, as a reply to its message unless the
    /// message names another one.
    pub async fn reply(&self, message: impl Into<Outgoing>) -> Result<Message, TgError> {
        let mut message = message.into();
        message.reply_to = message.reply_to.or_else(|| self.message_id());
        let chat_id = self
            .chat_id()
            .ok_or_else(|| TgError::Decode { method: "sendMessage".into(), reason: "the update has no chat".into() })?;
        self.app.tg.send(chat_id, message).await
    }

    /// Changes the text and buttons of the message whose button was pressed.
    pub async fn edit(&self, message: impl Into<Outgoing>) -> Result<(), TgError> {
        let message = message.into();
        let keyboard = match message.markup {
            Some(ReplyMarkup::InlineKeyboardMarkup(keyboard)) => Some(keyboard),
            _ => None,
        };
        let inline_id = self.callback().and_then(|callback| callback.inline_message_id.clone());
        let in_chat = inline_id.is_none();
        let params = EditMessageTextParams::builder()
            .maybe_chat_id(self.chat_id().filter(|_| in_chat))
            .maybe_message_id(self.message_id().filter(|_| in_chat))
            .maybe_inline_message_id(inline_id)
            .text(message.text)
            .maybe_parse_mode(message.html.then_some(ParseMode::Html))
            .maybe_link_preview_options(
                message.no_preview.then(|| LinkPreviewOptions::builder().is_disabled(true).build()),
            )
            .maybe_reply_markup(keyboard)
            .build();
        self.app.tg.edit_message_text(&params).await.map(|_| ())
    }

    /// Answers the button press. Telegram accepts one answer for each press.
    pub async fn answer(&self, text: Option<&str>, alert: bool) -> Result<(), TgError> {
        let Some(callback) = self.callback() else { return Ok(()) };
        let params = AnswerCallbackQueryParams::builder()
            .callback_query_id(callback.id.clone())
            .maybe_text(text.filter(|text| !text.is_empty()).map(str::to_string))
            .maybe_show_alert(alert.then_some(true))
            .build();
        self.app.tg.answer_callback_query(&params).await.map(|_| ())
    }
}

impl super::Telegram {
    /// Sends a message. When the message it replies to is gone, sends it without the reply.
    pub async fn send(&self, chat_id: i64, message: impl Into<Outgoing>) -> Result<Message, TgError> {
        let mut message = message.into();
        let sent = self.send_message(&message.params(chat_id)).await;
        let sent = match sent {
            Err(error) if message.reply_to.is_some() && error.mentions(&["message to be replied not found"]) => {
                message.reply_to = None;
                self.send_message(&message.params(chat_id)).await
            }
            sent => sent,
        };
        sent.map(|answer| answer.result)
    }
}
