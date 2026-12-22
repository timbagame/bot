//! The settings of a chat: on which chain it plays, and with which token.

use timba_runtime::warn;

use super::token::find;
use super::Evm;
use crate::keyboards::Keyboard;
use crate::store::evm::Network;
use crate::telegram::{Ctx, Outgoing};

/// The chat whose settings this user can change. Others get an answer with the reason.
async fn managed_chat(ctx: &Ctx, setting: &str) -> anyhow::Result<Option<i64>> {
    let (Some(chat), Some(user)) = (ctx.chat_id(), ctx.user_id()) else { return Ok(None) };
    if ctx.is_private() || ctx.app.tg.is_chat_admin(chat, user).await? {
        return Ok(Some(chat));
    }
    ctx.answer(&format!("Only group admins can change the {setting}.")).await;
    Ok(None)
}

/// Shows the network of a chat, after the change to `chosen`.
pub async fn press(ctx: &Ctx, evm: &Evm, chosen: Option<Network>) -> anyhow::Result<()> {
    let Some(chat) = managed_chat(ctx, "network").await? else { return Ok(()) };
    if let Some(network) = chosen {
        evm.store.set_network(chat, network)?;
    }
    ctx.answer("").await;
    let name = match evm.store.network(chat)? {
        Network::Solana => "Solana",
        Network::Evm => &evm.config.name,
    };
    let text = format!(
        "Network: {name}\nThis applies to new commands. Existing games and pending transactions stay on their \
         original network."
    );
    let networks = Keyboard::new().text("Solana", "game_network:solana").text(&evm.config.name, "game_network:evm");
    ctx.reply(Outgoing::text(text).keyboard(networks.build())).await?;
    Ok(())
}

/// Shows the default token of a chat, after the change to the one with this address.
pub async fn press_token(ctx: &Ctx, evm: &Evm, chosen: Option<&str>) -> anyhow::Result<()> {
    let Some(chat) = managed_chat(ctx, "token").await? else { return Ok(()) };
    match menu(evm, chat, chosen).await {
        Ok(menu) => {
            ctx.answer("").await;
            ctx.reply(menu).await?;
        }
        Err(error) => {
            warn!("Could not show the EVM tokens: {error:#}");
            ctx.answer("Token settings are temporarily unavailable.").await;
        }
    }
    Ok(())
}

async fn menu(evm: &Evm, chat: i64, chosen: Option<&str>) -> anyhow::Result<Outgoing> {
    let tokens = evm.tokens().await?;
    if let Some(chosen) = chosen {
        let token = find(&tokens, chosen).ok_or_else(|| anyhow::anyhow!("the token is gone"))?;
        evm.store.set_token(chat, &token.address.to_string())?;
        evm.store.set_network(chat, Network::Evm)?;
    }
    let symbol = evm.default_token(&tokens, chat)?.map_or("none", |token| &token.symbol);
    let add = |keyboard: Keyboard, token: &super::token::Token| {
        keyboard.text(&token.symbol, format!("game_token:{}", token.address)).row()
    };
    let text = format!("Default token on {}: {symbol}\nChoose a token for new games.", evm.config.name);
    Ok(Outgoing::text(text).keyboard(tokens.iter().fold(Keyboard::new(), add).build()))
}
