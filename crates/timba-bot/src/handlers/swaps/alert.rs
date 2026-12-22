//! The swap that the button of a buy alert opens in the private chat.

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::warn;

use super::{menus, side};
use crate::error::{written_text, UserError};
use crate::telegram::{Ctx, TgError};

const UNAVAILABLE: &str = "This token isn't available to buy here.";
const FAILED: &str = "Couldn't open Swap. Try Wallet → Swap.";

/// Opens the amounts for SOL and the token of the alert. Every problem has its own answer here.
pub async fn open(ctx: &Ctx, mint: &str) {
    let work = async {
        send_amounts(ctx, mint).await?;
        ctx.answer("Swap opened in your private chat.").await;
        Ok(())
    };
    let Err(error) = ctx.with_grace("", work).await else { return };
    warn!("Could not open the swap of a buy alert: {error:#}");
    let text = match error.downcast_ref::<TgError>() {
        Some(error) if error.is_private_chat_closed() => start_first(ctx),
        _ => written_text(&error).unwrap_or(FAILED).to_string(),
    };
    if ctx.callback().is_some() {
        ctx.alert(&text).await;
    } else if let Err(error) = ctx.reply(text).await {
        warn!("Could not explain why the swap of a buy alert did not open: {error}");
    }
}

async fn send_amounts(ctx: &Ctx, mint: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let app = &ctx.app;
    let unavailable = || UserError::err(UNAVAILABLE);
    // Only an address: a ticker could mean another token than the alert.
    let mint = Address::parse(mint).ok().filter(|mint| *mint != WRAPPED_SOL_MINT).ok_or_else(unavailable)?;
    let token = app.tokens.find(&mint.to_base58()).await.map_err(|_| unavailable())?;
    let sol = side::read(app, "SOL").await.ok_or_else(unavailable)?;
    let menu = menus::amounts(app, user, &sol, &app.states.swaps.pick(token)).await?;
    // In the private chat, because the menu shows the balance.
    app.tg.send(i64::try_from(user)?, menu.no_preview()).await?;
    Ok(())
}

fn start_first(ctx: &Ctx) -> String {
    let how = match ctx.app.tg.me().map(|me| me.username.as_str()) {
        Some(username) if !username.is_empty() => format!("Tap @{username} and press Start, then tap Buy again."),
        _ => "Open a private chat with the bot, tap Start, then tap Buy again.".into(),
    };
    format!("I can’t DM you yet\n\nStart a private chat with the bot so I can share your balances.\n{how}")
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::handlers::swaps::testing::Market;
    use crate::handlers::wallet::balances;
    use crate::handlers::wallet::testing::TIMBA;
    use crate::router::route;

    /// User 7 presses the button of an alert in a group.
    async fn press(market: &Market, mint: &str) {
        // With known balances the answer is so fast that it is still a toast.
        balances::load(&market.test.app, 7).await.unwrap();
        route(&market.test.press(&format!("buy_alert_{mint}"), true)).await;
    }

    fn answer(market: &Market) -> Value {
        market.test.tg.calls("answerCallbackQuery").pop().unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn the_amounts_arrive_in_the_private_chat() {
        let market = Market::open();
        press(&market, &TIMBA.to_base58()).await;
        assert_eq!(market.shown()["chat_id"], 7);
        assert!(market.text().contains("<b>From:</b> SOL (2)\n<b>To:</b> TIMBA"), "{}", market.text());
        assert_eq!(market.shown()["link_preview_options"], json!({ "is_disabled": true }));
        assert_eq!(answer(&market)["text"], "Swap opened in your private chat.");
        assert_eq!(answer(&market)["show_alert"], Value::Null);
        assert_eq!(market.test.tg.calls("sendMessage").len(), 1, "nothing in the group");
        market.press(&market.button("25%")).await;
        assert!(market.requests("/order?")[0].url.contains(&format!("outputMint={TIMBA}&")));

        route(&market.test.message(&format!("/start ba_{TIMBA}"), false)).await;
        assert_eq!(market.shown()["chat_id"], 7);
        assert!(market.text().contains("<b>To:</b> TIMBA"));
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_known_mint_can_be_bought() {
        let market = Market::open();
        // A ticker, SOL itself, and a mint that does not exist.
        for mint in ["TIMBA", "x", &WRAPPED_SOL_MINT.to_base58(), &Address([77; 32]).to_base58()] {
            press(&market, mint).await;
            assert_eq!((&answer(&market)["text"], &answer(&market)["show_alert"]), (&json!(UNAVAILABLE), &json!(true)));
        }
        assert!(market.test.tg.calls("sendMessage").is_empty());
        route(&market.test.message(&format!("/start ba_{}", Address([77; 32])), false)).await;
        assert_eq!(market.text(), UNAVAILABLE);
    }

    #[tokio::test(start_paused = true)]
    async fn a_closed_private_chat_must_be_opened_first() {
        let market = Market::open();
        let closed = "Forbidden: bot can't initiate conversation with a user";
        market.test.tg.refuse("sendMessage", 403, closed);
        press(&market, &TIMBA.to_base58()).await;
        let how = "I can’t DM you yet\n\nStart a private chat with the bot so I can share your balances.\n";
        let first = format!("{how}Open a private chat with the bot, tap Start, then tap Buy again.");
        assert_eq!(answer(&market)["text"], first);
        market.test.app.tg.identify().await.unwrap();
        market.test.tg.refuse("sendMessage", 403, closed);
        press(&market, &TIMBA.to_base58()).await;
        assert_eq!(answer(&market)["text"], format!("{how}Tap @timba_bot and press Start, then tap Buy again."));
    }

    #[tokio::test(start_paused = true)]
    async fn another_problem_names_the_way_through_the_wallet() {
        let market = Market::open();
        market.test.tg.refuse("sendMessage", 400, "Bad Request: strange");
        press(&market, &TIMBA.to_base58()).await;
        assert_eq!(answer(&market)["text"], FAILED);
        // Both messages to the private chat fail, and nothing else happens.
        (0..2).for_each(|_| market.test.tg.refuse("sendMessage", 400, "Bad Request: strange"));
        route(&market.test.message(&format!("/start ba_{TIMBA}"), false)).await;
        assert_eq!(market.test.tg.calls("sendMessage").len(), 3);
    }
}
