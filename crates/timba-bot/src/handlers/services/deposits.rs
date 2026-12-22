//! Deposits: the address of the wallet, and Lightning payments that arrive as SOL.

mod fixedfloat;
mod market;
mod orders;
mod qr;
mod text;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use anyhow::Context;
use serde_json::json;
use timba_runtime::error;
use timba_runtime::time::now_ms;

pub use orders::follow_deposits;

use crate::app::App;
use crate::prompts::{Prompt, PromptKind};
use crate::router::buttons::OrderAction;
use crate::store::lightning::{Deposit, DepositState, Journal, NewDeposit};
use crate::store::readable;
use crate::telegram::{Ctx, MessageRef, Outgoing, Place, Shown, TgError};
use fixedfloat::{FixedFloat, Problem};

#[derive(Default)]
pub struct State {
    budget: fixedfloat::Budget,
}

/// What Lightning deposits need. It exists only when they are on.
struct Lightning<'a> {
    app: &'a Arc<App>,
    journal: &'a Journal,
    fixedfloat: FixedFloat<'a>,
}

impl<'a> Lightning<'a> {
    fn new(app: &'a Arc<App>) -> Option<Self> {
        Some(Self { app, journal: app.stores.lightning.as_ref()?, fixedfloat: FixedFloat::new(app)? })
    }
}

/// The user, when this is their private chat. Anywhere else they learn that it must be.
async fn private_owner(ctx: &Ctx) -> anyhow::Result<Option<u64>> {
    if ctx.is_private() {
        ctx.answer("").await;
        return ctx.require_user().map(Some);
    }
    if ctx.callback().is_some() {
        ctx.refuse(text::PRIVATE_CHAT_ONLY).await;
    } else {
        ctx.reply_to_sender(text::PRIVATE_CHAT_ONLY).await?;
    }
    Ok(None)
}

/// Shows a page in place of the message `at`, or of the pressed one. A page replaces a photo or a
/// reply with a new message, because an edit can remove neither.
async fn show(ctx: &Ctx, page: Outgoing, at: Option<MessageRef>) -> Result<Shown, TgError> {
    let old = ctx.at().filter(|_| ctx.callback().is_some());
    let can_edit = ctx.menu_message().is_some_and(|message| {
        message.text.is_some() && message.reply_to_message.is_none() && message.external_reply.is_none()
    });
    let place = match at {
        Some(at) => Place::at(at),
        None if can_edit => Place::default(),
        None => Place::NEW_MESSAGE,
    };
    let shown = ctx.show_in(place.required(), page.standalone()).await?;
    if let Some(old) = old.filter(|_| !can_edit) {
        // Telegram can refuse this for an old message. The new one still works.
        let tg = ctx.app.tg.clone();
        drop(ctx.app.tasks.spawn("old deposit page", async move { drop(tg.delete(old).await) }));
    }
    Ok(shown)
}

/// `/deposit`, and the button of the wallet menu.
pub async fn show_deposit_menu(ctx: &Ctx) -> anyhow::Result<()> {
    let Some(owner) = private_owner(ctx).await? else { return Ok(()) };
    let lightning = Lightning::new(&ctx.app);
    if let Some(Lightning { journal, .. }) = &lightning {
        if let Some(quote) = journal.active(owner, now_ms())?.filter(|deposit| deposit.state == DepositState::Quoted) {
            journal.cancel_quote(&quote.id, owner)?;
        }
    }
    show(ctx, text::methods(lightning.is_some()), None).await?;
    Ok(())
}

pub async fn show_solana_deposit(ctx: &Ctx) -> anyhow::Result<()> {
    let Some(owner) = private_owner(ctx).await? else { return Ok(()) };
    let Some(at) = ctx.at() else { return Ok(()) };
    let address = ctx.app.wallet.address(owner)?;
    let page = text::solana(&address).photo_file(qr::photo(&address)?);
    ctx.app.tg.edit_media(at, &page).await?;
    Ok(())
}

