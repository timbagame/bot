//! `/withdraw ADDRESS AMOUNT TOKEN`: a proposal that its user confirms.

use alloy_primitives::Address;
use anyhow::{ensure, Context};
use timba_protocol::evm::schema::parse_address;
use timba_runtime::warn;

use super::body::Body;
use super::commands::words;
use super::token::{parse_units, Decimal};
use super::{show_buttons, Evm, UNAVAILABLE};
use crate::keyboards::Keyboard;
use crate::store::evm::{ActionKind, ActionPhase};
use crate::telegram::{Ctx, MessageRef};

/// The coin that pays the fees of the chain, which a wallet can also withdraw.
pub const COIN: &str = "ETH";
pub const COIN_DECIMALS: u8 = 18;
/// A proposal is for the moment, in milliseconds.
const PROPOSAL_LIFE: i64 = 300_000;

/// The words of a withdrawal.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Request<'a> {
    address: &'a str,
    amount: &'a str,
    /// `None` means the coin.
    pub symbol: Option<&'a str>,
}

impl<'a> Request<'a> {
    /// `/withdraw ADDRESS AMOUNT [SYMBOL]`
    pub fn address_first(args: &'a str) -> Self {
        let mut words = words(args);
        let mut next = || words.next();
        Self { address: next().unwrap_or_default(), amount: next().unwrap_or_default(), symbol: next() }
    }

    /// `/ewithdraw SYMBOL AMOUNT ADDRESS`
    pub fn symbol_first(args: &'a str) -> Self {
        let mut words = words(args);
        let mut next = || words.next();
        Self { symbol: next(), amount: next().unwrap_or_default(), address: next().unwrap_or_default() }
    }
}

pub async fn explain(ctx: &Ctx, evm: &Evm) -> anyhow::Result<()> {
    ctx.answer("").await;
    if ctx.is_private() {
        let name = &evm.config.name;
        let text = format!(
            "To withdraw on {name}, use /withdraw ADDRESS AMOUNT TOKEN. You will review the destination and amount \
             before confirming."
        );
        ctx.reply(text).await?;
    }
    Ok(())
}

pub async fn propose(ctx: &Ctx, evm: &Evm, user: u64, request: &Request<'_>) -> anyhow::Result<()> {
    if !ctx.is_private() {
        return Ok(());
    }
    if let Err(error) = offer(ctx, evm, user, request).await {
        warn!("Could not propose an EVM withdrawal: {error:#}");
        ctx.reply("Use /withdraw ADDRESS AMOUNT TOKEN in private chat.").await?;
    }
    Ok(())
}

/// An address in one case, or in two that match its checksum. A mistake in one digit changes the
/// checksum.
fn destination(text: &str) -> Option<Address> {
    let address = parse_address(text)?;
    let has = |is_case: fn(&u8) -> bool| text.bytes().skip(2).any(|byte| is_case(&byte));
    let is_mixed = has(u8::is_ascii_lowercase) && has(u8::is_ascii_uppercase);
    (!is_mixed || address.to_string() == text).then_some(address)
}

/// `5` or `0.5`. Without a digit on each side of the point the amount can be a mistake.
fn is_plain_number(text: &str) -> bool {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, "0"));
    [whole, fraction].iter().all(|digits| !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()))
}

async fn offer(ctx: &Ctx, evm: &Evm, user: u64, request: &Request<'_>) -> anyhow::Result<()> {
    let id = ctx.update.update_id.to_string();
    if let Some(action) = evm.store.action(&id)? {
        // Telegram can deliver a command again. Its proposal can lack the buttons.
        let at = MessageRef { chat_id: action.chat, message_id: action.message };
        if action.phase == ActionPhase::Proposal {
            show_buttons(&ctx.app, at, choices(&id)).await?;
        }
        return Ok(());
    }
    let Request { address, amount, symbol } = *request;
    let symbol = symbol.unwrap_or(COIN);
    let is_coin = symbol.eq_ignore_ascii_case(COIN);
    let tokens = evm.tokens().await?;
    let token = tokens.iter().find(|token| token.symbol.eq_ignore_ascii_case(symbol));
    let (symbol, decimals) = match token {
        _ if is_coin => (COIN, COIN_DECIMALS),
        token => token.map(|token| (token.symbol.as_str(), token.decimals)).context("unknown token")?,
    };
    ensure!(is_plain_number(amount), "the amount is not a number");
    let recipient = destination(address).context("the address is not valid")?;
    let units = parse_units(amount, decimals).filter(|units| !units.is_zero()).context("no such amount")?;
    if evm.store.is_busy(user)? {
        ctx.reply(evm.busy_text()).await?;
        return Ok(());
    }
    let name = &evm.config.name;
    let text = format!(
        "Withdraw {amount} {symbol} on {name} to {recipient}? Network fees are paid from this wallet's ETH balance."
    );
    let shown = MessageRef::from(&ctx.reply(text).await?);
    let body = Body {
        token: token.map(|token| token.address),
        native: Some(is_coin),
        amount: Some(Decimal(units)),
        recipient: Some(recipient),
        ..Body::new()
    };
    evm.add(id.clone(), user, shown, ActionKind::Withdraw, &body, ActionPhase::Proposal)?;
    Ok(show_buttons(&ctx.app, shown, choices(&id)).await?)
}

/// The buttons of a proposal. They come after the proposal is in the database.
fn choices(id: &str) -> Keyboard {
    Keyboard::new().text("Confirm withdrawal", format!("evm:w:{id}")).text("Cancel", format!("evm:x:{id}"))
}

/// The answer to a proposal.
pub async fn answer(ctx: &Ctx, evm: &Evm, id: &str, is_confirmed: bool) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let proposal = evm.store.action(id)?.filter(|action| {
        action.phase == ActionPhase::Proposal && action.user == user && Some(action.chat) == ctx.chat_id()
    });
    let Some(mut action) = proposal else {
        ctx.alert(UNAVAILABLE).await;
        return Ok(());
    };
    let mut body = Body::parse(&action.body)?;
    action.phase = ActionPhase::Failed;
    if is_confirmed && body.age() <= PROPOSAL_LIFE {
        if evm.store.is_busy(user)? {
            ctx.alert(UNAVAILABLE).await;
            return Ok(());
        }
        // From now on the bot has time to sign it.
        body.created_at = Body::new().created_at;
        action.body = body.json();
        action.phase = ActionPhase::New;
    }
    evm.store.update(&action)?;
    if let Some(at) = ctx.at() {
        if let Err(error) = show_buttons(&ctx.app, at, Keyboard::new()).await {
            warn!("Could not remove the buttons of a withdrawal: {error}");
        }
    }
    ctx.answer("").await;
    Ok(())
}
