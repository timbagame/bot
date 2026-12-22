//! Games on the EVM chain. They run only when `EVM_BOT_CONFIG_FILE` names their configuration.

use std::sync::Arc;

use timba_runtime::Shutdown;

use super::{not_ported, not_running};
use crate::app::App;
use crate::jobs::Jobs;
use crate::telegram::Ctx;

#[derive(Default)]
pub struct State {}

/// Starts the EVM games when there is a configuration. Everything that repeats runs in `jobs`.
pub async fn start(app: &Arc<App>, jobs: &Jobs, shutdown: &Shutdown) -> anyhow::Result<()> {
    let _ = (app, jobs, shutdown);
    not_running("evm::start")
}

/// The EVM chain of a chat that plays on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatNetwork {
    pub name: String,
    /// The token that the chat chose.
    pub token: Option<String>,
}

/// `None` for a chat that plays on Solana.
pub fn chat_network(app: &App, chat_id: i64) -> Option<ChatNetwork> {
    let _ = (app, chat_id);
    None
}

/// Takes a message that belongs to the EVM bot: a game command in a chat that plays on the EVM
/// chain, a reply to one of its setups, or one of its own commands. Returns whether it did.
///
/// Its own commands are `/evm`, `/ecf`, `/egiveaway`, `/einvite` and `/ewithdraw`, with grammY's
/// rules: a `bot_command` entity at the start, the name in exact case, `@botname` in any case.
pub async fn message(ctx: &Ctx) -> anyhow::Result<bool> {
    let _ = ctx;
    Ok(false)
}

/// A press on any `evm:`, `evm_wallet_`, `evs:`, `game_choice:`, `game_network` or `game_token:`
/// button.
pub async fn press(ctx: &Ctx, data: &str) -> anyhow::Result<()> {
    let _ = (ctx, data);
    not_ported("evm::press")
}
