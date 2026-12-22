//! The private key of a user, for their private chat only.

use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use timba_runtime::{error, time, warn};
use tokio::time::timeout;

use crate::app::App;
use crate::cache::Cache;
use crate::error::UserError;
use crate::format::copyable;
use crate::keyboards::Keyboard;
use crate::limits::RateLimiter;
use crate::store::key_messages::KeyMessage;
use crate::telegram::{Ctx, MessageRef, Outgoing, TgError};

/// How long the button under the warning works.
const WARNING_LIFE: Duration = Duration::from_secs(60);
/// How long the key stays in the chat.
const KEY_LIFE: Duration = Duration::from_secs(60);
/// The pause after Telegram had a problem with the removal of a key.
const DELETE_AGAIN: Duration = Duration::from_secs(10);
/// A key that Telegram does not remove is tried again at each start, for 30 days.
const REMEMBERED: i64 = 30 * 24 * 60 * 60 * 1_000;
const EXPORT_WINDOW: Duration = Duration::from_secs(60 * 60);
const MAX_EXPORTS: usize = 3;
const KEPT: usize = 5_000;
const WARNING: &str = "⚠️ <b>Reveal private key?</b>\n\nAnyone with this key controls the wallet. The key message \
                       will be deleted after one minute, but notifications, screenshots, and forwarded copies may \
                       remain.";

const COMING: &str = "🔐 <b>Private Key</b>\n\nThe key appears here in a moment.";
const REMOVED: &str = "🔐 The private key was removed from this message.";
const UNCLEAR: &str = "⚠️ Telegram did not confirm the message with your key. The bot deletes it after one minute. \
                       If you still see it then, delete it yourself.";

pub(super) struct Exports {
    /// The users who read the warning and did not confirm it yet.
    warned: Cache<u64, ()>,
    shown: RateLimiter<u64>,
}

impl Default for Exports {
    fn default() -> Self {
        Self { warned: Cache::new(KEPT), shown: RateLimiter::new(EXPORT_WINDOW) }
    }
}

/// The user who pressed the button in their own chat with the bot.
fn owner(ctx: &Ctx) -> anyhow::Result<u64> {
    let user = ctx.require_user()?;
    // The ID of a private chat is the ID of its user.
    let is_own_chat = ctx.is_private() && ctx.chat_id().map(u64::try_from) == Some(Ok(user));
    if is_own_chat {
        Ok(user)
    } else {
        Err(UserError::err("❌ Private key only available in private chat"))
    }
}

pub(super) async fn warn(ctx: &Ctx) -> anyhow::Result<()> {
    let user = owner(ctx)?;
    let keyboard = Keyboard::new().text("Reveal private key", "confirm_privatekey").row().text("Cancel", "settings");
    ctx.show(Outgoing::html(WARNING).keyboard(keyboard.build())).await?;
    ctx.app.states.wallet.exports.warned.put(user, (), WARNING_LIFE);
    ctx.answer("Confirmation required").await;
    Ok(())
}

/// Sends the key, and deletes it from the chat after a minute.
pub(super) async fn show(ctx: &Ctx) -> anyhow::Result<()> {
    let user = owner(ctx)?;
    let exports = &ctx.app.states.wallet.exports;
    let is_warned = exports.warned.get(&user).is_some();
    exports.warned.remove(&user);
    if !is_warned {
        return Err(UserError::err("❌ Confirmation expired. Try again."));
    }
    if exports.shown.call(user, MAX_EXPORTS).is_err() {
        return Err(UserError::err("❌ Too many exports. Try again later."));
    }
    let keypair = ctx.app.wallet.signer(user)?;
    let text = format!(
        "🔐 <b>Private Key</b>\n\n⚠️ <b>Keep This Secret!</b>\nNever share your private key with anyone.\nStore it \
         securely offline.\n\nWallet Address: {}\n\n<b>Secret Key (Base64):</b>\n<span class=\"tg-spoiler\">{}</span>\
         \n\nYou can import this key into Phantom, Solflare, or other Solana wallets.",
        copyable(&keypair.address().to_base58()),
        copyable(&STANDARD.encode(keypair.to_bytes())),
    );
    // Only a rate limit repeats these requests, so there is never a second message. The key comes
    // after the place of the message is stored: a lost answer or a crash cannot leave it there.
    let app = &ctx.app;
    let at = MessageRef::from(&ctx.while_wanted(|| true).reply(Outgoing::html(COMING)).await?);
    if let Err(error) = app.stores.key_messages.add(&KeyMessage { at, shown_at: time::now_ms() }) {
        delete_after(app, at, Duration::ZERO);
        return Err(error.into());
    }
    let shown = app.tg.while_wanted(|| true).edit_text(at, &Outgoing::html(text)).await;
    if let Err(error) = shown {
        // Telegram refused it, so nobody saw a key.
        if error.code().is_some_and(|code| code < 500) {
            delete_after(app, at, Duration::ZERO);
            return Err(error.into());
        }
        warn!("Telegram did not confirm a message with a private key: {error}");
        delete_after(app, at, KEY_LIFE);
        ctx.alert(UNCLEAR).await;
        return Ok(());
    }
    delete_after(app, at, KEY_LIFE);
    ctx.answer("🔐 Private key shown").await;
    Ok(())
}

