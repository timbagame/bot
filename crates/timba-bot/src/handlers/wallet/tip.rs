//! `/tip <person> <amount> [token]`, also as an answer to a message of that person.

use frankenstein::types::{Message, User};

use super::command::{self, amount, check_funds, refuse, transfer};
use super::pay::{self, Order};
use crate::format::{amount_number, escape_html, usd};
use crate::handlers::services;
use crate::store::payments::Tip;
use crate::telegram::display::display_name;
use crate::telegram::mention::{named_user, not_verified_text, resolve, Resolved, Who};
use crate::telegram::{answered, author, Ctx, Outgoing};
use crate::tokens::Amount;

const USAGE: &str = "Usage: Reply to a user's message or use /tip @username &lt;amount&gt; [TOKEN|USD] (or use $ for USD, e.g. /tip @username $10 WBTC)";
const TO_SELF: &str = "You can't tip yourself!";
const TO_BOT: &str = "You cannot tip bots!";
const TO_CHANNEL: &str = "You can only tip people, not channels!";

/// Who gets a tip.
struct Recipient {
    id: u64,
    /// Not escaped for HTML.
    name: String,
    /// The words of the command without the person.
    args: Vec<String>,
}

pub(super) async fn command(ctx: &Ctx, message: &Message) -> anyhow::Result<()> {
    let sender = ctx.require_user()?;
    let Some(action) = pay::command_action(ctx)? else { return Ok(()) };
    let recipient = match answered(message) {
        Some(answered) if answered.from.is_some() => of_answer(ctx, message, answered, sender),
        _ => of_name(ctx, message, sender).await?,
    };
    let recipient = match recipient {
        Ok(recipient) => recipient,
        Err(reason) => return refuse(ctx, reason).await,
    };
    let args: Vec<&str> = recipient.args.iter().map(String::as_str).collect();
    if args.len() < 2 {
        return refuse(ctx, USAGE).await;
    }
    let Some(amount) = amount(ctx, &args, 1).await? else { return Ok(()) };
    let (dollars, warnings) = tokio::join!(dollars(ctx, &amount), check_funds(ctx, sender, &amount));
    let Some(warnings) = warnings? else { return Ok(()) };

    let gift = format!("{}{dollars}", amount.text());
    let description = format!("Tip of {gift} to {}", recipient.name);
    let done = format!("✅ {} sent{warnings}", escape_html(&description));
    let sender_name = escape_html(&display_name(ctx.from(), &format!("User {sender}")));
    let notice =
        format!("💸 <a href=\"tg://user?id={sender}\">{sender_name}</a> sent you <b>{}</b>.", escape_html(&gift));
    let order = Order {
        action,
        owner: sender,
        transfer: transfer(ctx.app.wallet.address(recipient.id)?, &amount),
        waiting: Outgoing::text(format!("⏳ {description}…")),
        in_menu: false,
        receipt: Box::new(move |_, _| done.clone()),
        tip: Some(Tip { from: sender, to: recipient.id, notice }),
    };
    command::pay(ctx, order).await
}

/// The author of the message that the command answers. The error is HTML for the sender.
fn of_answer(ctx: &Ctx, message: &Message, answered: &Message, sender: u64) -> Result<Recipient, String> {
    if answered.from.as_ref().is_some_and(|user| user.is_bot) {
        return Err(TO_BOT.into());
    }
    let Some(user) = author(answered) else { return Err(TO_CHANNEL.into()) };
    if user.id == sender {
        return Err(TO_SELF.into());
    }
    let args = message.text.as_deref().unwrap_or_default().split_whitespace().map(String::from).collect();
    Ok(Recipient { id: user.id, name: known_name(ctx, user), args })
}

/// The person that the command names. The inner error is HTML for the sender.
async fn of_name(ctx: &Ctx, message: &Message, sender: u64) -> anyhow::Result<Result<Recipient, String>> {
    let Some((named, rest)) = named_user(message) else { return Ok(Err(USAGE.into())) };
    let reason = match resolve(ctx, &named, sender, &ctx.app.stores.games).await {
        Resolved::User { id, .. } => {
            let name = match &named.who {
                Who::Picked(user) => known_name(ctx, user),
                Who::Username(username) => username.clone(),
            };
            return Ok(Ok(Recipient { id, name, args: rest.args }));
        }
        Resolved::LookupFailed { username } => anyhow::bail!("could not look up {username}"),
        Resolved::NotVerified { username } => not_verified_text(&username),
        Resolved::Unknown { username } => format!(
            "Unable to resolve <code>{}</code>. Ask them to start a chat with the bot first.",
            escape_html(&username)
        ),
        Resolved::Sender => TO_SELF.into(),
        Resolved::Bot => TO_BOT.into(),
    };
    Ok(Err(reason))
}