pub async fn show_lightning_deposit(ctx: &Ctx) -> anyhow::Result<()> {
    let Some(owner) = private_owner(ctx).await? else { return Ok(()) };
    choose_amount(ctx, owner, None, None).await.map(drop)
}

pub async fn choose_lightning_amount(ctx: &Ctx, usd: &str) -> anyhow::Result<()> {
    let Some(owner) = private_owner(ctx).await? else { return Ok(()) };
    choose_amount(ctx, owner, Some(usd), None).await.map(drop)
}

/// Dollars for a Lightning deposit, as a reply to its prompt. Returns whether they were accepted;
/// otherwise the prompt stays open.
pub async fn deposit_amount(ctx: &Ctx, prompt: &Prompt, text: &str) -> anyhow::Result<bool> {
    choose_amount(ctx, prompt.owner, Some(text), Some(prompt.at)).await
}

pub async fn ask_lightning_amount(ctx: &Ctx) -> anyhow::Result<()> {
    let Some(owner) = private_owner(ctx).await? else { return Ok(()) };
    let Some(lightning) = Lightning::new(&ctx.app) else {
        show(ctx, text::no_lightning(), None).await?;
        return Ok(());
    };
    match lightning.journal.active(owner, now_ms())? {
        Some(deposit) => lightning.show(ctx, &deposit, None).await,
        None => ask(ctx, owner, text::AMOUNT_HINT, None).await.map(drop),
    }
}

/// Shows the prompt for an amount and waits for a reply to it.
async fn ask(ctx: &Ctx, owner: u64, instructions: &str, at: Option<MessageRef>) -> anyhow::Result<Shown> {
    let shown = show(ctx, text::amount_prompt(instructions), at).await?;
    ctx.app.prompts.open(Prompt { at: shown.at, owner, kind: PromptKind::DepositUsd });
    Ok(shown)
}

/// Offers amounts, or makes a quote for the chosen one. `at` is the prompt of a typed amount.
/// Returns whether that prompt has done its work.
async fn choose_amount(ctx: &Ctx, owner: u64, usd: Option<&str>, at: Option<MessageRef>) -> anyhow::Result<bool> {
    let Some(lightning) = Lightning::new(&ctx.app) else {
        show(ctx, text::no_lightning(), at).await?;
        return Ok(true);
    };
    if let Some(deposit) = lightning.journal.active(owner, now_ms())? {
        lightning.show(ctx, &deposit, at).await?;
        return Ok(true);
    }
    let market = match lightning.fixedfloat.market().await {
        Ok(market) => market,
        Err(problem) => {
            show(ctx, text::no_quote(&problem), at).await?;
            return Ok(true);
        }
    };
    let sats = match (usd.map(|usd| market.sats_for(usd)).transpose(), at) {
        (Ok(Some(sats)), _) => sats,
        (Ok(None), _) => {
            show(ctx, text::amounts(&market, None), at).await?;
            return Ok(true);
        }
        (Err(problem), Some(prompt)) => {
            let shown = ask(ctx, owner, &format!("{problem}\nReply with an amount in USD."), Some(prompt)).await?;
            return Ok(shown.is_new);
        }
        (Err(problem), None) => {
            show(ctx, text::amounts(&market, Some(&problem)), None).await?;
            return Ok(true);
        }
    };
    match lightning.quote(owner, sats).await? {
        Ok(deposit) => lightning.show(ctx, &deposit, at).await?,
        Err(problem) => {
            // The limits moved since the last question.
            let page = match (lightning.fixedfloat.market().await, &problem) {
                (Ok(market), Problem::Refused(_)) => text::amounts(&market, Some(text::LIMITS_CHANGED)),
                (Ok(market), _) => text::amounts(&market, Some(text::reason(&problem))),
                (Err(problem), _) => text::no_quote(&problem),
            };
            show(ctx, page, at).await?;
        }
    }
    Ok(true)
}

