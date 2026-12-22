//! The buttons under a game: join, refund and close.

use alloy_primitives::{Address, B256};
use anyhow::{bail, ensure, Context};
use base64::prelude::{Engine, BASE64_URL_SAFE_NO_PAD};
use timba_protocol::evm::abi::{configCall, Game};
use timba_protocol::evm::actions::{evm_game_actions, EvmGameActions};
use timba_runtime::warn;

use super::body::Body;
use super::{Evm, UNAVAILABLE};
use crate::store::evm::{ActionKind, ActionPhase};
use crate::telegram::Ctx;

/// The data of a button, which has room for 64 bytes.
pub fn data(action: &str, game: &B256) -> String {
    format!("evm:{action}:{}", BASE64_URL_SAFE_NO_PAD.encode(game))
}

fn read(action: &str, game: &str) -> anyhow::Result<(ActionKind, B256)> {
    let kind = match action {
        "j" => ActionKind::Join,
        "r" => ActionKind::Refund,
        "c" => ActionKind::Close,
        _ => bail!("the button has another action"),
    };
    let game = BASE64_URL_SAFE_NO_PAD.decode(game).ok().and_then(|game| B256::try_from(game.as_slice()).ok());
    Ok((kind, game.context("the button names no game")?))
}

pub async fn press(ctx: &Ctx, evm: &Evm, action: &str, game: &str) -> anyhow::Result<()> {
    match add(ctx, evm, action, game).await {
        Ok(()) => ctx.answer("").await,
        Err(error) => {
            warn!("Could not start an action on an EVM game: {error:#}");
            ctx.alert(UNAVAILABLE).await;
        }
    }
    Ok(())
}

async fn add(ctx: &Ctx, evm: &Evm, action: &str, game: &str) -> anyhow::Result<()> {
    let (kind, id) = read(action, game)?;
    let (user, shown) = (ctx.require_user()?, ctx.at().context("the button has no message")?);
    let account = ctx.app.wallet.evm_signer(user)?.address();
    let game = evm.game(id).await?;
    let limits = evm.chain.call(evm.config.deployment.address, configCall {}).await?;
    let now = evm.chain.latest_block().await?.timestamp;
    let can = |account: Address| evm_game_actions(&game, Some(account), now, limits.buffer.into());
    ensure!(is_possible(kind, &game, &can(account), can), "the game does not allow it now");
    let invitation = evm.store.invitation(&id.to_string(), user)?;
    ensure!(kind != ActionKind::Join || !game.isPrivate || invitation.is_some(), "the player has no invitation");
    let invitation = invitation.map(|body| serde_json::from_str(&body).ok().context("an invitation is unreadable"));
    let body = Body { game: Some(id), invitation: invitation.transpose()?, ..Body::new() };
    evm.add(ctx.update.update_id.to_string(), user, shown, kind, &body, ActionPhase::New)
}

fn is_possible(kind: ActionKind, game: &Game, own: &EvmGameActions, can: impl Fn(Address) -> EvmGameActions) -> bool {
    match kind {
        ActionKind::Join => own.join,
        ActionKind::Refund => own.refund,
        // The bot first pays the players of an expired coinflip back, see `journal`.
        _ => own.close || own.creator && game.participants.first().is_some_and(|player| can(*player).refund),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::evm::testing::VALUES;
    use crate::testing::section;

    #[test]
    fn buttons_are_the_ones_of_the_typescript_bot() {
        let rows = section(VALUES, "buttons");
        assert_eq!(rows.len(), 9);
        for row in rows {
            let [action, game, button] = [0, 1, 2].map(|index| row[index].as_str().unwrap());
            let id: B256 = game.parse().unwrap();
            assert_eq!(data(action, &id), button);
            assert!(button.len() <= 64);
            let kind = match action {
                "j" => ActionKind::Join,
                "r" => ActionKind::Refund,
                _ => ActionKind::Close,
            };
            assert_eq!(read(action, button.rsplit(':').next().unwrap()).unwrap(), (kind, id));
        }
        assert!(read("x", "AAAA").is_err());
    }
}
