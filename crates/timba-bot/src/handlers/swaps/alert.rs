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
    let result = ctx.with_grace("", send_amounts(ctx, mint)).await;
    let is_press = ctx.callback().is_some();
    let Err(error) = result else {
        if is_press {
            ctx.answer("Swap opened in your private chat.").await;
        }
        return;
    };
    warn!("Could not open the swap of a buy alert: {error:#}");
    let text = match error.downcast_ref::<TgError>() {
        Some(error) if error.is_private_chat_closed() => start_first(ctx),
        _ => written_text(&error).unwrap_or(FAILED).to_string(),
    };
    if is_press {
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
