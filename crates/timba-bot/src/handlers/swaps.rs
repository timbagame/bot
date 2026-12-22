//! Swaps between tokens.

pub mod jupiter;

use super::not_ported;
use crate::app::App;
use crate::prompts::{Filling, Prompt};
use crate::telegram::Ctx;

#[derive(Default)]
pub struct State {}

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
