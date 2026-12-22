//! Swaps between tokens, through Jupiter. The files follow the way of a swap: [`menus`] ask what to
//! swap, [`quote`] finds the price, [`execute`] runs a confirmed swap with the transaction of an
//! [`offer`].

mod alert;
mod execute;
mod jupiter;
mod menus;
mod offer;
mod problem;
mod quote;
mod side;
mod sponsor;
#[cfg(test)]
mod testing;
mod texts;

pub use side::Side;

use std::sync::Arc;

use timba_runtime::error;
use timba_runtime::solana::Keypair;

use super::not_ported;
use crate::app::App;
use crate::cache::Cache;
use crate::prompts::{Filling, Prompt, PromptKind};
use crate::telegram::timed::Timed;
use crate::telegram::Ctx;
use crate::tokens::Token;
use jupiter::{Terms, Trade};
use offer::Offer;
use quote::{Ask, Quote};

/// The most prices to remember.
const KEPT_OFFERS: usize = 1_000;

pub struct State {
    /// The tokens behind the IDs in buttons.
    picked: Timed<String, Token>,
    /// Quotes that wait for the user. The button of one is claimed once.
    quotes: Timed<String, Quote>,
    /// Swaps without a price, because Jupiter did not answer.
    retries: Timed<String, Ask>,
    offers: Cache<(Trade, Terms), Offer>,
    running: execute::Running,
}

impl Default for State {
    fn default() -> Self {
        Self {
            picked: Timed::default(),
            quotes: Timed::default(),
            retries: Timed::default(),
            offers: Cache::new(KEPT_OFFERS),
            running: execute::Running::default(),
        }
    }
}

/// Tokens that the bot may swap for SOL, so that a wallet can pay the fees of a game.
pub struct TopUp<'a> {
    pub key: &'a Arc<Keypair>,
    pub token: &'a Token,
    /// The most tokens to swap, in base units. The stake of the game is not in it.
    pub spare: u64,
    /// The SOL that the wallet needs after the swap.
    pub lamports: u64,
}

/// Swaps as few tokens as possible for the missing SOL, and waits for the confirmation. The
/// caller reads the balances again. An error is a text for the user in HTML.
pub async fn top_up(app: &App, order: TopUp<'_>) -> Result<(), String> {
    let _ = (app, order.key, order.token, order.spare, order.lamports);
    not_ported("swaps::top_up").map_err(|error| {
        error!("❌ No swap for the fees of a game: {error}");
        "Unable to top up SOL balance automatically. Add SOL manually and try again.".into()
    })
}

pub async fn show_menu(ctx: &Ctx) -> anyhow::Result<()> {
    menus::show_sources(ctx).await
}

pub async fn choose_from(ctx: &Ctx, from: &str) -> anyhow::Result<()> {
    menus::show_targets(ctx, from).await
}

pub async fn choose_to(ctx: &Ctx, from: &str, to: &str) -> anyhow::Result<()> {
    menus::choose_target(ctx, from, to).await
}

pub async fn choose_amount(ctx: &Ctx, from: &str, to: &str, amount: &str) -> anyhow::Result<()> {
    menus::choose_amount(ctx, from, to, amount).await
}

pub async fn confirm(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    execute::confirm(ctx, id).await
}

/// Finishes the swaps that a stop or an outage interrupted.
pub async fn recover(app: Arc<App>) -> anyhow::Result<()> {
    execute::recover(app).await
}

/// Asks for a price again after Jupiter did not answer.
pub async fn retry(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    menus::retry(ctx, id).await
}

/// Opens the swap in private for a token from a buy alert.
pub async fn open_from_alert(ctx: &Ctx, mint: &str) -> anyhow::Result<()> {
    alert::open(ctx, mint).await;
    Ok(())
}

/// A reply to a prompt for a token or an amount. The prompt closes after `Ok`.
pub async fn fill_prompt(ctx: &Ctx, prompt: &Prompt, filling: &Filling, text: &str) -> anyhow::Result<()> {
    let ctx = &ctx.while_wanted(filling.current_check());
    if let PromptKind::SwapToken { from } = &prompt.kind {
        menus::use_token(ctx, prompt, from, text).await?;
    }
    if let PromptKind::SwapAmount { from, to } = &prompt.kind {
        menus::use_amount(ctx, prompt, from, to, text).await?;
    }
    Ok(())
}

/// `show-swap-stats`
pub fn print_stats(app: &App) -> anyhow::Result<()> {
    let _ = app;
    not_ported("swaps::print_stats")
}
