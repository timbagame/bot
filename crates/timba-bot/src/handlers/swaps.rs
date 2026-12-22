//! Swaps between tokens.

use std::sync::Arc;

use timba_runtime::error;
use timba_runtime::solana::Keypair;

use super::not_ported;
use crate::app::App;
use crate::prompts::{Filling, Prompt};
use crate::telegram::Ctx;
use crate::tokens::Token;

#[derive(Default)]
pub struct State {}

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
    let _ = ctx;
    not_ported("swaps::show_menu")
}

pub async fn choose_from(ctx: &Ctx, from: &str) -> anyhow::Result<()> {
    let _ = (ctx, from);
    not_ported("swaps::choose_from")
}

pub async fn choose_to(ctx: &Ctx, from: &str, to: &str) -> anyhow::Result<()> {
    let _ = (ctx, from, to);
    not_ported("swaps::choose_to")
}

pub async fn choose_amount(ctx: &Ctx, from: &str, to: &str, amount: &str) -> anyhow::Result<()> {
    let _ = (ctx, from, to, amount);
    not_ported("swaps::choose_amount")
}

pub async fn confirm(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("swaps::confirm")
}

/// Asks for a new quote after one expired.
pub async fn retry(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("swaps::retry")
}

/// Opens the swap in private for a token from a buy alert.
pub async fn open_from_alert(ctx: &Ctx, mint: &str) -> anyhow::Result<()> {
    let _ = (ctx, mint);
    not_ported("swaps::open_from_alert")
}

/// A reply to a prompt for a token or an amount. The prompt closes after `Ok`.
pub async fn fill_prompt(ctx: &Ctx, prompt: &Prompt, filling: &Filling, text: &str) -> anyhow::Result<()> {
    let _ = (ctx, prompt, filling, text);
    not_ported("swaps::fill_prompt")
}

/// `show-swap-stats`
pub fn print_stats(app: &App) -> anyhow::Result<()> {
    let _ = app;
    not_ported("swaps::print_stats")
}
