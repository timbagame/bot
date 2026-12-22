//! The wallet: balances, transfers, tips and the private key.

use std::sync::Arc;

use super::{not_ported, not_running};
use crate::app::App;
use crate::prompts::{Filling, Prompt};
use crate::telegram::{Ctx, MessageRef};

#[derive(Default)]
pub struct State {}

/// Connects to Solana before anything else starts: the program, the approved tokens, the oracle
/// and its token policy. The bot does not start after an error.
pub async fn start(app: &Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    not_running("wallet::start")
}

/// `/balance`, `/wallet` and `/start`, which can carry a payload such as `buy_<mint>`.
pub async fn open(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::open")
}

/// `/withdraw`
pub async fn withdraw(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::withdraw")
}

/// `/tip`
pub async fn tip(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::tip")
}

/// Shows one page of the wallet in place of the pressed menu.
pub async fn show(ctx: &Ctx, page: u32) -> anyhow::Result<()> {
    let _ = (ctx, page);
    not_ported("wallet::show")
}

/// Shows the wallet with balances read again.
pub async fn refresh(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::refresh")
}

pub async fn show_settings(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::show_settings")
}

pub async fn show_positions(ctx: &Ctx, page: u32, refresh: bool) -> anyhow::Result<()> {
    let _ = (ctx, page, refresh);
    not_ported("wallet::show_positions")
}

pub async fn show_send_menu(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::show_send_menu")
}

pub async fn show_wrap_menu(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::show_wrap_menu")
}

pub async fn show_unwrap_menu(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::show_unwrap_menu")
}

pub async fn ask_wrap_amount(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::ask_wrap_amount")
}

/// A preset amount to wrap, from `wrap_amount_<amount>`.
pub async fn choose_wrap_amount(ctx: &Ctx, amount: &str) -> anyhow::Result<()> {
    let _ = (ctx, amount);
    not_ported("wallet::choose_wrap_amount")
}

/// The ID is empty on buttons from before unwraps had one.
pub async fn confirm_unwrap(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("wallet::confirm_unwrap")
}

pub async fn confirm_wrap(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("wallet::confirm_wrap")
}

pub async fn choose_send_token(ctx: &Ctx, token: &str) -> anyhow::Result<()> {
    let _ = (ctx, token);
    not_ported("wallet::choose_send_token")
}

pub async fn choose_send_amount(ctx: &Ctx, choice: &str) -> anyhow::Result<()> {
    let _ = (ctx, choice);
    not_ported("wallet::choose_send_amount")
}

pub async fn confirm_send(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("wallet::confirm_send")
}

pub async fn cancel_send(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("wallet::cancel_send")
}

/// Asks before the private key is shown.
pub async fn warn_about_key(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::warn_about_key")
}

pub async fn show_key(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("wallet::show_key")
}

/// A reply to a prompt for an amount or an address. The prompt closes after `Ok`.
pub async fn fill_prompt(ctx: &Ctx, prompt: &Prompt, filling: &Filling, text: &str) -> anyhow::Result<()> {
    let _ = (ctx, prompt, filling, text);
    not_ported("wallet::fill_prompt")
}

/// Someone used the menu in this message, so its balances stay fresh for a while longer.
pub fn menu_used(ctx: &Ctx, at: MessageRef) {
    let _ = (ctx, at);
}

/// `initialize-referral-token-accounts`
pub async fn open_referral_accounts(app: &Arc<App>, mints: &[String]) -> anyhow::Result<()> {
    let _ = (app, mints);
    not_ported("wallet::open_referral_accounts")
}
