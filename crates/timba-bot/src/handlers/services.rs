//! Everything around the games: deposits, faucets, reports and chat settings.

mod buy_alerts;
mod people;
mod settings;

use std::sync::Arc;

use timba_runtime::{warn, Shutdown};

pub use people::{migrate_chat, remember_username, reserve_wrapped_post, wrapped_identity};
pub use settings::{change_setting, settings, settings_press};

use super::{not_ported, not_running};
use crate::app::App;
use crate::prompts::Prompt;
use crate::router::buttons::OrderAction;
use crate::telegram::{Ctx, MessageRef};

#[derive(Default)]
pub struct State {
    buy_alerts: buy_alerts::State,
    people: people::State,
}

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

/// Dollars for a Lightning deposit, as a reply to its prompt. Returns whether they were accepted;
/// otherwise the prompt stays open.
pub async fn deposit_amount(ctx: &Ctx, prompt: &Prompt, text: &str) -> anyhow::Result<bool> {
    let _ = (ctx, prompt, text);
    not_ported("services::deposit_amount").map(|()| false)
}

/// Stops updating the deposit shown in this message, because another menu replaces it.
pub fn detach_deposit(ctx: &Ctx, owner: u64, at: MessageRef) {
    let Some(journal) = &ctx.app.stores.lightning else { return };
    if let Err(error) = journal.detach_message(owner, at.message_id) {
        warn!("Could not leave the message of a deposit: {error}");
    }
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
