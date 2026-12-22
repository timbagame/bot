//! One update, with the replies a handler sends for it.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use frankenstein::types::{CallbackQuery, Chat, ChatType, MaybeInaccessibleMessage, Message, User};
use frankenstein::updates::{Update, UpdateContent};
use tokio::sync::watch;
use tokio::time::Instant;

use super::api::OFFICIAL_API_ROOT;
use super::outgoing::{MessageRef, Outgoing};
use super::{is_shared_account, Telegram, TgError};
use crate::app::App;
use crate::error::UserError;

/// How long a command or a press waits for the earlier ones of the same person. What comes after the
/// slowest work still runs: a swap can take a little more than three minutes, and its messages can
/// wait one more for Telegram. A test in `handlers/swaps/execute.rs` measures it.
pub const LINE_LIMIT: Duration = Duration::from_secs(300);
const MISSING_IDENTITY: &str = "❌ Telegram did not say who you are. Write as yourself, not as a group or a channel, or open a direct chat with the bot.";

/// The person who wrote a message. One in the name of a group or a channel has none.
pub fn author(message: &Message) -> Option<&User> {
    message.from.as_deref().filter(|user| message.sender_chat.is_none() && !is_shared_account(user.id))
}

/// The message that this one answers. In a forum, one that answers nothing names the start of its
/// topic, which is not what its author means.
pub fn answered(message: &Message) -> Option<&Message> {
    message.reply_to_message.as_deref().filter(|answered| answered.forum_topic_created.is_none())
}

/// Handle on one incoming update. Cheap to clone into a task.
#[derive(Clone)]
pub struct Ctx {
    pub app: Arc<App>,
    pub update: Arc<Update>,
    /// When the update arrived, in milliseconds. It can wait for earlier updates after that.
    pub received_at: i64,
    /// The same moment, to measure how long it waited.
    arrived: Instant,
    pub(super) tg: Telegram,
    /// Whether the button press was answered. Telegram shows only the first answer.
    pub(super) answered: Arc<AtomicBool>,
    pub(super) graced: Arc<AtomicBool>,
    /// Changes when Telegram knows that the bot has this update. `None` when the update does not
    /// come from the polling.
    confirmed: Option<watch::Receiver<()>>,
}

impl Ctx {
    pub fn new(app: Arc<App>, update: Update) -> Self {
        let tg = app.tg.clone();
        Self {
            app,
            update: Arc::new(update),
            received_at: timba_runtime::time::now_ms(),
            arrived: Instant::now(),
            tg,
            answered: Arc::default(),
            graced: Arc::default(),
            confirmed: None,
        }
    }

    /// The same update from the polling, which reports the confirmation here.
    pub(super) fn confirmed_by(self, confirmed: watch::Receiver<()>) -> Self {
        Self { confirmed: Some(confirmed), ..self }
    }

    /// Waits until Telegram has the confirmation of this update. Without one, which is `false`, the
    /// update comes again after the next start.
    pub async fn is_confirmed(&self) -> bool {
        match self.confirmed.clone() {
            Some(mut confirmed) => confirmed.changed().await.is_ok(),
            None => true,
        }
    }

    /// Whether this update waited in line for longer than [`LINE_LIMIT`].
    pub fn is_late(&self) -> bool {
        self.arrived.elapsed() > LINE_LIMIT
    }

