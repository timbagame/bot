//! The private key of a user, for their private chat only.

use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use timba_runtime::warn;

use crate::cache::Cache;
use crate::error::UserError;
use crate::format::copyable;
use crate::keyboards::Keyboard;
use crate::limits::RateLimiter;
use crate::telegram::{after_rate_limits, Ctx, MessageRef, Outgoing};

/// How long the button under the warning works.
const WARNING_LIFE: Duration = Duration::from_secs(60);
/// How long the key stays in the chat.
const KEY_LIFE: Duration = Duration::from_secs(60);
const EXPORT_WINDOW: Duration = Duration::from_secs(60 * 60);
const MAX_EXPORTS: usize = 3;
const KEPT: usize = 5_000;
const WARNING: &str = "⚠️ <b>Reveal private key?</b>\n\nAnyone with this key controls the wallet. The key message \
                       will be deleted after one minute, but notifications, screenshots, and forwarded copies may \
                       remain.";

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
    let sent = MessageRef::from(&ctx.reply(Outgoing::html(text)).await?);
    let tg = ctx.app.tg.clone();
    // A shutdown waits for this, so that no key stays in a chat.
    drop(ctx.app.tasks.spawn("private key", async move {
        tokio::time::sleep(KEY_LIFE).await;
        if let Err(error) = after_rate_limits(|| tg.delete(sent)).await {
            warn!("Could not delete the message with a private key: {error}");
        }
    }));
    ctx.answer("🔐 Private key shown").await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use timba_runtime::solana::Keypair;
    use tokio::time::{advance, sleep};

    use super::*;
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
        let text = said(&test);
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
        assert_eq!(deleted[1]["chat_id"], 7);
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
        advance(EXPORT_WINDOW).await;
        press(&test, "cmd_privatekey").await;
        assert_eq!(reveal(&test).await, "🔐 Private key shown");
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

    #[tokio::test(start_paused = true)]
    async fn a_message_that_cannot_be_deleted_ends_the_work() {
        let test = test_app();
        press(&test, "cmd_privatekey").await;
        test.tg.refuse("deleteMessage", 400, "Bad Request: message to delete not found");
        reveal(&test).await;
        assert!(test.app.tasks.wait_idle(KEY_LIFE + SECOND).await);
        assert_eq!(test.tg.calls("deleteMessage").len(), 1);
    }
}
