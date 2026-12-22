//! A confirmed swap. One task signs it, sends it and explains the result. Its row in the database
//! lets [`recover`] finish it when the bot stops before that.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::Context;
use futures::future::join_all;
use timba_runtime::solana::Keypair;
use timba_runtime::{error, info, time, warn};

use super::jupiter::Terms;
use super::offer::{find_result, find_unknown, Offer};
use super::problem::SwapError;
use super::quote::{Deal, Quote};
use super::texts;
use crate::app::App;
use crate::handlers::services::announce_swap;
use crate::handlers::wallet::FOLLOWED;
use crate::store::history::{NewSwap, Sponsor};
use crate::store::swaps::{OpenSwap, SwapKind};
use crate::telegram::{Ctx, Outgoing, Place, TgError};
use crate::wallet::{Payment, PaymentProblem, Prepared, SwapRefusal, Unwrap, WalletError};

/// The IDs of the swaps that a task works on.
#[derive(Default)]
pub struct Running(Mutex<HashSet<String>>);

impl Running {
    fn change<T>(&self, change: impl FnOnce(&mut HashSet<String>) -> T) -> T {
        change(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

/// The right to work on a swap. Nobody else touches the swap until this is dropped.
pub(super) struct Work<'a> {
    app: &'a App,
    id: String,
}

impl<'a> Work<'a> {
    pub fn begin(app: &'a App, id: &str) -> Option<Self> {
        let is_free = app.states.swaps.running.change(|running| running.insert(id.into()));
        is_free.then(|| Self { app, id: id.into() })
    }
}

impl Drop for Work<'_> {
    fn drop(&mut self) {
        self.app.states.swaps.running.change(|running| running.remove(&self.id));
    }
}

/// Starts the swap of a quote. Its button works once.
pub async fn confirm(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let (quotes, id) = (&ctx.app.states.swaps.quotes, id.to_string());
    if quotes.update(&id, |quote| quote.ask.user).is_some_and(|owner| owner != user) {
        ctx.answer("❌ This quote belongs to someone else").await;
        return Ok(());
    }
    let Some(quote) = quotes.take(&id) else {
        ctx.answer("❌ Transaction expired or not found").await;
        return Ok(());
    };
    if quote.is_expired() {
        ctx.show(texts::expired(&quote.ask)).await?;
        ctx.answer("").await;
        return Ok(());
    }
    // A task, so that nothing cuts off a payment halfway.
    let task = ctx.app.tasks.run("swap", run(ctx.clone(), id, quote));
    ctx.with_grace("", async {
        let toast = task.await.context("the task of a swap stopped")??;
        ctx.answer(toast).await;
        Ok(())
    })
    .await
}

/// Swaps, and returns the toast for the press.
async fn run(ctx: Ctx, id: String, quote: Quote) -> anyhow::Result<&'static str> {
    let app = &ctx.app;
    let at = ctx.at().context("the button has no message")?;
    let _work = Work::begin(app, &id).context("the swap runs already")?;
    let plan = quote.plan();
    info!("User {} swaps {} of {} to {}", quote.ask.user, plan.amount, plan.from.mint, plan.to.mint);
    let key = app.wallet.signer(quote.ask.user)?;
    let mut swap = OpenSwap {
        id,
        owner: key.address(),
        at: Some(at),
        plan,
        signed: None,
        told: false,
        created_at: time::now_ms(),
    };
    // Before the message changes: from here on, `recover` explains a swap that stops.
    app.stores.swaps.save(&swap)?;
    let shown = match ctx.show_in(Place::default().required(), texts::swapping(&swap.plan)).await {
        Ok(shown) => shown,
        Err(error) => {
            // The old menu can still be there, and its other buttons work.
            app.states.wallet.watch_menu(&at);
            swap.told = true;
            app.stores.swaps.save(&swap)?;
            return Err(error.into());
        }
    };
    if shown.is_new {
        swap.at = Some(shown.at);
        app.stores.swaps.save(&swap)?;
    }
    let result = perform(app, &quote, &key, &mut swap).await;
    let toast = toast(swap.plan.kind, &result);
    if result.is_ok() {
        announce_swap(app, &swap);
    }
    conclude(app, swap, &result, !shown.is_new && ctx.pressed_has_caption()).await;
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

async fn perform(app: &App, quote: &Quote, key: &Arc<Keypair>, swap: &mut OpenSwap) -> Result<(), SwapError> {
    let payment = match &quote.deal {
        Deal::Swap(offer) => return trade(app, offer, key, swap).await,
        Deal::Wrap => app.wallet.wrap_payment(key, quote.amount).await?,
        Deal::Unwrap => {
            let unwrap = Unwrap { amount: Some(quote.amount), expected_balance: None };
            app.wallet.user_unwrap_payment(key, unwrap).await?.payment
        }
    };
    pay(app, &payment, swap).await
}

/// Pays for a swap that does not need Jupiter.
pub(super) async fn pay(app: &App, payment: &Payment, swap: &mut OpenSwap) -> Result<(), SwapError> {
    let save = |signed: &Prepared| {
        swap.signed = Some(signed.clone());
        Ok(app.stores.swaps.save(swap)?)
    };
    let result = app.wallet.pay_with(payment, save, None).await.map(drop);
    match &swap.signed {
        Some(signed) => Ok(find_unknown(app, signed, result).await?),
        None => Ok(result?),
    }
}

/// Swaps through Jupiter, at a price that the confirmed offer allows.
async fn trade(app: &App, confirmed: &Offer, key: &Arc<Keypair>, swap: &mut OpenSwap) -> Result<(), SwapError> {
    let terms = confirmed.terms;
    let (offer, signed) = match sign_new(app, confirmed, terms, key).await {
        // For two equal swaps in a row, Jupiter can give the same transaction twice.
        Err(SwapError::Wallet(WalletError::NoFreshBlockhash)) => sign_new(app, confirmed, terms, key).await?,
        // The other routers can change their programs, and Jupiter itself has the same tokens.
        Err(SwapError::Wallet(WalletError::SwapRefused(SwapRefusal::Unexpected(reason)))) => {
            warn!("Asking for a swap through Jupiter itself, because the bot does not sign the first one: {reason}");
            let terms = terms.map(|terms| Terms { all_routers: false, ..terms });
            sign_new(app, confirmed, terms, key).await?
        }
        result => result?,
    };
    send(app, &offer, signed, swap).await
}

/// Saves a signed swap, sends it and waits for its result.
pub(super) async fn send(app: &App, offer: &Offer, signed: Prepared, swap: &mut OpenSwap) -> Result<(), SwapError> {
    if offer.is_sponsored() {
        app.states.swaps.failures.begin(swap, &signed.signature)?;
    }
    swap.plan = offer.update(swap.plan.clone());
    swap.signed = Some(signed.clone());
    app.stores
        .swaps
        .save(swap)
        .map_err(|error| WalletError::NotSaved { signature: signed.signature.clone(), reason: error.to_string() })?;
    Ok(offer.send(app, &signed).await?)
}

async fn sign_new(
    app: &App,
    confirmed: &Offer,
    terms: Option<Terms>,
    key: &Arc<Keypair>,
) -> Result<(Offer, Prepared), SwapError> {
    let offer = Offer::find(app, &confirmed.trade, terms.as_ref()).await?;
    if !confirmed.accepts(&offer) {
        let reason = format!("the price fell from {} to {}", confirmed.amount_out, offer.amount_out);
        return Err(SwapError::problem(PaymentProblem::PriceMoved, reason));
    }
    let signed = offer.sign(app, key, confirmed.least_out).await?;
    Ok((offer, signed))
}

/// Whether a missing transaction proves nothing any more. It can no longer arrive then.
pub(super) fn is_old(created_at: i64, now: i64) -> bool {
    now - created_at > FOLLOWED
}

/// Records the result and explains it. The row stays until the user can read a final answer. An
/// old swap gets no other answer, so there an unknown result is final too.
pub(super) async fn conclude(app: &App, mut swap: OpenSwap, result: &Result<(), SwapError>, caption_first: bool) {
    app.wallet.forget(&swap.owner);
    let is_unknown = result.as_ref().is_err_and(SwapError::is_unknown);
    let is_final = !is_unknown || is_old(swap.created_at, time::now_ms());
    if !is_final && swap.told {
        return;
    }
    if let Some(at) = swap.at.filter(|_| !is_final) {
        // From now on, a press on the menu replaces this text.
        app.states.wallet.watch_menu(&at);
    }
    let signature = swap.signed.as_ref().map(|signed| signed.signature.clone()).unwrap_or_default();
    if swap.plan.sponsor.is_some() {
        let has_failed = matches!(result, Err(SwapError::Wallet(WalletError::Failed { .. })));
        app.states.swaps.failures.end(&swap, &signature, has_failed);
    }
    let message = match result {
        Ok(()) => {
            info!("The swap {signature} worked");
            record(app, &swap, &signature).await;
            texts::done(app, &swap.plan, &signature)
        }
        Err(error) => {
            error!("The swap of {} did not work: {error}", swap.owner);
            match (is_unknown, is_final) {
                (true, false) => texts::unknown(app, &signature),
                (true, true) => texts::never_known(app, &signature),
                (false, _) => texts::failed(app, &swap.plan, error),
            }
        }
    };
    if let Err(error) = tell(app, &swap, caption_first, &message).await {
        warn!("Could not show the result of a swap: {error}");
        // After a refusal, a later try gets the same answer.
        if !error.is_refused() {
            return;
        }
    }
    let saved = if is_final {
        app.stores.swaps.finish(&swap.id)
    } else {
        swap.told = true;
        app.stores.swaps.save(&swap)
    };
    if let Err(error) = saved {
        error!("Could not save the end of a swap: {error}");
    }
}

/// Replaces the message of a swap, or sends a new one when that is gone or shows another menu now.
async fn tell(app: &App, swap: &OpenSwap, caption_first: bool, message: &Outgoing) -> Result<(), TgError> {
    let Some(at) = swap.at else { return Ok(()) };
    if !(swap.told && app.states.wallet.is_menu_used(&at)) {
        match app.tg.edit_menu(at, caption_first, message).await {
            Err(error) if error.is_refused() => {
                warn!("Could not edit the message of a swap, sending a new one: {error}");
            }
            result => return result,
        }
    }
    app.tg.send(at.chat_id, message.clone()).await.map(drop)
}

/// Adds a swap through Jupiter to the history of the wallet.
async fn record(app: &App, swap: &OpenSwap, signature: &str) {
    let plan = &swap.plan;
    if plan.kind != SwapKind::Swap {
        return;
    }
    let sponsor = match plan.sponsor {
        None => None,
        Some(sponsor) => {
            let paid = app.wallet.paid_fee(signature).await;
            Some(Sponsor {
                cost: Some(paid.unwrap_or(sponsor.estimate)),
                reimbursement: Some(sponsor.repayment),
                estimated: paid.is_none(),
            })
        }
    };
    let fee_mint = plan.fee.mint.map(|mint| mint.to_base58());
    let row = NewSwap {
        signature,
        wallet: &swap.owner.to_base58(),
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
    let app = &*app;
    let open = app.stores.swaps.all()?.into_iter().filter_map(|swap| Some((Work::begin(app, &swap.id)?, swap)));
    let results = open.map(|(work, swap)| async move {
        let _work: Work = work;
        finish(app, swap).await
    });
    // The messages of the swaps have the results.
    join_all(results).await;
    Ok(())
}

/// Finds out what happened to a swap that was saved before. The caller has the right to work on it.
pub(super) async fn finish(app: &App, swap: OpenSwap) -> Result<(), SwapError> {
    info!("Looking for the result of the swap {}", swap.id);
    let result = match &swap.signed {
        Some(signed) if is_old(swap.created_at, time::now_ms()) => {
            let unknown = |detail: String| WalletError::OutcomeUnknown { signature: signed.signature.clone(), detail };
            match app.wallet.outcome(&signed.signature).await {
                Ok(outcome) => {
                    let settled = outcome.settled(&signed.signature);
                    settled.unwrap_or_else(|| Err(unknown("no node has it".into()))).map_err(SwapError::from)
                }
                // Without an answer, a later look can still find the result.
                Err(error) => return Err(unknown(error.to_string()).into()),
            }
        }
        Some(signed) => find_result(app, signed).await.map_err(SwapError::from),
        None => Err(SwapError::NotSent),
    };
    conclude(app, swap, &result, true).await;
    result
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    use serde_json::{json, Value};
    use timba_protocol::address::WRAPPED_SOL_MINT;
    use timba_runtime::solana::rpc::RpcError;
    use tokio::time::{advance, Instant};

    use super::*;
    use crate::error::GENERIC_ERROR;
    use crate::handlers::swaps::testing::Market;
    use crate::handlers::wallet::testing::SOL;
    use crate::router::route;
    use crate::store::history::Sponsor;
    use crate::store::swaps::{SwapFee, SwapPlan, SwapSponsor};
    use crate::telegram::{patience, MessageRef, LINE_LIMIT};
    use crate::tokens::registry::{OKX_PROGRAM, USDC_MINT};
    use crate::wallet::testing::{status, OTHER_RPC, OWN_RPC};

    const EXPIRED: &str = "❌ Transaction expired or not found";
    const SWAPPING: &str = "⏳ <b>Swapping…</b>\n\n0.995 SOL → USDC\n\n<i>This usually takes a few seconds.</i>";

    /// Shows the price of a swap, and returns the button that confirms it.
    async fn quoted(market: &Market, amount: &str) -> String {
        market.press(&format!("swap_amount_{amount}")).await;
        market.button("✅ Confirm Swap")
    }

    fn done(signature: &str) -> String {
        format!("✅ <b>Swap Completed</b>\n\nSwapped 0.995 SOL\nReceived ~100 USDC\n\nJupiter: <a href=\"https://solscan.io/tx/{signature}\">🔗 View transaction</a>")
    }

    #[tokio::test(start_paused = true)]
    async fn a_confirmed_swap_happens_once_and_is_recorded() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.press(&button).await;
        assert_eq!(market.test.tg.calls("editMessageText")[2]["text"], SWAPPING);
        assert_eq!(market.text(), done(&market.signature()));
        assert_eq!(market.buttons()[0].1, "main_wallet");
        assert_eq!(market.toasts().last().unwrap(), "✅ Swap submitted");
        assert!(market.open_swaps().is_empty());

        let orders = market.requests("/order?");
        assert_eq!(orders.len(), 2, "a new price for the swap");
        assert!(orders.iter().all(|order| order.url.contains("&referralFee=100&")));
        let [swap] = &market.history()[..] else { panic!("one swap") };
        assert_eq!((&swap.signature, swap.input_ticker.as_str()), (&market.signature(), "SOL"));
        assert_eq!(
            (swap.input_mint.as_str(), swap.output_mint.as_str()),
            (&*WRAPPED_SOL_MINT.to_base58(), &*USDC_MINT.to_base58())
        );
        assert_eq!(
            (swap.output_ticker.as_str(), swap.amount_in, swap.amount_out),
            ("USDC", 995_000_000, Some(100_000_000))
        );

        market.press(&button).await;
        assert_eq!(market.toasts().last().unwrap(), EXPIRED);
        assert_eq!(market.executions(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn chats_hear_about_a_swap_that_worked() {
        let market = Market::open();
        let chats = &market.test.app.stores.chats;
        chats
            .update_buy_alerts(-100, 1, |alerts| {
                (alerts.enabled, alerts.token_mint) = (true, Some(USDC_MINT.to_base58()));
                alerts.token_ticker = Some("USDC".into());
            })
            .unwrap();
        market.test.http.json("api.dexscreener.com", 200, json!({ "pairs": [] }));
        for (amount, landing) in [
            ("SOL_USDC_50%", json!({ "InstructionError": [0, "Custom"] })),
            ("SOL_WSOL_1", Value::Null),
            ("SOL_USDC_25%", Value::Null),
        ] {
            let button = quoted(&market, amount).await;
            market.jupiter().execution = (200, Some(status("confirmed", landing)));
            market.press(&button).await;
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        let alerts = market.test.tg.calls("sendMessage");
        let [alert] = &alerts[..] else { panic!("one alert: {alerts:?}") };
        assert_eq!(alert["chat_id"], -100);
        for part in ["Spent: <code>0.4975</code> SOL", "Got: <code>100</code> USDC", &market.signature()] {
            assert!(alert["text"].as_str().unwrap().contains(part), "{part} in {alert}");
        }
    }

    /// Jupiter answers in the last moment, the nodes nearly do, and the network never confirms.
    #[tokio::test(start_paused = true)]
    async fn an_update_waits_in_line_for_longer_than_the_slowest_swap() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.test.chain.land(Duration::ZERO, status("processed", Value::Null));
        market.jupiter().execution = (503, None);
        market.test.http.is_slow.store(true, Ordering::SeqCst);
        for rpc in [OWN_RPC, OTHER_RPC] {
            market.test.chain.rpc.delay(rpc, Duration::from_millis(1_400));
        }
        let start = Instant::now();
        market.press(&button).await;
        let swap = start.elapsed();
        assert!(swap > Duration::from_secs(180), "{swap:?}");
        // Telegram can hold up the messages of the swap too.
        assert!(swap + patience::LIMIT < LINE_LIMIT, "{swap:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn two_presses_at_once_are_one_swap() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        tokio::join!(market.press(&button), market.press(&button));
        assert_eq!((market.executions(), market.history().len()), (1, 1));
        assert!(market.toasts().contains(&EXPIRED.to_string()));
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_user_of_a_quote_can_confirm_it() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        let bob = json!({ "id": 8, "is_bot": false, "first_name": "Bob" });
        let menu = crate::testing::message(5, "menu", false);
        let press = json!({ "id": "cb1", "from": bob, "chat_instance": "1", "data": button, "message": menu });
        route(&market.test.ctx(json!({ "update_id": 1, "callback_query": press }))).await;
        assert_eq!(market.toasts().last().unwrap(), "❌ This quote belongs to someone else");
        assert_eq!(market.executions(), 0);
        market.press(&button).await;
        assert_eq!(market.executions(), 1, "the quote still belongs to its user");
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_quote_is_not_confirmed() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        advance(Duration::from_secs(119)).await;
        market.press(&button).await;
        assert_eq!(market.executions(), 1);

        let button = quoted(&market, "SOL_USDC_50%").await;
        advance(Duration::from_secs(121)).await;
        let answers = market.toasts().len();
        market.press(&button).await;
        assert_eq!(market.toasts().len(), answers + 1, "the spinner of the button stops");
        assert_eq!(market.text(), "⌛ This quote expired. Pick the amount again.");
        assert_eq!(market.buttons(), [("← Change Amount".to_string(), "swap_to_SOL_USDC".to_string())]);
        assert_eq!(market.executions(), 1);
        market.press(&button).await;
        assert_eq!(market.toasts().last().unwrap(), EXPIRED);
    }

    #[tokio::test(start_paused = true)]
    async fn a_much_lower_price_stops_the_swap() {
        let market = Market::open();
        for (amount_out, least_out, works) in
            [(99_000_000, 98_000_000, true), (98_999_999, 98_000_000, false), (99_000_000, 97_999_999, false)]
        {
            (market.jupiter().amount_out, market.jupiter().least_out) = (100_000_000, 99_000_000);
            advance(Duration::from_secs(6)).await;
            let button = quoted(&market, "SOL_USDC_50%").await;
            (market.jupiter().amount_out, market.jupiter().least_out) = (amount_out, least_out);
            let before = market.executions();
            market.press(&button).await;
            assert_eq!(market.executions() - before, usize::from(works), "{amount_out} {least_out}");
            let title = if works { "✅ <b>Swap Completed</b>" } else { "📊 Price moved" };
            assert!(market.text().starts_with(title), "{}", market.text());
        }
        assert!(market.open_swaps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_gives_less_than_the_confirmed_minimum_is_not_signed() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.jupiter().gives = Some(98_999_999);
        market.press(&button).await;
        assert_eq!(market.executions(), 0);
        assert!(market.text().starts_with("📊 Price moved"), "{}", market.text());
        assert_eq!(market.toasts().last().unwrap(), "");
        assert!(market.history().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_unknown_swap_of_another_router_becomes_one_of_jupiter() {
        for (amount_out, works) in [(100_000_000, true), (98_999_999, false)] {
            let market = Market::open();
            market.jupiter().router = Some(OKX_PROGRAM);
            let button = quoted(&market, "SOL_USDC_50%").await;
            // The user confirmed a price, which counts for the second question too.
            (market.jupiter().amount_out, market.jupiter().least_out) = (100_000_000, 99_000_000);
            market.jupiter().later = Some((amount_out, 98_500_000));
            market.press(&button).await;
            let orders = market.requests("/order?");
            let routers = |url: &str| url.split_once("&excludeRouters=").unwrap().1.to_string();
            let asked: Vec<String> = orders.iter().map(|order| routers(&order.url)).collect();
            assert_eq!(asked, ["jupiterz,dflow", "jupiterz,dflow", "jupiterz,dflow,okx"]);
            assert_eq!(market.executions(), usize::from(works), "{amount_out}");
            let title = if works { "✅ <b>Swap Completed</b>" } else { "📊 Price moved" };
            assert!(market.text().starts_with(title), "{}", market.text());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_unknown_swap_is_asked_for_only_twice() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        // More SOL than the swap may take.
        market.jupiter().opens = SOL;
        market.press(&button).await;
        assert_eq!((market.requests("/order?").len(), market.executions()), (3, 0));
        assert!(market.open_swaps().is_empty() && market.history().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_chain_knows_what_a_lost_answer_does_not_tell() {
        let market = Market::open();
        for answer in [503, 200] {
            // The answer says that the swap failed.
            market.test.http.requests.lock().unwrap().clear();
            let button = quoted(&market, "SOL_USDC_50%").await;
            market.jupiter().execution = (answer, None);
            market.press(&button).await;
            assert_eq!(market.text(), done(&market.signature()), "sent again, and confirmed");
            assert_eq!(market.requests("/execute").len(), 1);
        }
        assert_eq!(market.history().len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn the_word_of_jupiter_is_not_a_result() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.jupiter().execution = (200, None);
        market.jupiter().claim = Some("Success");
        market.test.chain.lose();
        market.press(&button).await;
        assert_eq!(market.executions(), 1);
        assert!(market.text().starts_with("⏳ <b>Still confirming</b>"), "{}", market.text());
        assert!(market.history().is_empty());
        advance(Duration::from_secs(60)).await;
        recover(market.test.app.clone()).await.unwrap();
        assert!(market.text().starts_with("⛔ Transaction dropped"), "{}", market.text());
        assert!(market.history().is_empty() && market.open_swaps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_failed_on_the_chain_changed_nothing() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.jupiter().execution =
            (200, Some(status("confirmed", json!({ "InstructionError": [0, { "Custom": 1 }] }))));
        market.press(&button).await;
        assert!(!market.text().contains("Completed"), "{}", market.text());
        assert_eq!(market.buttons()[0].1, "main_wallet");
        assert_eq!(market.toasts().last().unwrap(), "");
        assert!(market.history().is_empty() && market.open_swaps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_never_arrived_can_be_repeated() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.jupiter().execution = (503, None);
        market.test.chain.lose();
        market.press(&button).await;
        assert!(market.text().starts_with("⏳ <b>Still confirming</b>"), "{}", market.text());
        // Now its blockhash is too old, so it can never arrive.
        advance(Duration::from_secs(60)).await;
        recover(market.test.app.clone()).await.unwrap();
        assert!(market.text().starts_with("⛔ Transaction dropped"), "{}", market.text());
        assert!(market.history().is_empty() && market.open_swaps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_unknown_result_is_told_once_and_found_later() {
        let market = Market::open();
        let app = market.test.app.clone();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.jupiter().execution = (503, None);
        market.hide_results();
        market.test.chain.rpc.on(|_, method, _| {
            (method == "sendTransaction").then(|| Err(RpcError::json_rpc(-32_005, "Node is behind")))
        });
        market.press(&button).await;
        let signature = market.signature();
        assert_eq!(
            market.text(),
            format!("⏳ <b>Still confirming</b>\n\nThe network is slow, so this may still go through. This message changes when the result is known. Until then, do not swap the same amount again.\n\n<a href=\"https://solscan.io/tx/{signature}\">🔗 View transaction</a>")
        );
        assert_eq!(market.buttons()[0].1, "main_wallet");
        assert!(market.history().is_empty());
        let [swap] = &market.open_swaps()[..] else { panic!("the swap is open") };
        assert!(swap.told);
        assert_eq!(swap.signed.as_ref().unwrap().signature, signature);

        let edits = market.test.tg.methods().len();
        recover(app.clone()).await.unwrap();
        assert_eq!(market.test.tg.methods().len(), edits, "nothing new to tell");
        assert_eq!(market.open_swaps().len(), 1);

        market.find_results();
        recover(app.clone()).await.unwrap();
        assert_eq!(market.text(), done(&signature));
        assert_eq!(market.shown()["message_id"], 5);
        assert_eq!(market.history().len(), 1);
        assert!(market.open_swaps().is_empty());
        assert_eq!(market.executions(), 1);
    }

    /// The bot stopped at some point of a swap, and starts again.
    async fn restart_with(market: &Market, signed: Option<Prepared>, age_minutes: i64) {
        let app = &market.test.app;
        let (from, to) = (app.tokens.find("SOL").await.unwrap(), app.tokens.find("USDC").await.unwrap());
        let (amount, amount_out) = (995_000_000, 100_000_000);
        let fee = SwapFee { mint: Some(from.mint), ..SwapFee::default() };
        let sponsor = Some(SwapSponsor { estimate: 6_000, repayment: 9_000 });
        let plan = SwapPlan { kind: SwapKind::Swap, from, to, amount, amount_out, fee, sponsor };
        let at = Some(MessageRef { chat_id: 7, message_id: 31 });
        let owner = market.owner();
        let created_at = time::now_ms() - age_minutes * 60 * 1_000;
        let swap = OpenSwap { id: "old".into(), owner, at, plan, signed, told: false, created_at };
        app.stores.swaps.save(&swap).unwrap();
        recover(app.clone()).await.unwrap();
    }

    fn assert_told(market: &Market, text: &str) {
        assert!(market.open_swaps().is_empty());
        assert_eq!(market.shown()["message_id"], 31);
        assert_eq!(market.text(), text);
    }

    async fn signed(market: &Market) -> Prepared {
        let wallet = &market.test.app.wallet;
        let payment = wallet.wrap_payment(&wallet.signer(7).unwrap(), 5).await.unwrap();
        wallet.prepare(&payment).await.unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn a_restart_finishes_a_swap() {
        let market = Market::open();
        restart_with(&market, None, 0).await;
        let not_sent = "⚠️ Swap not sent\nThis swap did not start, so nothing was swapped. You can try again.";
        assert_told(&market, not_sent);
        assert!(market.history().is_empty() && market.test.chain.sent().is_empty());

        let signed = signed(&market).await;
        restart_with(&market, Some(signed.clone()), 24 * 60 - 1).await;
        assert_told(&market, &done(&signed.signature));
        assert_eq!(market.test.chain.sent(), std::slice::from_ref(&signed.wire), "it may never have been sent");
        assert_eq!(market.history()[0].signature, signed.signature);
        restart_with(&market, Some(signed), 0).await;
        assert_eq!(market.history().len(), 1);
        let sponsor = Sponsor { cost: Some(5_000), reimbursement: Some(9_000), estimated: false };
        assert_eq!(market.test.app.stores.history.sponsored(0, i64::MAX).unwrap(), [sponsor]);
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_day_the_bot_only_looks_for_the_result() {
        const DAY: i64 = 24 * 60;
        let market = Market::open();
        let signed = signed(&market).await;
        // The blockhash is too old for the swap to arrive now.
        advance(Duration::from_secs(3_600)).await;
        let nobody_knows = format!("❓ <b>Result unknown</b>\n\nThe bot found no result for this transaction in a day, so it stopped looking. Check the transaction and your balance before you try again.\n\n<a href=\"https://solscan.io/tx/{}\">🔗 View transaction</a>", signed.signature);
        restart_with(&market, Some(signed.clone()), DAY + 1).await;
        assert_told(&market, &nobody_knows);
        assert_eq!(market.buttons()[0].1, "main_wallet");
        assert!(market.history().is_empty());

        // No node answers, so a later look can still find the result.
        market.test.chain.rpc.on(|_, method, _| {
            (method == "getSignatureStatuses").then(|| Err(RpcError::json_rpc(-32_005, "Node is behind")))
        });
        let calls = market.test.tg.methods().len();
        restart_with(&market, Some(signed.clone()), DAY + 1).await;
        assert_eq!((market.open_swaps().len(), market.test.tg.methods().len()), (1, calls));

        market.find_results();
        recover(market.test.app.clone()).await.unwrap();
        assert_told(&market, &done(&signed.signature));
        assert_eq!(market.history().len(), 1);
        assert!(market.test.chain.sent().is_empty(), "the bot only looks");
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_is_old_after_a_whole_day() {
        let market = Market::open();
        market.test.chain.rpc.on(|_, method, _| {
            (method == "getSignatureStatuses").then(|| Err(RpcError::json_rpc(-32_005, "Node is behind")))
        });
        let signed = signed(&market).await;
        restart_with(&market, Some(signed), 25 * 60).await;
        let swap = &market.open_swaps()[0];
        let day = 24 * 60 * 60 * 1_000;
        assert_eq!([day, day + 1].map(|age| is_old(swap.created_at, swap.created_at + age)), [false, true]);
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_swap_that_failed_changed_nothing() {
        let market = Market::open();
        let signed = signed(&market).await;
        let failure = json!({ "InstructionError": [0, { "Custom": 1 }] });
        market.test.chain.set_status(&signed.signature, status("finalized", failure));
        restart_with(&market, Some(signed), 3 * 24 * 60).await;
        assert!(market.text().starts_with("❌"), "{}", market.text());
        assert!(market.history().is_empty() && market.open_swaps().is_empty());
        assert!(market.test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_unknown_result_is_told_again_when_the_bot_stops_looking() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.jupiter().execution = (503, None);
        market.test.chain.lose();
        market.press(&button).await;
        assert!(market.text().starts_with("⏳ <b>Still confirming</b>"), "{}", market.text());
        let mut swap = market.open_swaps().remove(0);
        assert!(swap.told);
        swap.created_at -= 24 * 60 * 60 * 1_000;
        market.test.app.stores.swaps.save(&swap).unwrap();
        recover(market.test.app.clone()).await.unwrap();
        assert!(market.text().starts_with("❓ <b>Result unknown</b>"), "{}", market.text());
        assert!(market.open_swaps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_caption_of_a_picture_shows_the_result() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        let before = market.test.tg.calls("editMessageText").len();
        let mut menu = crate::testing::message(5, "menu", false);
        menu["caption"] = menu.as_object_mut().unwrap().remove("text").unwrap();
        let from = json!({ "id": 7, "is_bot": false, "first_name": "Alice" });
        let press = json!({ "id": "cb1", "from": from, "chat_instance": "1", "data": button, "message": menu });
        route(&market.test.ctx(json!({ "update_id": 1, "callback_query": press }))).await;
        assert_eq!(market.shown()["caption"], done(&market.signature()));
        assert_eq!(market.test.tg.calls("editMessageText").len(), before);
    }

    #[tokio::test(start_paused = true)]
    async fn a_running_swap_is_not_recovered() {
        let market = Market::open();
        let app = market.test.app.clone();
        let button = quoted(&market, "SOL_USDC_50%").await;
        // Telegram asks to wait before it shows the swap.
        market.test.tg.limit("editMessageText", 30);
        let recovery = async {
            tokio::time::sleep(Duration::from_secs(10)).await;
            assert_eq!(market.open_swaps().len(), 1);
            let calls = market.test.tg.methods().len();
            recover(app).await.unwrap();
            assert_eq!((market.open_swaps().len(), market.test.tg.methods().len()), (1, calls));
        };
        tokio::join!(market.press(&button), recovery);
        assert_eq!(market.text(), done(&market.signature()));
        assert_eq!(market.executions(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_telegram_does_not_show_is_not_sent() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.test.tg.limit("editMessageText", 100);
        market.press(&button).await;
        assert_eq!(market.toasts().last().unwrap(), GENERIC_ERROR);
        assert_eq!(market.executions(), 0);
        recover(market.test.app.clone()).await.unwrap();
        assert!(market.text().starts_with("⚠️ Swap not sent"), "{}", market.text());
    }

    /// Someone presses a button of message 5, which then shows another menu.
    async fn leave(market: &Market) {
        market.press("main_wallet").await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_stays_in_its_message_until_the_menu_is_used() {
        for is_used in [false, true] {
            let market = Market::open();
            let button = quoted(&market, "SOL_USDC_50%").await;
            market.jupiter().execution = (503, None);
            market.hide_results();
            market.press(&button).await;
            assert!(market.text().starts_with("⏳ <b>Still confirming</b>"), "{}", market.text());
            if is_used {
                leave(&market).await;
            }
            market.find_results();
            recover(market.test.app.clone()).await.unwrap();
            assert_eq!(market.text(), done(&market.signature()));
            let sent = market.test.tg.calls("sendMessage").len();
            assert_eq!((sent, market.shown()["message_id"] == 5), (usize::from(is_used), !is_used));
            assert!(market.open_swaps().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_did_not_start_leaves_a_newer_menu_alone() {
        for is_used in [false, true] {
            let market = Market::open();
            let button = quoted(&market, "SOL_USDC_50%").await;
            market.test.tg.limit("editMessageText", 100);
            market.press(&button).await;
            assert_eq!(market.executions(), 0);
            if is_used {
                leave(&market).await;
            }
            recover(market.test.app.clone()).await.unwrap();
            assert!(market.text().starts_with("⚠️ Swap not sent"), "{}", market.text());
            assert_eq!(market.test.tg.calls("sendMessage").len(), usize::from(is_used));
            assert!(market.open_swaps().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_cannot_be_saved_is_not_sent() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        let file = rusqlite::Connection::open(market.test.dir.path().join("swaps.sqlite")).unwrap();
        file.execute_batch(
            "CREATE TRIGGER full BEFORE INSERT ON open_swaps WHEN NEW.signature IS NOT NULL
             BEGIN SELECT RAISE(ABORT, 'disk full'); END",
        )
        .unwrap();
        market.press(&button).await;
        assert_eq!(market.executions(), 0);
        assert!(market.text().starts_with("❌"), "{}", market.text());
        assert!(market.open_swaps().is_empty());

        file.execute_batch("DROP TABLE open_swaps").unwrap();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.press(&button).await;
        assert_eq!(market.toasts().last().unwrap(), GENERIC_ERROR);
        assert_eq!(market.executions(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_finds_its_reader() {
        // The message of the swap is gone before the swap starts, or before it ends.
        let gone = "Bad Request: message to edit not found";
        for edits_that_work in [0, 1] {
            let market = Market::open();
            let button = quoted(&market, "SOL_USDC_50%").await;
            let fine = json!({ "ok": true, "result": true });
            (0..edits_that_work).for_each(|_| market.test.tg.answer("editMessageText", Ok(fine.clone())));
            market.test.tg.refuse("editMessageText", 400, gone);
            market.press(&button).await;
            assert_eq!(market.text(), done(&market.signature()));
            assert_eq!(market.test.tg.calls("sendMessage").len(), 1, "{edits_that_work}");
            assert!(market.open_swaps().is_empty());
            // The first new message shows the result too.
            let last_edit = market.test.tg.calls("editMessageText").pop().unwrap();
            assert_eq!(last_edit["message_id"], if edits_that_work == 0 { 1001 } else { 5 });
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_waits_for_telegram() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.test.tg.answer("editMessageText", Ok(json!({ "ok": true, "result": true })));
        (0..2).for_each(|_| market.test.tg.limit("editMessageText", 40));
        patience::limited(market.press(&button)).await;
        assert_eq!(market.open_swaps().len(), 1, "the user did not read the result");
        recover(market.test.app.clone()).await.unwrap();
        assert_eq!(market.text(), done(&market.signature()));
        assert!(market.open_swaps().is_empty());
        assert_eq!(market.history().len(), 1);

        // Nobody can read this one, now or later.
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.test.tg.answer("editMessageText", Ok(json!({ "ok": true, "result": true })));
        market.test.tg.refuse("editMessageText", 403, "Forbidden: bot was blocked by the user");
        market.test.tg.refuse("sendMessage", 403, "Forbidden: bot was blocked by the user");
        market.press(&button).await;
        assert!(market.open_swaps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn two_equal_swaps_are_two_transactions() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.press(&button).await;
        let first = market.signature();
        let button = quoted(&market, "SOL_USDC_50%").await;
        // Jupiter repeats the transaction of the first swap once, and then finds a new one.
        market.jupiter().repeats = 1;
        market.press(&button).await;
        assert_eq!(market.text(), done(&market.signature()));
        assert_ne!(market.signature(), first);
        let button = quoted(&market, "SOL_USDC_50%").await;
        market.jupiter().repeats = 2;
        market.press(&button).await;
        assert_eq!(market.executions(), 2);
        assert!(!market.text().contains("Completed"), "{}", market.text());
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_pays_for_a_user_without_sol() {
        for fee_is_known in [true, false] {
            let market = Market::open();
            market.fund(4_000_000);
            market.press("cmd_swap").await;
            let (_, usdc) = market.buttons().into_iter().find(|(text, _)| text.contains("USDC")).unwrap();
            market.press(&usdc).await;
            let usdc = usdc.strip_prefix("swap_from_").unwrap();
            let button = quoted(&market, &format!("{usdc}_SOL_MAX")).await;
            let cost = "<b>Fee:</b> 1.00%\n<b>Sponsored network cost:</b> 0.000010246 SOL (already deducted)";
            assert!(market.text().contains(cost), "{}", market.text());
            if !fee_is_known {
                market.test.chain.change(|settings| settings.fee = None);
            }
            market.press(&button).await;
            assert!(market.text().starts_with("✅ <b>Swap Completed</b>\n\nSwapped 5 USDC\nReceived ~0.099989754 SOL"));
            assert!(market.requests("/order?").is_empty());
            let [swap] = &market.swaps()[..] else { panic!("one swap") };
            assert_eq!(crate::wallet::testing::message(swap).static_keys[0], market.operator);
            let cost = if fee_is_known { 5_000 } else { 10_246 };
            let sponsor = Sponsor { cost: Some(cost), reimbursement: Some(10_246), estimated: !fee_is_known };
            assert_eq!(market.test.app.stores.history.sponsored(0, i64::MAX).unwrap(), [sponsor]);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_new_route_through_another_token_is_the_same_price() {
        let market = Market::open();
        market.fund(0);
        (market.jupiter().amount_out, market.jupiter().least_out) = (4_000_000, 3_980_000);
        let button = quoted(&market, "USDC_SOL_100%").await;
        market.jupiter().has_way = true;
        market.press(&button).await;
        assert!(market.text().starts_with("✅ <b>Swap Completed</b>"), "{}", market.text());
        assert_eq!(market.executions(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_stops_paying_for_a_user_after_three_failures() {
        let failure = json!({ "InstructionError": [2, { "Custom": 1 }] });
        for (age_minutes, is_refused) in [(24 * 60 - 1, true), (24 * 60, false)] {
            let market = Market::open();
            // The bot finds the first one after a start.
            let signed = signed(&market).await;
            market.test.chain.set_status(&signed.signature, status("finalized", failure.clone()));
            restart_with(&market, Some(signed), age_minutes).await;
            market.fund(4_000_000);
            market.test.chain.land(Duration::ZERO, status("confirmed", failure.clone()));
            for executions in [1, 2] {
                let button = quoted(&market, "USDC_SOL_MAX").await;
                market.press(&button).await;
                assert!(market.text().starts_with("❌"), "{}", market.text());
                assert_eq!((market.executions(), market.open_swaps().len()), (executions, 0));
            }
            market.press("swap_amount_USDC_SOL_MAX").await;
            assert_eq!(market.text().starts_with("💰 Not enough SOL for fees"), is_refused, "{}", market.text());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_quote_from_before_the_last_failure_is_too_late() {
        let market = Market::open();
        market.fund(4_000_000);
        let button = quoted(&market, "USDC_SOL_MAX").await;
        let failures = &market.test.app.states.swaps.failures;
        let signed = signed(&market).await;
        market.hide_results();
        restart_with(&market, Some(signed), 0).await;
        let swap = market.open_swaps().remove(0);
        ["a", "b", "c"].iter().for_each(|signature| failures.end(&swap, signature, true));
        market.press(&button).await;
        assert!(market.text().starts_with("💰 Not enough SOL for fees"), "{}", market.text());
        assert_eq!(market.executions(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_chain_says_that_a_swap_failed() {
        let market = Market::open();
        market.fund(4_000_000);
        market.test.chain.lose();
        for executions in 1..=4 {
            let button = quoted(&market, "USDC_SOL_MAX").await;
            market.press(&button).await;
            assert!(market.text().starts_with("⛔ Transaction dropped"), "{}", market.text());
            assert_eq!(market.executions(), executions);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn sol_is_wrapped_and_unwrapped_without_jupiter() {
        let market = Market::open();
        let button = quoted(&market, "SOL_WSOL_50%").await;
        market.press(&button).await;
        let edits = market.test.tg.calls("editMessageText");
        let wrapping =
            "⏳ <b>Wrapping…</b>\n\nWrapping 0.995 SOL to WSOL...\n\n<i>This usually takes a few seconds.</i>";
        assert_eq!(edits[edits.len() - 2]["text"], wrapping);
        assert!(market.text().starts_with("✅ <b>Wrap Completed</b>\n\nWrapped 0.995 SOL to WSOL\n\n<a href="));

        market.wrap(SOL);
        let button = quoted(&market, "WSOL_SOL_25%").await;
        market.press(&button).await;
        let edits = market.test.tg.calls("editMessageText");
        let unwrapping =
            "⏳ <b>Unwrapping…</b>\n\nUnwrapping 0.25 WSOL to SOL...\n\n<i>This usually takes a few seconds.</i>";
        assert_eq!(edits[edits.len() - 2]["text"], unwrapping);
        assert!(market.text().starts_with("✅ <b>Unwrap Completed</b>\n\nUnwrapped 0.25 WSOL to SOL\n\n<a href="));
        assert_eq!((market.test.chain.payments().len(), market.executions()), (2, 0));
        assert!(market.history().is_empty(), "the history has only swaps through Jupiter");
        assert!(market.open_swaps().is_empty());
    }

    #[test]
    fn a_toast_says_only_what_worked() {
        assert_eq!(toast(SwapKind::Swap, &Ok(())), "✅ Swap submitted");
        assert_eq!(toast(SwapKind::Wrap, &Ok(())), "✅ Wrapped SOL to WSOL");
        assert_eq!(toast(SwapKind::Unwrap, &Ok(())), "✅ Unwrapped WSOL to SOL");
        assert_eq!(toast(SwapKind::Swap, &Err(SwapError::NotSent)), "");
    }

    #[tokio::test(start_paused = true)]
    async fn a_wrap_with_an_unknown_result_is_found_later() {
        let market = Market::open();
        let button = quoted(&market, "SOL_WSOL_50%").await;
        market.hide_results();
        market.press(&button).await;
        assert!(market.text().starts_with("⏳ <b>Still confirming</b>"), "{}", market.text());
        assert_eq!(market.open_swaps().len(), 1);
        market.find_results();
        recover(market.test.app.clone()).await.unwrap();
        assert!(market.text().starts_with("✅ <b>Wrap Completed</b>"), "{}", market.text());
        assert!(market.open_swaps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_wrap_without_enough_sol_is_not_sent() {
        let market = Market::open();
        let button = quoted(&market, "SOL_WSOL_50%").await;
        market.test.chain.change(|settings| settings.units = None);
        let refused = crate::wallet::testing::refusal(json!("InsufficientFundsForFee"), &[]);
        market.test.chain.rpc.on(move |_, method, _| (method == "sendTransaction").then(|| Err(refused.clone())));
        market.press(&button).await;
        assert!(market.text().starts_with("💰 Not enough SOL for fees"), "{}", market.text());
        assert!(market.open_swaps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_wrap_that_was_never_signed_has_its_reason() {
        let market = Market::open();
        let button = quoted(&market, "SOL_WSOL_50%").await;
        market.test.chain.rpc.on(|_, method, _| {
            (method == "getLatestBlockhash").then(|| Err(RpcError::json_rpc(-32_005, "Node is behind")))
        });
        market.press(&button).await;
        assert!(market.text().starts_with("❌"), "{}", market.text());
        assert!(market.open_swaps().is_empty() && market.test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_broken_database_does_not_hide_the_result() {
        let market = Market::open();
        let button = quoted(&market, "SOL_USDC_50%").await;
        let run = |file: &str, sql: &str| {
            rusqlite::Connection::open(market.test.dir.path().join(file)).unwrap().execute_batch(sql).unwrap()
        };
        run("transaction-history.sqlite", "DROP TABLE swap_stats");
        run(
            "swaps.sqlite",
            "CREATE TRIGGER broken BEFORE DELETE ON open_swaps BEGIN SELECT RAISE(ABORT, 'broken'); END",
        );
        market.press(&button).await;
        assert_eq!(market.text(), done(&market.signature()));
        assert_eq!(market.open_swaps().len(), 1);
        run("swaps.sqlite", "DROP TRIGGER broken");
        recover(market.test.app.clone()).await.unwrap();
        assert!(market.open_swaps().is_empty());
        assert_eq!(market.executions(), 1);
    }
}
