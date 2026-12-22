//! Everything around the games: deposits, faucets, reports and chat settings.

mod buy_alerts;
mod deposits;
mod faucets;
mod people;
mod settings;

use std::sync::Arc;

use timba_runtime::{warn, Shutdown};

pub use deposits::{
    abandon_deposit, ask_lightning_amount, choose_lightning_amount, deposit_amount, follow_deposits, lightning_order,
    print_open_deposits, refuse_lightning_sats, show_deposit_menu, show_lightning_deposit, show_solana_deposit,
};
pub use faucets::{cancel_faucet, claim_faucet, expire_faucets, faucet};
pub use people::{migrate_chat, remember_username, reserve_wrapped_post, wrapped_identity};
pub use settings::{change_setting, settings, settings_press};

use super::{not_ported, not_running};
use crate::app::App;
use crate::telegram::{Ctx, MessageRef};

#[derive(Default)]
pub struct State {
    buy_alerts: buy_alerts::State,
    deposits: deposits::State,
    faucets: faucets::State,
    people: people::State,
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

/// Turns the fee tokens of the operator into SOL when it has little.
pub async fn sweep_fees(app: Arc<App>) -> anyhow::Result<()> {
    let _ = app;
    Ok(())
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

pub async fn show_finance(ctx: &Ctx, period: &str) -> anyhow::Result<()> {
    let _ = (ctx, period);
    not_ported("services::show_finance")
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
