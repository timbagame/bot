//! A confirmed swap. One task signs it, sends it and explains the result. Its row in the database
//! lets [`recover`] finish it when the bot stops before that.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::Context;
use futures::future::join_all;
use timba_runtime::solana::Keypair;
use timba_runtime::{error, info, time, warn};

use super::offer::{find_result, find_unknown, Offer};
use super::problem::SwapError;
use super::quote::{Deal, Quote};
use super::texts;
use crate::app::App;
use crate::store::history::{NewSwap, Sponsor};
use crate::store::swaps::{OpenSwap, SwapKind};
use crate::telegram::{after_rate_limits, Ctx, MessageRef, Outgoing, Place, TgError};
use crate::wallet::{PaymentProblem, Prepared, Unwrap, WalletError};

/// The IDs of the swaps that a task works on.
#[derive(Default)]
pub struct Running(Mutex<HashSet<String>>);

impl Running {
    fn change<T>(&self, change: impl FnOnce(&mut HashSet<String>) -> T) -> T {
        change(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

/// The right to work on a swap. Nobody else touches the swap until this is dropped.
struct Work {
    app: Arc<App>,
    id: String,
}

impl Work {
    fn begin(app: &Arc<App>, id: &str) -> Option<Self> {
        let is_free = app.states.swaps.running.change(|running| running.insert(id.into()));
        is_free.then(|| Self { app: app.clone(), id: id.into() })
    }
}

impl Drop for Work {
    fn drop(&mut self) {
        self.app.states.swaps.running.change(|running| running.remove(&self.id));
    }
}

/// Starts the swap of a quote. Its button works once.
pub async fn confirm(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let (quotes, id) = (&ctx.app.states.swaps.quotes, id.to_string());
    if quotes.update(&id, |quote| quote.ask.user).is_some_and(|owner| owner != user) {
        ctx.answer("❌ Unauthorized transaction").await;
        return Ok(());
    }
    let Some(quote) = quotes.take(&id) else {
        ctx.answer("❌ Transaction expired or not found").await;
        return Ok(());
    };
    if quote.is_expired() {
        ctx.show(texts::expired(&quote.ask)).await?;
        return Ok(());
    }
    // A task, so that nothing cuts off a payment halfway.
    let task = ctx.app.tasks.spawn("swap", run(ctx.clone(), id, quote));
    let work =
        async { task.await.ok().flatten().unwrap_or_else(|| Err(anyhow::anyhow!("the task of a swap stopped"))) };
    let toast = ctx.with_grace("", work).await?;
    ctx.answer(toast).await;
    Ok(())
}

/// Swaps, and returns the toast for the press.
async fn run(ctx: Ctx, id: String, quote: Quote) -> anyhow::Result<&'static str> {
    let app = &ctx.app;
    let at = ctx.at().context("the button has no message")?;
    let _work = Work::begin(app, &id).context("the swap runs already")?;
    let plan = quote.plan();
    info!("User {} swaps {} of {} to {}", quote.ask.user, plan.amount, plan.from.mint, plan.to.mint);
    let mut swap =
        OpenSwap { id, user: quote.ask.user, at, plan, signed: None, told: false, created_at: time::now_ms() };
    // Before the message changes: from here on, `recover` explains a swap that stops.
    app.stores.swaps.save(&swap)?;
    let shown = ctx.show_in(Place::default().required(), texts::swapping(&swap.plan)).await?;
    if shown.is_new {
        swap.at = shown.at;
        app.stores.swaps.save(&swap)?;
    }
    let result = perform(app, &quote, &mut swap).await;
    let toast = toast(swap.plan.kind, &result);
    conclude(app, swap, result, !shown.is_new && ctx.pressed_has_caption()).await;
    Ok(toast)
}

fn toast(kind: SwapKind, result: &Result<(), SwapError>) -> &'static str {
    match (kind, result) {
        (SwapKind::Swap, Ok(())) => "✅ Swap submitted",
        (SwapKind::Wrap, Ok(())) => "✅ Wrapped SOL to WSOL",
        (SwapKind::Unwrap, Ok(())) => "✅ Unwrapped WSOL to SOL",
        // The message has the reason.
        (_, Err(_)) => "",
    }
}

async fn perform(app: &App, quote: &Quote, swap: &mut OpenSwap) -> Result<(), SwapError> {
    let owner = app.wallet.signer(swap.user)?;
    let payment = match &quote.deal {
        Deal::Swap(offer) => return trade(app, offer, &owner, swap).await,
        Deal::Wrap => app.wallet.wrap_payment(&owner, quote.amount).await?,
        Deal::Unwrap => {
            let unwrap = Unwrap { amount: Some(quote.amount), expected_balance: None };
            app.wallet.user_unwrap_payment(&owner, unwrap).await?.payment
        }
    };
    let save = |signed: &Prepared| {
        swap.signed = Some(signed.clone());
        Ok(app.stores.swaps.save(swap)?)
    };
    let result = app.wallet.pay_with(&payment, save, None).await.map(drop);
    match &swap.signed {
        Some(signed) => Ok(find_unknown(app, signed, result).await?),
        None => Ok(result?),
    }
}

/// Swaps through Jupiter, at a price that the confirmed offer allows.
async fn trade(app: &App, confirmed: &Offer, owner: &Arc<Keypair>, swap: &mut OpenSwap) -> Result<(), SwapError> {
    let (offer, signed) = match sign_new(app, confirmed, owner).await {
        // For two equal swaps in a row, Jupiter can give the same transaction twice.
        Err(SwapError::Wallet(WalletError::NoFreshBlockhash)) => sign_new(app, confirmed, owner).await?,
        result => result?,
    };
    swap.plan = offer.update(swap.plan.clone());
    swap.signed = Some(signed.clone());
    app.stores
        .swaps
        .save(swap)
        .map_err(|error| WalletError::NotSaved { signature: signed.signature.clone(), reason: error.to_string() })?;
    Ok(offer.send(app, &signed).await?)
}

async fn sign_new(app: &App, confirmed: &Offer, owner: &Arc<Keypair>) -> Result<(Offer, Prepared), SwapError> {
    let offer = Offer::find(app, &confirmed.trade, confirmed.terms.as_ref()).await?;
    if !confirmed.accepts(&offer) {
        let reason = format!("the price fell from {} to {}", confirmed.amount_out, offer.amount_out);
        return Err(SwapError::problem(PaymentProblem::PriceMoved, reason));
    }
    let signed = offer.sign(app, owner, confirmed.least_out).await?;
    Ok((offer, signed))
}

/// Records the result and explains it. The row stays until the user can read a final answer.
async fn conclude(app: &App, mut swap: OpenSwap, result: Result<(), SwapError>, caption_first: bool) {
    if let Ok(owner) = app.wallet.address(swap.user) {
        app.wallet.forget(&owner);
    }
    let is_unknown = result.as_ref().is_err_and(SwapError::is_unknown);
    if is_unknown && swap.told {
        return;
    }
    let signature = swap.signed.as_ref().map(|signed| signed.signature.clone()).unwrap_or_default();
    let message = match &result {
        Ok(()) => {
            info!("The swap {signature} worked");
            record(app, &swap, &signature).await;
            texts::done(app, &swap.plan, &signature)
        }
        Err(error) => {
            error!("The swap of user {} did not work: {error}", swap.user);
            if is_unknown {
                texts::unknown(app, &signature)
            } else {
                texts::failed(app, &swap.plan, error)
            }
        }
    };
    if let Err(error) = tell(app, swap.at, caption_first, &message).await {
        warn!("Could not show the result of a swap: {error}");
        // After a refusal, a later try gets the same answer.
        if !error.is_refused() {
            return;
        }
    }
    let saved = if is_unknown {
        swap.told = true;
        app.stores.swaps.save(&swap)
    } else {
        app.stores.swaps.finish(&swap.id)
    };
    if let Err(error) = saved {
        error!("Could not save the end of a swap: {error}");
    }
}

/// Replaces the message of a swap, or sends a new one when that is not possible.
async fn tell(app: &App, at: MessageRef, caption_first: bool, message: &Outgoing) -> Result<(), TgError> {
    match after_rate_limits(|| app.tg.edit_menu(at, caption_first, message)).await {
        Err(error) if error.is_refused() => {
            warn!("Could not edit the message of a swap, sending a new one: {error}");
            after_rate_limits(|| app.tg.send(at.chat_id, message.clone())).await.map(drop)
        }
        result => result,
    }
}

/// Adds a swap through Jupiter to the history of the wallet.
async fn record(app: &App, swap: &OpenSwap, signature: &str) {
    let plan = &swap.plan;
    let Some(owner) = app.wallet.address(swap.user).ok().filter(|_| plan.kind == SwapKind::Swap) else { return };
    let sponsor = match plan.sponsor {
        None => None,
        Some(sponsor) => {
            let paid = app.wallet.paid_fee(signature).await;
            Some(Sponsor {
                cost: Some(paid.unwrap_or(sponsor.estimate)),
                reimbursement: Some(sponsor.repayment).filter(|repayment| *repayment > 0),
                estimated: paid.is_none(),
            })
        }
    };
    let fee_mint = plan.fee.mint.map(|mint| mint.to_base58());
    let row = NewSwap {
        signature,
        wallet: &owner.to_base58(),
        input_mint: &plan.from.mint.to_base58(),
        output_mint: &plan.to.mint.to_base58(),
        fee_mint: fee_mint.as_deref(),
        input_ticker: &plan.from.ticker,
        output_ticker: &plan.to.ticker,
        amount_in: plan.amount,
        amount_out: Some(plan.amount_out),
        referral_applied: true,
        fee_amount: plan.fee.amount,
        fee_bps: plan.fee.bps.map(u32::from),
        sponsor,
        network: app.wallet.network().id(),
    };
    if let Err(error) = app.stores.history.record_swap(&row, time::now_ms()) {
        error!("Could not add the swap {signature} to the history: {error}");
    }
}

/// Finishes the swaps that no task works on: from before a restart, or with a result that was not
/// known or not shown.
pub async fn recover(app: Arc<App>) -> anyhow::Result<()> {
    let open = app.stores.swaps.all()?.into_iter().filter_map(|swap| Some((Work::begin(&app, &swap.id)?, swap)));
    let finish = |(work, swap): (Work, OpenSwap)| async move {
        info!("Looking for the result of the swap {}", swap.id);
        let result = match &swap.signed {
            Some(signed) => find_result(&work.app, signed).await.map_err(SwapError::from),
            None => Err(SwapError::NotSent),
        };
        conclude(&work.app, swap, result, true).await;
    };
    join_all(open.map(finish)).await;
    Ok(())
}
