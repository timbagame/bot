//! `/invite GAME_ID TELEGRAM_ID` lets someone join a private game.

use anyhow::{ensure, Context};
use serde_json::json;
use timba_protocol::evm::schema::parse_bytes32;
use timba_runtime::warn;

use super::commands::words;
use super::journal::SIGNATURE_LIFE;
use super::Evm;
use crate::app::App;
use crate::telegram::Ctx;

pub async fn invite(ctx: &Ctx, evm: &Evm, user: u64, args: &str) -> anyhow::Result<()> {
    let text = match save(&ctx.app, evm, user, args).await {
        Ok(()) => "Invitation saved for five minutes. The invited player can use the game's Join button.",
        Err(error) => {
            warn!("Could not invite a player to an EVM game: {error:#}");
            "Only the creator can invite a Telegram ID to an open private game. Use /invite GAME_ID TELEGRAM_ID."
        }
    };
    ctx.reply(text).await?;
    Ok(())
}

async fn save(app: &App, evm: &Evm, user: u64, args: &str) -> anyhow::Result<()> {
    let mut words = words(args);
    let game = words.next().and_then(parse_bytes32).context("the game ID is not valid")?;
    let player: u64 = words.next().context("nobody is named")?.parse().context("the Telegram ID is not valid")?;
    let (creator, invited) = (app.wallet.evm_signer(user)?, app.wallet.evm_signer(player)?);
    ensure!(evm.game(game).await?.creator == creator.address(), "someone else created the game");
    let deadline = evm.chain.latest_block().await?.timestamp.saturating_add(SIGNATURE_LIFE);
    let deployment = &evm.config.deployment;
    let invitation = evm.oracle.invite(deployment, &creator, game, invited.address(), deadline).await?;
    Ok(evm.store.invite(&game.to_string(), player, &json!(invitation).to_string())?)
}
