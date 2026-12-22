//! The balances of an EVM wallet.

use anyhow::Context;
use futures::future::try_join_all;
use timba_runtime::warn;

use super::token::format_units;
use super::withdraw::{COIN, COIN_DECIMALS};
use super::Evm;
use crate::app::App;
use crate::format::{copyable, escape_html, symbols};
use crate::keyboards::evm_wallet;
use crate::telegram::{Ctx, Outgoing};

/// The most balances of the menu, as in the Solana wallet.
const BALANCES: usize = 8;
/// The most UTF-16 units below a picture, because the menu can replace one.
const MAX_LENGTH: usize = 1_024;

pub async fn show(ctx: &Ctx, evm: &Evm) -> anyhow::Result<()> {
    if !ctx.is_private() {
        ctx.reply("Open a private chat with me and use /balance to view your wallet.").await?;
        return Ok(());
    }
    let user = ctx.require_user()?;
    match caption(&ctx.app, evm, user).await {
        Ok(caption) => ctx.show(Outgoing::html(caption).keyboard(evm_wallet())).await.map(drop)?,
        Err(error) => {
            warn!("Could not read an EVM wallet: {error:#}");
            ctx.reply(format!("{} wallet is temporarily unavailable.", evm.config.name)).await?;
        }
    }
    Ok(())
}

async fn caption(app: &App, evm: &Evm, user: u64) -> anyhow::Result<String> {
    let tokens = evm.tokens().await?;
    let owner = app.wallet.evm_signer(user)?.address();
    let coin = evm.chain.balance(owner).await.context("the coin")?;
    let mut lines = vec![(COIN, String::new(), format_units(coin, COIN_DECIMALS))];
    let balances = tokens.iter().map(|token| evm.chain.token_balance(token.address, owner));
    for (token, balance) in tokens.iter().zip(try_join_all(balances).await?) {
        lines.push((&token.symbol, token.address.to_string(), token.amount(balance)));
    }
    let names: Vec<(&str, &str)> = lines.iter().map(|(symbol, address, _)| (*symbol, address.as_str())).collect();
    let owner = copyable(&owner.to_string());
    let mut text = format!("{} address 🔎\n\n{owner} (Tap to copy)\n", evm.config.name);
    let length = |text: &str| text.encode_utf16().count();
    for (name, (_, _, amount)) in symbols(&names).iter().zip(&lines).take(BALANCES) {
        let line = format!("\n{}: {}", escape_html(name), copyable(amount));
        if length(&text) + length(&line) > MAX_LENGTH {
            break;
        }
        text += &line;
    }
    Ok(text)
}