    /// The same update, for replies that can become outdated. See [`Telegram::while_wanted`].
    pub fn while_wanted(&self, wanted: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        Self { tg: self.tg.while_wanted(wanted), ..self.clone() }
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
            // An inaccessible message also parses as a message. Its date is always 0.
            MaybeInaccessibleMessage::Message(message) if message.date != 0 => Some(message),
            _ => None,
        }
    }

    /// The message this update is about: the new one, or the one under the pressed button.
    pub fn at(&self) -> Option<MessageRef> {
        match &self.update.content {
            UpdateContent::Message(message) => Some(message.as_ref().into()),
            UpdateContent::CallbackQuery(callback) => Some(match callback.message.as_ref()? {
                MaybeInaccessibleMessage::Message(message) => message.as_ref().into(),
                MaybeInaccessibleMessage::InaccessibleMessage(message) => {
                    MessageRef { chat_id: message.chat.id, message_id: message.message_id }
                }
            }),
            _ => None,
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

    /// The person who owns the wallet and the games of this update, or the error to show.
    pub fn require_user(&self) -> anyhow::Result<u64> {
        let user = self.message().map_or_else(|| self.from(), author).filter(|user| !is_shared_account(user.id));
        user.map(|user| user.id).ok_or_else(|| UserError::err(MISSING_IDENTITY))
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

    /// The words of a text command, the command itself first. A command in a caption has none.
    pub fn words(&self) -> Vec<&str> {
        self.message()
            .and_then(|message| message.text.as_deref())
            .map(|text| text.split(' ').collect())
            .unwrap_or_default()
    }

    /// Sends a message to the chat of this update, in the same forum topic. It is a reply to the
    /// message of the update unless it names another one or stands alone.
    pub async fn reply(&self, message: impl Into<Outgoing>) -> Result<Message, TgError> {
        let (chat_id, message) = self.addressed(message.into())?;
        self.tg.send(chat_id, message).await
    }

    /// Replies with something that concerns only the sender, such as an error in their command.
    /// In groups only they see it, when Telegram allows that.
    pub async fn reply_to_sender(&self, message: impl Into<Outgoing>) -> Result<Message, TgError> {
        let (chat_id, message) = self.addressed(message.into())?;
        match self.ephemeral_receiver() {
            Some(user_id) => self.tg.send_ephemeral(chat_id, user_id, message).await,
            None => self.tg.send(chat_id, message).await,
        }
    }

    /// Replies in a group with something that nobody but the sender may see. Sends nothing where
    /// Telegram cannot hide it.
    pub async fn reply_in_secret(&self, message: impl Into<Outgoing>) -> Result<(), TgError> {
        // A server of someone else can ignore that the message is for one user.
        let Some(user_id) = self.ephemeral_receiver().filter(|_| self.app.config.telegram_root == OFFICIAL_API_ROOT)
        else {
            return Ok(());
        };
        let (chat_id, message) = self.addressed(message.into())?;
        self.tg.send_secret(chat_id, user_id, message).await.map(drop)
    }

    /// Replies under the pressed button with something that concerns only who pressed it.
    pub async fn reply_to_press(&self, text: &str) -> Result<(), TgError> {
        let message = Outgoing::text(text).silent();
        let press = self.callback().map(|callback| callback.id.clone());
        if let (Some(user_id), Some(press)) = (self.ephemeral_receiver(), press) {
            let (chat_id, private) = self.addressed(message.clone())?;
            match self.tg.send(chat_id, private.only_for(user_id, Some(press))).await {
                // After 15 seconds the press is no longer a permission.
                Err(error) if error.is_refused() => {}
                sent => return sent.map(drop),
            }
        }
        self.reply_to_sender(message).await.map(drop)
    }

    /// Who can get a message that only they see. A private chat has no one to hide it from, and
    /// Telegram refuses it to bots.
    fn ephemeral_receiver(&self) -> Option<u64> {
        self.from().filter(|user| self.is_group() && !user.is_bot).map(|user| user.id)
    }

    fn addressed(&self, mut message: Outgoing) -> Result<(i64, Outgoing), TgError> {
        let origin = match &self.update.content {
            UpdateContent::Message(message) => Some(message.as_ref()),
            _ => self.menu_message(),
        };
        if let Some(origin) = origin {
            message.thread = origin.message_thread_id.filter(|_| origin.is_topic_message == Some(true));
            message.direct_topic = origin.direct_messages_topic.as_ref().map(|topic| topic.topic_id);
        }
        if !message.standalone {
            message.reply_to = message.reply_to.or_else(|| self.at().map(|at| at.message_id));
        }
        let chat_id = self.chat_id().ok_or_else(|| TgError::decode("sendMessage", "the update has no chat"))?;
        Ok((chat_id, message))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{alice, message, test_app, test_app_with};
    use frankenstein::types::InaccessibleMessage;
    use serde_json::{json, Value};

    fn update(mut message: Value, fields: Value) -> Value {
        for (key, field) in fields.as_object().unwrap() {
            message[key] = field.clone();
        }
        json!({ "update_id": 1, "message": message })
    }

    #[tokio::test]
    async fn a_message_knows_its_sender_and_place() {
        let test = test_app();
        let ctx = test.message("/tip  5", true);
        assert_eq!((ctx.user_id(), ctx.chat_id()), (Some(7), Some(-100)));
        assert_eq!(ctx.require_user().unwrap(), 7);
        assert_eq!(ctx.at(), Some(MessageRef { chat_id: -100, message_id: 5 }));
        assert!(ctx.is_group() && !ctx.is_private());
        assert_eq!(ctx.words(), ["/tip", "", "5"]);
        assert!(ctx.callback_data().is_none() && ctx.menu_message().is_none());
        assert!(test.message("hi", false).is_private());
        let press = test.press("noop", false);
        assert_eq!((press.callback_data(), press.at().unwrap().message_id), (Some("noop"), 5));
        assert_eq!(press.menu_message().unwrap().text.as_deref(), Some("menu"));
        assert!(press.message().is_none() && press.words().is_empty() && press.is_private());
        assert_eq!(press.user_id(), Some(7));
    }

    #[tokio::test]
    async fn the_start_of_a_topic_is_not_an_answered_message() {
        let test = test_app();
        let answered_id = |start: Value| {
            let mut answers = message(4, "hi", true);
            answers.as_object_mut().unwrap().extend(start.as_object().unwrap().clone());
            let ctx = test.ctx(update(message(5, "/tip 5", true), json!({ "reply_to_message": answers })));
            answered(ctx.message().unwrap()).map(|message| message.message_id)
        };
        assert_eq!(answered_id(json!({})), Some(4));
        assert_eq!(answered_id(json!({ "forum_topic_created": { "name": "Games", "icon_color": 1 } })), None);
        assert!(answered(test.message("hi", true).message().unwrap()).is_none());
    }

    #[tokio::test]
    async fn an_inaccessible_message_still_has_a_place() {
        let test = test_app();
        let press = |message: Value| {
            test.ctx(json!({ "update_id": 1, "callback_query": {
                "id": "cb1", "from": alice(), "chat_instance": "1", "data": "noop", "message": message,
            }}))
        };
        let ctx = press(json!({ "message_id": 5, "date": 0, "chat": { "id": -100, "type": "supergroup" } }));
        assert!(ctx.menu_message().is_none());
        assert_eq!(ctx.at(), Some(MessageRef { chat_id: -100, message_id: 5 }));
        ctx.reply("hi").await.unwrap();
        assert_eq!(test.tg.calls("sendMessage")[0]["reply_parameters"], json!({ "message_id": 5 }));

        // The other form of the same thing.
        let mut update = (*ctx.update).clone();
        let UpdateContent::CallbackQuery(callback) = &mut update.content else { panic!("not a press") };
        let hidden = InaccessibleMessage { chat: ctx.chat().unwrap().clone(), message_id: 6, date: 0 };
        callback.message = Some(MaybeInaccessibleMessage::InaccessibleMessage(hidden));
        let ctx = Ctx::new(test.app.clone(), update);
        assert!(ctx.menu_message().is_none() && ctx.is_group());
        assert_eq!(ctx.at(), Some(MessageRef { chat_id: -100, message_id: 6 }));
    }

    #[tokio::test]
    async fn an_update_without_a_chat_or_sender_fails_politely() {
        let test = test_app();
        let inline = json!({ "id": "cb1", "from": alice(), "chat_instance": "1", "inline_message_id": "i1" });
        let ctx = test.ctx(json!({ "update_id": 1, "callback_query": inline }));
        assert!(ctx.at().is_none() && ctx.chat().is_none() && ctx.callback_data().is_none());
        assert!(ctx.reply("hi").await.is_err());
        let poll =
            json!({ "update_id": 1, "poll_answer": { "poll_id": "1", "option_ids": [], "option_persistent_ids": [] } });
        let ctx = test.ctx(poll);
        assert!(ctx.at().is_none() && ctx.chat().is_none() && ctx.from().is_none() && ctx.message().is_none());
        assert_eq!(ctx.require_user().unwrap_err().to_string(), MISSING_IDENTITY);
    }

    #[tokio::test]
    async fn a_wallet_belongs_to_a_person() {
        let test = test_app();
        assert_eq!(test.message("/tip", true).require_user().unwrap(), 7);
        assert_eq!(test.press("noop", true).require_user().unwrap(), 7);
        let group = json!({ "sender_chat": { "id": -100, "type": "supergroup", "title": "Group" } });
        let ctx = test.ctx(update(message(5, "/tip", true), group));
        assert_eq!(ctx.require_user().unwrap_err().to_string(), MISSING_IDENTITY);
        assert!(author(ctx.message().unwrap()).is_none() && ctx.user_id() == Some(7));

        // Telegram uses these accounts for many people.
        for id in [1_087_968_824u64, 136_817_688, 777_000] {
            let shared = json!({ "id": id, "is_bot": false, "first_name": "Telegram" });
            let ctx = test.ctx(update(message(5, "/tip", true), json!({ "from": shared })));
            assert_eq!(ctx.require_user().unwrap_err().to_string(), MISSING_IDENTITY);
            assert!(author(ctx.message().unwrap()).is_none());
            let press = json!({ "id": "cb1", "from": shared, "chat_instance": "1", "data": "noop" });
            let ctx = test.ctx(json!({ "update_id": 1, "callback_query": press }));
            assert_eq!(ctx.require_user().unwrap_err().to_string(), MISSING_IDENTITY);
        }
    }

    #[tokio::test]
    async fn replies_stay_in_their_topic() {
        let test = test_app();
        let topic =
            json!({ "message_thread_id": 8, "is_topic_message": true, "direct_messages_topic": { "topic_id": 9 } });
        let ctx = test.ctx(update(message(5, "hi", true), topic));
        ctx.reply("a").await.unwrap();
        ctx.reply(Outgoing::text("b").reply_to(2)).await.unwrap();
        ctx.reply(Outgoing::text("c").standalone()).await.unwrap();
        // The thread of a comment is not a forum topic.
        let comment = test.ctx(update(message(5, "hi", true), json!({ "message_thread_id": 8 })));
        comment.reply("d").await.unwrap();
        let calls = test.tg.calls("sendMessage");
        let reply = |id: i32| json!({ "message_id": id });
        assert_eq!((&calls[0]["message_thread_id"], &calls[0]["direct_messages_topic_id"]), (&json!(8), &json!(9)));
        assert_eq!((&calls[0]["reply_parameters"], &calls[1]["reply_parameters"]), (&reply(5), &reply(2)));
        assert_eq!((calls[2].get("reply_parameters"), calls[2]["message_thread_id"].as_i64()), (None, Some(8)));
        assert_eq!(calls[3].get("message_thread_id"), None);
    }

    #[tokio::test]
    async fn only_the_sender_sees_their_errors() {
        let test = test_app();
        test.message("/tip", true).reply_to_sender("no").await.unwrap();
        test.message("/tip", false).reply_to_sender("no").await.unwrap();
        let bot = json!({ "from": { "id": 8, "is_bot": true, "first_name": "Bot" } });
        test.ctx(update(message(5, "/tip", true), bot)).reply_to_sender("no").await.unwrap();
        let audiences: Vec<_> =
            test.tg.calls("sendMessage").iter().map(|call| call.get("ephemeral_message_parameters").cloned()).collect();
        assert_eq!(audiences, [Some(json!({ "receiver_user_id": 7 })), None, None]);
    }

    #[tokio::test]
    async fn a_secret_reply_has_one_reader_or_none() {
        let test = test_app();
        test.message("/balance", true).reply_in_secret("5 SOL").await.unwrap();
        let sent = json!({
            "chat_id": -100, "text": "5 SOL", "reply_parameters": { "message_id": 5 },
            "ephemeral_message_parameters": { "receiver_user_id": 7 },
        });
        assert_eq!(test.tg.calls("sendMessage"), [sent]);
        test.tg.refuse("sendMessage", 400, "Bad Request: BOT_NOT_ADMIN");
        assert!(test.message("/balance", true).reply_in_secret("5 SOL").await.unwrap_err().needs_admin());
        test.message("/balance", false).reply_in_secret("5 SOL").await.unwrap();
        assert_eq!(test.tg.calls("sendMessage").len(), 2);
        let own_server = test_app_with(|config| config.telegram_root = "http://localhost:8081".into());
        own_server.message("/balance", true).reply_in_secret("5 SOL").await.unwrap();
        assert!(own_server.tg.methods().is_empty());
    }

    #[tokio::test]
    async fn a_press_is_a_permission_for_a_short_time() {
        let test = test_app();
        test.press("join_x", true).reply_to_press("late").await.unwrap();
        let first = json!({
            "chat_id": -100, "text": "late", "disable_notification": true, "reply_parameters": { "message_id": 5 },
            "ephemeral_message_parameters": { "receiver_user_id": 7, "callback_query_id": "cb1" },
        });
        assert_eq!(test.tg.calls("sendMessage"), [first]);
        (0..2).for_each(|_| test.tg.refuse("sendMessage", 400, "Bad Request: BOT_NOT_ADMIN"));
        test.press("join_x", true).reply_to_press("late").await.unwrap();
        let calls = test.tg.calls("sendMessage");
        assert_eq!(calls[2]["ephemeral_message_parameters"], json!({ "receiver_user_id": 7 }));
        assert_eq!(calls[3].get("ephemeral_message_parameters"), None);
        test.tg.refuse("sendMessage", 429, "Too Many Requests");
        assert!(test.press("join_x", true).reply_to_press("late").await.is_err());
        assert_eq!(test.tg.calls("sendMessage").len(), 5, "nobody else sees it when Telegram is busy");
        test.press("join_x", false).reply_to_press("late").await.unwrap();
        assert_eq!(test.tg.calls("sendMessage")[5].get("ephemeral_message_parameters"), None);
    }

    #[tokio::test]
    async fn an_unwanted_reply_is_not_sent() {
        let test = test_app();
        let error = test.message("hi", true).while_wanted(|| false).reply("late").await.unwrap_err();
        assert!(matches!(error, TgError::Unwanted { .. }));
        assert!(test.tg.methods().is_empty());
    }
}