/// Deletes the messages with a key that an earlier process left, each a minute after it was shown.
pub fn delete_shown_keys(app: &Arc<App>) -> anyhow::Result<()> {
    let left = app.stores.key_messages.all()?;
    // The oldest ones get a last try.
    app.stores.key_messages.forget_old(time::now_ms() - REMEMBERED)?;
    for KeyMessage { at, shown_at } in left {
        let age = Duration::from_millis(u64::try_from(time::now_ms() - shown_at).unwrap_or(0));
        delete_after(app, at, KEY_LIFE.saturating_sub(age));
    }
    Ok(())
}

/// Deletes a message with a key after this time. A stop waits for it once. When Telegram has a
/// problem then, [`delete_shown_keys`] deletes the message after the next start.
fn delete_after(app: &Arc<App>, at: MessageRef, wait: Duration) {
    let work = app.clone();
    drop(app.tasks.spawn("private key", async move {
        tokio::time::sleep(wait).await;
        while let Err(error) = remove(&work, at).await {
            warn!("Could not delete the message with a private key: {error}");
            if error.is_refused() {
                // For example, the user blocked the bot. The next start tries it again.
                return;
            }
            let pause = error.retry_after().unwrap_or(DELETE_AGAIN);
            if timeout(pause, work.shutdown.wait()).await.is_ok() {
                return;
            }
        }
        if let Err(error) = work.stores.key_messages.remove(at) {
            error!("Could not forget the message with a private key: {error}");
        }
    }));
}

