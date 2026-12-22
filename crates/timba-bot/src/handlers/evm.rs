//! Games on the EVM chain. They run only when `EVM_BOT_CONFIG_FILE` names their configuration.

use super::not_ported;
use crate::telegram::Ctx;

#[derive(Default)]
pub struct State {}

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