/// A button from when amounts were in sats, which are never read as dollars.
pub async fn refuse_lightning_sats(ctx: &Ctx) -> anyhow::Result<()> {
    show_lightning_deposit(ctx).await
}

pub async fn lightning_order(ctx: &Ctx, action: OrderAction, id: &str) -> anyhow::Result<()> {
    let Some(owner) = private_owner(ctx).await? else { return Ok(()) };
    let Some(lightning) = Lightning::new(&ctx.app) else {
        show(ctx, text::no_lightning(), None).await?;
        return Ok(());
    };
    let deposit = match lightning.journal.deposit(id) {
        Ok(deposit) => deposit.filter(|deposit| deposit.owner == owner),
        Err(error) => {
            error!("Could not read the Lightning deposit {id}: {error}");
            show(ctx, text::no_deposit(), None).await?;
            return Ok(());
        }
    };
    let Some(deposit) = deposit else { return Ok(()) };
    match action {
        OrderAction::Cancel => {
            lightning.journal.cancel_quote(id, owner)?;
            choose_amount(ctx, owner, None, None).await.map(drop)
        }
        OrderAction::Create => lightning.show(ctx, &orders::create(&ctx.app, deposit).await?, None).await,
        OrderAction::Status => lightning.show(ctx, &deposit, None).await,
    }
}

impl Lightning<'_> {
    /// Stores a quote for the user, or gives the deposit that they opened in the meantime.
    async fn quote(&self, owner: u64, sats: u64) -> anyhow::Result<Result<Deposit, Problem>> {
        let destination = self.app.wallet.address(owner)?.to_base58();
        let quote = match self.fixedfloat.quote(sats).await {
            Ok(quote) => quote,
            Err(problem) => return Ok(Err(problem)),
        };
        let now = now_ms();
        if let Some(deposit) = self.journal.active(owner, now)? {
            return Ok(Ok(deposit));
        }
        let deposit = NewDeposit {
            owner,
            destination: &destination,
            sats,
            quoted_sol: &quote.to.amount,
            pay_usd: quote.from.usd.as_deref(),
            receive_usd: quote.to.usd.as_deref(),
        };
        Ok(Ok(self.journal.quote(&deposit, now)?))
    }

    /// Shows the card of a deposit, which follows its state from now on.
    async fn show(&self, ctx: &Ctx, deposit: &Deposit, at: Option<MessageRef>) -> anyhow::Result<()> {
        let shown = show(ctx, text::card(deposit, now_ms()), at).await?;
        self.journal.remember_message(&deposit.id, shown.at.message_id)?;
        Ok(self.journal.mark_notified(deposit)?)
    }
}

const NOT_CONFIGURED: &str = "FixedFloat must be configured to read its journal";

/// `lightning list`
pub fn print_open_deposits(app: &App) -> anyhow::Result<()> {
    println!("{}", open_deposits(app)?);
    Ok(())
}

/// The requests with an unclear result, as JSON without anything that gives access to an order.
fn open_deposits(app: &App) -> anyhow::Result<String> {
    let journal = app.stores.lightning.as_ref().context(NOT_CONFIGURED)?;
    let deposits: Vec<_> = readable(journal.unresolved()?)
        .iter()
        .map(|deposit| {
            json!({
                "id": deposit.id, "owner": deposit.owner.to_string(), "state": deposit.state.as_str(),
                "orderId": deposit.order.as_ref().map(|order| &order.id), "created": deposit.created,
            })
        })
        .collect();
    Ok(serde_json::to_string_pretty(&deposits)?)
}

/// `lightning abandon`: closes a request whose answer never came.
pub fn abandon_deposit(app: &App, id: &str, reason: &str) -> anyhow::Result<()> {
    let journal = app.stores.lightning.as_ref().context(NOT_CONFIGURED)?;
    journal.abandon_unknown(id, reason, now_ms())?;
    println!("Unknown request closed; no funds were moved. The user can request a new quote.");
    Ok(())
}