/// Removes a key from the chat. A message that is gone has no key.
async fn remove(app: &App, at: MessageRef) -> Result<(), TgError> {
    let mut result = app.tg.delete(at).await;
    if result.as_ref().is_err_and(|error| error.is_refused() && !error.is_message_missing()) {
        // Telegram deletes no message that is older than two days, but it still changes it.
        result = app.tg.edit_menu(at, false, &Outgoing::text(REMOVED)).await;
    }
    match result {
        Err(error) if error.is_message_missing() => Ok(()),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use timba_runtime::solana::Keypair;
    use tokio::time::{advance, sleep};

    use super::*;
    use crate::error::GENERIC_ERROR;
    use crate::handlers::wallet::testing::{card, owner, press, said};
    use crate::router;
    use crate::testing::{test_app, TestApp};

    const SECOND: Duration = Duration::from_secs(1);

    /// The toast after a press on `Reveal private key`.
    async fn reveal(test: &TestApp) -> String {
        press(test, "confirm_privatekey").await
    }

    fn messages(test: &TestApp) -> usize {
        test.tg.calls("sendMessage").len()
    }

    #[tokio::test(start_paused = true)]
    async fn a_confirmed_key_is_shown_for_a_minute() {
        let test = test_app();
        assert_eq!(press(&test, "cmd_privatekey").await, "Confirmation required");
        let button = |text: &str, data: &str| vec![(text.to_string(), data.to_string())];
        let buttons = vec![button("Reveal private key", "confirm_privatekey"), button("Cancel", "settings")];
        assert_eq!(card(&test), (WARNING.into(), buttons));
        advance(WARNING_LIFE - SECOND).await;
        assert_eq!(reveal(&test).await, "🔐 Private key shown");
        assert_eq!(said(&test), COMING);
        let shown = &with_key(&test, "editMessageText")[0];
        assert_eq!(
            (&shown["chat_id"], &shown["message_id"], &shown["parse_mode"]),
            (&json!(7), &json!(1001), &json!("HTML"))
        );
        let text = shown["text"].as_str().unwrap();
        assert!(text.contains(&format!("Address: <code>{}</code>", owner(&test))), "{text}");
        let key = text.split("tg-spoiler\"><code>").nth(1).unwrap().split('<').next().unwrap();
        let key = Keypair::from_bytes(&STANDARD.decode(key).unwrap()).unwrap();
        assert_eq!(key.address(), owner(&test));
        let sent = &test.tg.calls("sendMessage")[0];
        assert_eq!((&sent["chat_id"], &sent["parse_mode"]), (&json!(7), &json!("HTML")));

        sleep(KEY_LIFE - SECOND).await;
        assert!(test.tg.calls("deleteMessage").is_empty());
        assert_eq!(test.app.tasks.running(), 1, "a shutdown waits for it");
        test.tg.limit("deleteMessage", 60);
        assert!(test.app.tasks.wait_idle(SECOND * 70).await);
        let deleted = test.tg.calls("deleteMessage");
        assert_eq!(deleted.len(), 2);
        assert_eq!((&deleted[1]["chat_id"], &deleted[1]["message_id"]), (&json!(7), &json!(1001)));
        assert!(test.app.stores.key_messages.all().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_warning_is_good_for_one_key_and_for_a_minute() {
        let test = test_app();
        const EXPIRED: &str = "❌ Confirmation expired. Try again.";
        assert_eq!(reveal(&test).await, EXPIRED);
        press(&test, "cmd_privatekey").await;
        advance(WARNING_LIFE).await;
        assert_eq!(reveal(&test).await, EXPIRED);
        press(&test, "cmd_privatekey").await;
        assert_eq!(reveal(&test).await, "🔐 Private key shown");
        assert_eq!(reveal(&test).await, EXPIRED);
        assert_eq!(messages(&test), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_user_gets_the_key_three_times_an_hour() {
        let test = test_app();
        let mut toasts = Vec::new();
        for _ in 0..4 {
            press(&test, "cmd_privatekey").await;
            toasts.push(reveal(&test).await);
        }
        assert_eq!(toasts[2..], ["🔐 Private key shown", "❌ Too many exports. Try again later."]);
        assert_eq!(messages(&test), 3);
        for (seconds, toast) in [(3_599, "❌ Too many exports. Try again later."), (1, "🔐 Private key shown")] {
            advance(SECOND * seconds).await;
            press(&test, "cmd_privatekey").await;
            assert_eq!(reveal(&test).await, toast);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_key_only_goes_to_the_chat_of_its_owner() {
        let test = test_app();
        press(&test, "cmd_privatekey").await;
        let stranger = |data: &str| {
            let mut update = json!(*test.press(data, false).update);
            update["callback_query"]["message"]["chat"]["id"] = json!(8);
            test.ctx(update)
        };
        for data in ["cmd_privatekey", "confirm_privatekey"] {
            for ctx in [test.press(data, true), stranger(data)] {
                router::route(&ctx).await;
                let toast = test.tg.calls("answerCallbackQuery").pop().unwrap();
                assert_eq!(toast["text"], "❌ Private key only available in private chat");
            }
        }
        assert_eq!((messages(&test), test.tg.calls("editMessageText").len()), (0, 1));
    }

    /// The calls of a method that show the key of user 7.
    fn with_key(test: &TestApp, method: &str) -> Vec<serde_json::Value> {
        let key = STANDARD.encode(test.app.wallet.signer(7).unwrap().to_bytes());
        test.tg.calls(method).into_iter().filter(|call| call["text"].as_str().unwrap().contains(&key)).collect()
    }

    fn lost(method: &str) -> TgError {
        TgError::NoAnswer { method: method.into(), reason: "connection reset".into() }
    }

    #[tokio::test(start_paused = true)]
    async fn a_lost_answer_leaves_no_second_key() {
        for method in ["sendMessage", "editMessageText"] {
            let test = test_app();
            press(&test, "cmd_privatekey").await;
            test.tg.answer(method, Err(lost(method)));
            reveal(&test).await;
            let shown = with_key(&test, "sendMessage").len() + with_key(&test, "editMessageText").len();
            assert!(shown <= 1, "{method}: {shown} messages");
            assert!(test.app.tasks.wait_idle(KEY_LIFE + SECOND).await);
            assert_eq!(test.tg.calls("deleteMessage").len(), shown, "{method}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_unclear_answer_is_told_and_the_key_is_still_deleted() {
        let test = test_app();
        let trouble = Ok(json!({ "ok": false, "error_code": 500, "description": "Internal Server Error" }));
        for (answer, deleted) in [(Err(lost("editMessageText")), 1), (trouble, 2)] {
            press(&test, "cmd_privatekey").await;
            test.tg.answer("editMessageText", answer);
            assert_eq!(reveal(&test).await, UNCLEAR);
            assert_eq!(test.tg.calls("answerCallbackQuery").pop().unwrap()["show_alert"], true);
            sleep(KEY_LIFE - SECOND).await;
            assert_eq!(test.tg.calls("deleteMessage").len(), deleted - 1);
            assert!(test.app.tasks.wait_idle(SECOND * 2).await);
            assert_eq!(test.tg.calls("deleteMessage").len(), deleted);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_message_without_its_key_is_deleted_at_once() {
        let test = test_app();
        press(&test, "cmd_privatekey").await;
        test.tg.refuse("editMessageText", 400, "Bad Request: message can't be edited");
        assert_eq!(reveal(&test).await, GENERIC_ERROR);
        assert!(test.app.tasks.wait_idle(SECOND).await);
        assert_eq!(test.tg.calls("deleteMessage").len(), 1);

        test.sql("transaction-history.sqlite", "DROP TABLE key_messages");
        press(&test, "cmd_privatekey").await;
        assert_eq!(reveal(&test).await, GENERIC_ERROR);
        assert_eq!(with_key(&test, "editMessageText").len(), 1, "only the refused one");
        assert!(test.app.tasks.wait_idle(SECOND).await);
        assert_eq!(test.tg.calls("deleteMessage").len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn the_next_start_deletes_the_keys_that_are_left() {
        let test = test_app();
        press(&test, "cmd_privatekey").await;
        test.tg.hang("editMessageText");
        assert!(tokio::time::timeout(SECOND, reveal(&test)).await.is_err(), "Telegram did not answer");
        let left = test.app.stores.key_messages.all().unwrap();
        assert_eq!(left.iter().map(|message| message.at.message_id).collect::<Vec<_>>(), [1001]);
        let key = STANDARD.encode(test.app.wallet.signer(7).unwrap().to_bytes());
        for file in ["transaction-history.sqlite", "transaction-history.sqlite-wal"] {
            let database = std::fs::read(test.app.config.database(file)).unwrap();
            assert!(!String::from_utf8_lossy(&database).contains(&key), "{file} never has the key");
        }

        let old = MessageRef { chat_id: 7, message_id: 50 };
        test.app.stores.key_messages.add(&KeyMessage { at: old, shown_at: time::now_ms() - 60_000 }).unwrap();
        delete_shown_keys(&test.app).unwrap();
        sleep(SECOND).await;
        let deleted = || test.tg.calls("deleteMessage").into_iter().map(|call| call["message_id"].clone());
        assert_eq!(deleted().collect::<Vec<_>>(), [50]);
        assert!(test.app.tasks.wait_idle(KEY_LIFE).await);
        assert_eq!(deleted().collect::<Vec<_>>(), [50, 1001]);
        assert!(test.app.stores.key_messages.all().unwrap().is_empty());
    }

    /// A bot that starts with an old key in a chat.
    fn with_old_key() -> TestApp {
        let test = test_app();
        let at = MessageRef { chat_id: 7, message_id: 50 };
        let shown_at = time::now_ms() - 60 * 60 * 1_000;
        test.app.stores.key_messages.add(&KeyMessage { at, shown_at }).unwrap();
        test
    }

    /// How often the bot tried to delete, and how many keys are left.
    fn deletions(test: &TestApp) -> (usize, usize) {
        (test.tg.calls("deleteMessage").len(), test.app.stores.key_messages.all().unwrap().len())
    }

    #[tokio::test(start_paused = true)]
    async fn a_deletion_goes_on_until_an_outage_is_over() {
        let test = with_old_key();
        (0..12).for_each(|_| test.tg.refuse("deleteMessage", 502, "Bad Gateway"));
        delete_shown_keys(&test.app).unwrap();
        // The client gives up after 21 seconds, and the pause after that is 10 seconds.
        sleep(SECOND * 92).await;
        assert_eq!(deletions(&test), (12, 1));
        sleep(SECOND * 2).await;
        assert_eq!(deletions(&test), (13, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_leaves_the_deletion_to_the_next_start() {
        let test = with_old_key();
        [100, 100, 50].into_iter().for_each(|wait| test.tg.limit("deleteMessage", wait));
        delete_shown_keys(&test.app).unwrap();
        sleep(SECOND * 99).await;
        assert_eq!(deletions(&test), (1, 1));
        sleep(SECOND * 2).await;
        assert_eq!(deletions(&test), (2, 1), "as soon as Telegram allows it");
        test.app.shutdown.trigger();
        assert!(test.app.tasks.wait_idle(SECOND).await);
        assert_eq!(deletions(&test), (2, 1));
        for left in [(3, 1), (4, 0)] {
            delete_shown_keys(&test.app).unwrap();
            assert!(test.app.tasks.wait_idle(SECOND).await);
            assert_eq!(deletions(&test), left, "one try during a stop");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_key_leaves_a_message_that_cannot_be_deleted() {
        let test = test_app();
        press(&test, "cmd_privatekey").await;
        reveal(&test).await;
        let trouble = json!({ "ok": false, "error_code": 502, "description": "Bad Gateway" });
        // A deletion waits for the end of an outage, and an edit gives up after 4 requests.
        test.tg.answer("deleteMessage", Ok(trouble.clone()));
        (0..4).for_each(|_| test.tg.answer("editMessageText", Ok(trouble.clone())));
        for _ in 0..2 {
            test.tg.refuse("deleteMessage", 400, "Bad Request: message can't be deleted for everyone");
        }
        assert!(test.app.tasks.wait_idle(KEY_LIFE * 4).await);
        assert_eq!(test.tg.calls("deleteMessage").len(), 3);
        let edits = test.tg.calls("editMessageText");
        assert_eq!(edits.iter().filter(|edit| edit["text"] == REMOVED).count(), 5);
        assert_eq!(edits.last().unwrap()["text"], REMOVED);
        assert!(test.app.stores.key_messages.all().unwrap().is_empty());
    }

    /// A start with a message that showed a key this many days ago. Returns the messages that the
    /// next start tries again.
    async fn left_after(test: &TestApp, days: i64) -> usize {
        let at = MessageRef { chat_id: 7, message_id: 50 };
        let shown_at = time::now_ms() - days * 24 * 60 * 60 * 1_000;
        test.app.stores.key_messages.add(&KeyMessage { at, shown_at }).unwrap();
        delete_shown_keys(&test.app).unwrap();
        assert!(test.app.tasks.wait_idle(KEY_LIFE + SECOND).await);
        test.app.stores.key_messages.all().unwrap().len()
    }

    #[tokio::test(start_paused = true)]
    async fn a_key_that_stays_is_tried_again_for_a_month() {
        const BLOCKED: &str = "Forbidden: bot was blocked by the user";
        let test = test_app();
        for (days, left) in [(0, 1), (3, 1), (29, 1), (31, 0)] {
            test.tg.refuse("deleteMessage", 403, BLOCKED);
            test.tg.refuse("editMessageText", 403, BLOCKED);
            assert_eq!(left_after(&test, days).await, left, "{days} days");
        }
        assert_eq!(test.tg.calls("deleteMessage").len(), 4, "the last start tries it too");
        assert_eq!(left_after(&test, 3).await, 0, "the user no longer blocks the bot");
    }

    #[tokio::test(start_paused = true)]
    async fn a_busy_telegram_gets_the_deletion_again() {
        let test = test_app();
        // The client does not wait this long, so the pause between two attempts does.
        (0..3).for_each(|_| test.tg.limit("deleteMessage", 90));
        let at = MessageRef { chat_id: 7, message_id: 50 };
        test.app.stores.key_messages.add(&KeyMessage { at, shown_at: 0 }).unwrap();
        delete_shown_keys(&test.app).unwrap();
        assert!(test.app.tasks.wait_idle(SECOND * 300).await);
        assert_eq!(test.tg.calls("deleteMessage").len(), 4);
        assert!(test.tg.calls("editMessageText").is_empty(), "a rate limit is no refusal");
        assert!(test.app.stores.key_messages.all().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_message_without_a_key_is_not_tried_again() {
        let test = test_app();
        for answer in ["message is not modified", "message to edit not found"] {
            test.tg.refuse("deleteMessage", 400, "Bad Request: message can't be deleted for everyone");
            test.tg.refuse("editMessageText", 400, &format!("Bad Request: {answer}"));
            assert_eq!(left_after(&test, 3).await, 0, "{answer}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_message_that_is_gone_ends_the_work() {
        let test = test_app();
        press(&test, "cmd_privatekey").await;
        test.tg.refuse("deleteMessage", 400, "Bad Request: message to delete not found");
        reveal(&test).await;
        // Without the row there is nothing more to forget.
        test.sql("transaction-history.sqlite", "DROP TABLE key_messages");
        assert!(test.app.tasks.wait_idle(KEY_LIFE + SECOND).await);
        assert_eq!(test.tg.calls("deleteMessage").len(), 1);
        assert_eq!(with_key(&test, "editMessageText").len(), 1);
    }
}