/// The name of someone whose account Telegram gave, and remembers their username.
fn known_name(ctx: &Ctx, user: &User) -> String {
    let username = user.username.as_deref().filter(|username| !username.is_empty());
    if let Some(username) = username {
        services::remember_username(ctx, user.id, Some(username));
        return format!("@{username}");
    }
    let name = user.first_name.trim();
    if name.is_empty() { "User" } else { name }.into()
}

/// The value of a tip, as ` ($1.5)`. Empty without a price.
async fn dollars(ctx: &Ctx, amount: &Amount) -> String {
    let price = match amount.usd_price {
        Some(price) => Some(price),
        None => ctx.app.prices.quote(&amount.token.mint).await.map(|quote| quote.usd),
    };
    let value = amount_number(amount.units, amount.token.decimals) * price.unwrap_or(0.0);
    if value.is_finite() && value > 0.0 {
        format!(" (${})", usd(value))
    } else {
        String::new()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::super::testing::{fund, price, usual};
    use super::*;
    use crate::testing::{message, test_app, TestApp};

    async fn command(ctx: &Ctx) -> anyhow::Result<()> {
        super::command(ctx, ctx.message().unwrap()).await
    }

    fn bob() -> Value {
        json!({ "id": 8, "is_bot": false, "first_name": "Bob <3" })
    }

    /// `/tip` as an answer to a message of someone.
    fn answer_to(test: &TestApp, from: &Value, words: &str) -> Ctx {
        let mut answered = message(4, "hello", true);
        answered["from"] = from.clone();
        let mut command = message(5, &format!("/tip {words}"), true);
        command["reply_to_message"] = answered;
        test.ctx(json!({ "update_id": 1, "message": command }))
    }

    /// The last message of the bot in the group.
    fn said(test: &TestApp) -> String {
        let calls = test.tg.calls("sendMessage");
        let last = calls.iter().rfind(|call| call["chat_id"] == -100);
        last.map(|call| call["text"].as_str().unwrap().into()).unwrap_or_default()
    }

    #[tokio::test(start_paused = true)]
    async fn an_answer_tips_the_author() {
        let test = test_app();
        usual(&test);
        command(&answer_to(&test, &bob(), "0.5 SOL")).await.unwrap();
        assert_eq!(said(&test), "⏳ Tip of 0.5 SOL ($75) to Bob <3…");
        assert_eq!(test.tg.calls("editMessageText")[0]["text"], "✅ Tip of 0.5 SOL ($75) to Bob &lt;3 sent");
        let notice = &test.tg.calls("sendMessage")[1];
        assert_eq!(notice["chat_id"], 8);
        assert_eq!(notice["text"], "💸 <a href=\"tg://user?id=7\">@alice</a> sent you <b>0.5 SOL ($75)</b>.");
        assert_eq!(test.chain.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_paid_tip_that_comes_again_changes_nothing() {
        let test = test_app();
        usual(&test);
        command(&answer_to(&test, &bob(), "0.5 SOL")).await.unwrap();
        let calls = test.tg.methods();
        fund(&test, 0, &[]);
        command(&answer_to(&test, &bob(), "0.5 SOL")).await.unwrap();
        assert_eq!(test.tg.methods(), calls);
        assert_eq!(test.chain.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_named_person_gets_the_tip() {
        let test = test_app();
        usual(&test);
        let games = &test.app.stores.games;
        games.save_username("Ana", "50", None, 1).unwrap();
        let ana = json!({ "id": 50, "is_bot": false, "first_name": "Ana", "username": "Ana" });
        let member = json!({ "ok": true, "result": { "status": "member", "user": ana } });
        test.tg.answer("getChatMember", Ok(member));
        command(&test.message("/tip @ana $3 USDC", true)).await.unwrap();
        assert_eq!(said(&test), "⏳ Tip of 3 USDC ($3) to @ana…");

        // The mention list gives the account, also of someone the bot never saw.
        for (picked, name) in
            [(bob(), "Bob <3"), (ana, "@Ana"), (json!({ "id": 9, "is_bot": false, "first_name": "" }), "User")]
        {
            let mut picked_tip = message(6, "/tip Someone 0.1 SOL", true);
            picked_tip["entities"] = json!([{ "type": "text_mention", "offset": 5, "length": 7, "user": picked }]);
            command(&test.ctx(json!({ "update_id": 2, "message": picked_tip }))).await.unwrap();
            assert_eq!(said(&test), format!("⏳ Tip of 0.1 SOL ($15) to {name}…"));
            test.app.stores.payments.release("command:-100:6").unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_tip_that_cannot_be_paid_says_why() {
        let test = test_app();
        for (from, words, answer) in [
            (json!({ "id": 9, "is_bot": true, "first_name": "Bot" }), "1", TO_BOT),
            (json!({ "id": 777_000, "is_bot": false, "first_name": "Telegram" }), "1", TO_CHANNEL),
            (crate::testing::alice(), "1", TO_SELF),
            (bob(), "", USAGE),
            (bob(), "0", "Please provide a valid amount greater than 0."),
            (bob(), "1", "❌ Not enough TIMBA. Deposit more with /deposit or lower the amount."),
            (bob(), "1 SOL", "❌ Not enough SOL. Deposit more with /deposit or lower the amount."),
        ] {
            command(&answer_to(&test, &from, words)).await.unwrap();
            assert_eq!(said(&test), answer);
        }
        let mut post = message(4, "news", true);
        post["sender_chat"] = json!({ "id": -200, "type": "channel", "title": "News" });
        let mut command_to_channel = message(5, "/tip 1", true);
        command_to_channel["reply_to_message"] = post;
        command(&test.ctx(json!({ "update_id": 1, "message": command_to_channel }))).await.unwrap();
        assert_eq!(said(&test), TO_CHANNEL);

        // Nobody wrote this message, so the command must name someone.
        let mut anonymous = message(4, "news", true);
        anonymous.as_object_mut().unwrap().remove("from");
        let mut command_to_nobody = message(5, "/tip 1 SOL", true);
        command_to_nobody["reply_to_message"] = anonymous;
        command(&test.ctx(json!({ "update_id": 1, "message": command_to_nobody }))).await.unwrap();
        assert_eq!(said(&test), USAGE);

        let games = &test.app.stores.games;
        for (name, id) in [("me", "7"), ("bot", "60"), ("old", "61")] {
            games.save_username(name, id, None, 1).unwrap();
        }
        for (id, username, is_bot) in [(60, "bot", true), (61, "new", false)] {
            let user = json!({ "id": id, "is_bot": is_bot, "first_name": "A", "username": username });
            let member = json!({ "ok": true, "result": { "status": "member", "user": user } });
            test.tg.answer("getChatMember", Ok(member));
        }
        for (words, answer) in [
            ("", USAGE),
            ("1 SOL", USAGE),
            ("@bot 1", TO_BOT),
            ("@old 1", "I couldn't verify <code>@old</code>. Reply to their message or pick them from Telegram's mention list."),
            ("@me 1", TO_SELF),
            ("@nobody 1", "Unable to resolve <code>@nobody</code>. Ask them to start a chat with the bot first."),
        ] {
            command(&test.message(&format!("/tip {words}"), true)).await.unwrap();
            assert_eq!(said(&test), answer, "{words}");
        }
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_search_for_a_name_is_not_an_unknown_name() {
        let test = test_app();
        test.sql("games.sqlite", "DROP TABLE username_mappings");
        let error = command(&test.message("/tip @ana 1", true)).await.unwrap_err();
        assert_eq!(error.to_string(), "could not look up @ana");
    }

    #[tokio::test(start_paused = true)]
    async fn a_tip_without_a_price_shows_no_dollars() {
        let test = test_app();
        super::super::testing::fund(&test, 2_000_000_000, &[]);
        command(&answer_to(&test, &bob(), "0.5 SOL")).await.unwrap();
        assert_eq!(said(&test), "⏳ Tip of 0.5 SOL to Bob <3…");
    }

    #[tokio::test(start_paused = true)]
    async fn a_value_without_an_end_is_not_shown() {
        let test = test_app();
        fund(&test, 3_000_000_000, &[]);
        price(&test, &[(timba_protocol::address::WRAPPED_SOL_MINT, f64::MAX)]);
        command(&answer_to(&test, &bob(), "2 SOL")).await.unwrap();
        assert_eq!(said(&test), "⏳ Tip of 2 SOL to Bob <3…");
    }
}
