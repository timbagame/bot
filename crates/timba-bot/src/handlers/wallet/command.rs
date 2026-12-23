//! What the commands that pay from a wallet share: the amount, its token, and the money for it.

use timba_protocol::Address;
use timba_runtime::{error, warn};

use super::pay::{self, Order, Transfer};
use crate::app::App;
use crate::format::escape_html;
use crate::telegram::{harmless, Ctx, Outgoing};
use crate::tokens::{Amount, Purpose};
use crate::wallet::{PaymentProblem, WalletError};

const BAD_AMOUNT: &str = "Please provide a valid amount greater than 0.";

/// Tells only the sender why a command does nothing. `html` is for the user.
pub(super) async fn refuse(ctx: &Ctx, html: impl Into<String>) -> anyhow::Result<()> {
    ctx.reply_to_sender(Outgoing::html(html)).await?;
    Ok(())
}

/// The amount in `args[at]`, with the token after it or the one of the chat. `None` after the user
/// read why there is none.
pub(super) async fn amount(ctx: &Ctx, args: &[&str], at: usize) -> anyhow::Result<Option<Amount>> {
    let app = &ctx.app;
    let chat = ctx.chat_id().map(|chat| app.stores.chats.default_token(chat)).transpose()?.flatten();
    match app.tokens.amount(&app.prices, Purpose::Transfer, chat.as_ref(), args, at).await {
        Ok(amount) => Ok(Some(amount)),
        Err(problem) => refuse(ctx, problem.html(BAD_AMOUNT)).await.map(|()| None),
    }
}

pub(super) fn transfer(to: Address, amount: &Amount) -> Transfer {
    match amount.token.native {
        true => Transfer::Sol { to, lamports: amount.units },
        false => {
            let (mint, decimals) = (amount.token.mint, amount.token.decimals);
            Transfer::Token { to, mint, amount: amount.units, decimals }
        }
    }
}

/// Whether a payment can start.
enum Funds {
    /// What the user must know about the token, as HTML lines.
    Enough(String),
    TooLow,
    Blocked(&'static str),
}

async fn read_funds(app: &App, owner: u64, amount: &Amount) -> Result<Funds, WalletError> {
    let (wallet, token) = (&app.wallet, &amount.token);
    let owner = wallet.address(owner)?;
    if token.native {
        let is_enough = wallet.fresh_sol_balance(&owner).await? >= amount.units;
        return Ok(if is_enough { Funds::Enough(String::new()) } else { Funds::TooLow });
    }
    if wallet.token_balance(&owner, &token.mint).await? < amount.units {
        return Ok(Funds::TooLow);
    }
    let review = wallet.review_token(&token.mint).await?;
    if let Some(reason) = review.blocked {
        return Ok(Funds::Blocked(reason));
    }
    Ok(Funds::Enough(review.warnings.iter().map(|warning| format!("\n\n⚠️ {}", escape_html(warning))).collect()))
}

/// Checks that the wallet can pay an amount. Returns what the user must know about the token, as
/// HTML that follows a text, or `None` after the user read why the wallet cannot pay.
pub(super) async fn check_funds(ctx: &Ctx, owner: u64, amount: &Amount) -> anyhow::Result<Option<String>> {
    let problem = match read_funds(&ctx.app, owner, amount).await {
        Ok(Funds::Enough(warnings)) => return Ok(Some(warnings)),
        Ok(Funds::TooLow) => {
            let ticker = harmless(&amount.token.ticker);
            let text = format!("❌ Not enough {ticker}. Deposit more with /deposit or lower the amount.");
            ctx.reply_to_sender(Outgoing::text(text)).await?;
            return Ok(None);
        }
        Ok(Funds::Blocked(reason)) => format!("❌ {reason}"),
        Err(error) => {
            error!("Could not check a wallet before a payment: {error}");
            pay::explain(&ctx.app, &error).await
        }
    };
    refuse(ctx, problem).await.map(|()| None)
}

/// Makes the payment of a command. When it cannot start, the user reads that nothing was paid.
pub(super) async fn pay(ctx: &Ctx, order: Order) -> anyhow::Result<()> {
    if let Err(error) = pay::run(ctx, order).await {
        error!("Could not start a payment: {error:#}");
        let fees = ctx.app.wallet.fee_budget().await;
        // A chat that refuses the first message also refuses this one.
        if let Err(error) = refuse(ctx, PaymentProblem::Unknown.text(&fees)).await {
            warn!("Could not tell a user that a payment did not start: {error:#}");
        }
    }
    Ok(())
}
