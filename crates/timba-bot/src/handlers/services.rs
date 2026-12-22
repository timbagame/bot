//! Everything around the games: deposits, faucets, reports and chat settings.

use std::sync::Arc;

use timba_runtime::Shutdown;

use super::{not_ported, not_running};
use crate::app::App;
use crate::prompts::{ChatSetting, Filling, Prompt};
use crate::router::buttons::OrderAction;
use crate::telegram::{Ctx, MessageRef};
use crate::wrapped::Identity;

#[derive(Default)]
pub struct State {}

/// Follows open Lightning deposits until the shutdown. Without a configuration it only waits.
pub async fn follow_deposits(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    let _ = app;
    not_running("services::follow_deposits")?;
    shutdown.wait().await;
    Ok(())
}

/// Fills the finance history with old transactions until the shutdown.
pub async fn fill_finance_history(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    let _ = app;
    not_running("services::fill_finance_history")?;
    shutdown.wait().await;
    Ok(())
}

/// Posts token buys to the chats that asked for them, until the shutdown.
pub async fn follow_buys(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    let _ = app;
    not_running("services::follow_buys")?;
    shutdown.wait().await;
    Ok(())
}

/// Ends the faucets whose time is over. Runs every minute.
pub async fn expire_faucets(app: Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}

/// Turns the fee tokens of the operator into SOL when it has little.
pub async fn sweep_fees(app: Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
}

/// `/deposit`
pub async fn deposit(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::deposit")
}

/// `/faucet`
pub async fn faucet(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::faucet")
}

/// `/settings`
pub async fn settings(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::settings")
}

/// `/finance`
pub async fn finance(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::finance")
}

/// `/status`
pub async fn status(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::status")
}

/// `/oracle`
pub async fn oracle(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::oracle")
}

pub async fn show_deposit_menu(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::show_deposit_menu")
}

pub async fn show_solana_deposit(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::show_solana_deposit")
}

pub async fn show_lightning_deposit(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::show_lightning_deposit")
}

pub async fn ask_lightning_amount(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::ask_lightning_amount")
}

pub async fn choose_lightning_amount(ctx: &Ctx, usd: &str) -> anyhow::Result<()> {
    let _ = (ctx, usd);
    not_ported("services::choose_lightning_amount")
}

/// A button from when amounts were in sats, which are never read as dollars.
pub async fn refuse_lightning_sats(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    not_ported("services::refuse_lightning_sats")
}

pub async fn lightning_order(ctx: &Ctx, action: OrderAction, id: &str) -> anyhow::Result<()> {
    let _ = (ctx, action, id);
    not_ported("services::lightning_order")
}

pub async fn claim_faucet(ctx: &Ctx, id: u64) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("services::claim_faucet")
}

pub async fn cancel_faucet(ctx: &Ctx, id: u64) -> anyhow::Result<()> {
    let _ = (ctx, id);
    not_ported("services::cancel_faucet")
}

pub async fn show_finance(ctx: &Ctx, period: &str) -> anyhow::Result<()> {
    let _ = (ctx, period);
    not_ported("services::show_finance")
}

/// A press on a chat settings button, with the data after `chat_defaults_`.
pub async fn settings_press(ctx: &Ctx, choice: &str) -> anyhow::Result<()> {
    let _ = (ctx, choice);
    not_ported("services::settings_press")
}

/// A new value for a chat setting: a text, or media in the message of the update. The prompt
/// closes after `Ok`.
pub async fn change_setting(ctx: &Ctx, setting: ChatSetting, prompt: &Prompt, filling: &Filling) -> anyhow::Result<()> {
    let _ = (ctx, setting, prompt, filling);
    not_ported("services::change_setting")
}

/// What the bot knows about a player for Timba Wrapped, with their tips of the year until `cutoff`
/// in Unix seconds. `None` when they have no wallet.
pub fn wrapped_identity(app: &App, user_id: u64, cutoff: i64) -> anyhow::Result<Option<Identity>> {
    let _ = (app, user_id, cutoff);
    not_ported("services::wrapped_identity").map(|()| None)
}

/// Remembers that the Wrapped post goes to this group. `false` when it already went there.
pub fn reserve_wrapped_post(app: &App, group: i64) -> anyhow::Result<bool> {
    let _ = (app, group);
    not_ported("services::reserve_wrapped_post").map(|()| false)
}

/// Dollars for a Lightning deposit, as a reply to its prompt. Returns whether they were accepted;
/// otherwise the prompt stays open.
pub async fn deposit_amount(ctx: &Ctx, prompt: &Prompt, text: &str) -> anyhow::Result<bool> {
    let _ = (ctx, prompt, text);
    not_ported("services::deposit_amount").map(|()| false)
}

/// Stops updating the deposit shown in this message, because another menu replaces it.
pub fn detach_deposit(ctx: &Ctx, owner: u64, at: MessageRef) {
    let _ = (ctx, owner, at);
}

/// Remembers the `@username` of a sender for commands that name them, or forgets the old ones
/// when they have none now.
pub fn remember_username(ctx: &Ctx, user_id: u64, username: Option<&str>) {
    let _ = (ctx, user_id, username);
}

/// Moves everything stored for a chat to the ID it got when it became a supergroup.
pub fn migrate_chat(ctx: &Ctx, old: i64, new: i64) -> anyhow::Result<()> {
    let _ = (ctx, old, new);
    not_ported("services::migrate_chat")
}

/// `sweep-to-sol`: swaps every token of the operator that is worth more than $5.
pub async fn sweep_everything(app: &Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    not_ported("services::sweep_everything")
}

/// `lightning list`
pub fn print_open_deposits(app: &App) -> anyhow::Result<()> {
    let _ = app;
    not_ported("services::print_open_deposits")
}

/// `lightning abandon`: closes a request whose answer never came.
pub fn abandon_deposit(app: &App, id: &str, reason: &str) -> anyhow::Result<()> {
    let _ = (app, id, reason);
    not_ported("services::abandon_deposit")
}
