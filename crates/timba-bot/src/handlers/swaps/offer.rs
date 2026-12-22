//! The price of a swap at this moment, with everything that the bot needs to sign and send it.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Instruction;
use timba_runtime::solana::instructions::{set_compute_unit_limit, sets_compute_unit_limit, transfer_sol};
use timba_runtime::solana::lookup_table::LookupTable;
use timba_runtime::solana::message::MessageV0;
use timba_runtime::solana::Keypair;
use timba_runtime::{info, warn};

use super::jupiter::{Jupiter, JupiterError, Order, Terms, Trade};
use super::problem::SwapError;
use super::sponsor;
use crate::app::App;
use crate::store::swaps::{SwapFee, SwapPlan, SwapSponsor};
use crate::wallet::{network_fee, PaymentProblem, Prepared, SwapTerms, WalletError, ACCOUNT_DEPOSIT, MAX_SWAP_UNITS};

/// The same question gets the same answer for this time.
const OFFER_LIFE: Duration = Duration::from_secs(5);
/// For a transaction that the bot puts together. Jupiter chooses it for its own.
const OWN_SLIPPAGE_BPS: u64 = 50;
/// Room for one more signature than Jupiter counted.
const COST_MARGIN: u64 = 5_000;

#[derive(Debug, Clone, PartialEq)]
pub struct Offer {
    pub trade: Trade,
    /// Without terms, the taker pays only what Jupiter takes.
    pub terms: Option<Terms>,
    /// What the taker gets, without the repayment.
    pub amount_out: u64,
    pub least_out: u64,
    pub slippage_bps: u64,
    /// In percent, negative for a loss. Only to show it.
    pub price_impact: Option<f64>,
    /// The whole fee that a user reads.
    pub shown_fee_bps: u16,
    /// What the bot earns.
    pub fee: SwapFee,
    /// Lamports that the taker gives back to the operator in the same transaction.
    pub repayment: u64,
    /// The estimated network fee in lamports.
    pub network_fee: u64,
    /// Lamports that the taker may lose besides the swap.
    taker_cost: u64,
    /// Lamports that the taker may also lose for accounts that Jupiter does not name.
    taker_deposits: u64,
    /// Lamports that the operator may lose.
    sponsor_cost: u64,
    /// Lamports of the fee that pay the operator back.
    least_fee: u64,
    body: Body,
}

#[derive(Debug, Clone, PartialEq)]
enum Body {
    /// Jupiter built the transaction, and sends it.
    Order(Box<Order>),
    /// The bot puts the transaction together, and sends it.
    Own { instructions: Vec<Instruction>, tables: Vec<LookupTable> },
}

impl Offer {
    /// Asks Jupiter for the best swap now.
    pub async fn find(app: &App, trade: &Trade, terms: Option<&Terms>) -> Result<Self, SwapError> {
        let sponsor = terms.map(|terms| terms.payer).filter(|payer| *payer != trade.taker);
        let order = match (Jupiter::of(app).order(trade, terms).await, sponsor) {
            // The operator pays only for accounts that the taker does not have yet.
            (Ok(order), Some(sponsor)) => {
                app.wallet.opens_only_new(&sponsor, &order.transaction).await?.then_some(order)
            }
            (Ok(order), None) => (terms.is_some() || !order.has_other_signer()).then_some(order),
            // Jupiter knows fewer routes when another wallet pays for the network.
            (Err(JupiterError::NoRoute), Some(_)) => None,
            (Err(error), _) => return Err(error.into()),
        };
        match order {
            Some(order) => Self::from_order(app, order, terms).await,
            None => Self::build(app, trade, terms).await,
        }
    }

    /// The same, or the answer from a few seconds ago. For quotes, not for swaps.
    pub async fn recent(app: &App, trade: &Trade, terms: &Terms) -> Result<Self, SwapError> {
        let offers = &app.states.swaps.offers;
        if let Some(offer) = offers.get(&(*trade, *terms)) {
            return Ok(offer);
        }
        let offer = Self::find(app, trade, Some(terms)).await?;
        offers.put((*trade, *terms), offer.clone(), OFFER_LIFE);
        Ok(offer)
    }

    async fn from_order(app: &App, order: Order, terms: Option<&Terms>) -> Result<Self, SwapError> {
        let trade = order.trade;
        // The payer spends what Jupiter named. Only a taker also pays for accounts that Jupiter did
        // not name: the operator would not get them back.
        let most = order.cost.saturating_add(COST_MARGIN);
        let (mut taker_cost, mut sponsor_cost, mut least_fee) = (most.min(app.config.limits.swap_min_lamports), 0, 0);
        let mut taker_deposits = unnamed_deposits(app, taker_cost);
        if has_sponsor(&trade, terms) {
            if order.fee_mint != Some(WRAPPED_SOL_MINT) || order.cost == 0 {
                let reason = format!("no way to pay the operator back: {:?}, cost {}", order.fee_mint, order.cost);
                return Err(JupiterError::BadAnswer(reason).into());
            }
            let recovered = sponsor::recovered(order.fee_bps.unwrap_or_default(), order.amount_out);
            if order.cost > recovered {
                let reason = format!("the fee returns {recovered} lamports and the swap costs {}", order.cost);
                return Err(SwapError::problem(PaymentProblem::AmountTooSmall, reason));
            }
            (taker_cost, taker_deposits, sponsor_cost, least_fee) = (0, 0, most.min(recovered), order.cost);
            sponsor::check_operator(app, sponsor_cost).await?;
        }
        Ok(Self {
            trade,
            terms: terms.copied(),
            amount_out: order.amount_out,
            least_out: order.least_out,
            slippage_bps: order.slippage_bps,
            price_impact: order.price_impact,
            shown_fee_bps: order.whole_fee_bps.or(terms.map(|terms| terms.fee_bps)).unwrap_or_default(),
            fee: SwapFee { mint: order.fee_mint, amount: order.fee_amount, bps: order.fee_bps },
            repayment: 0,
            network_fee: order.network_fee,
            taker_cost,
            taker_deposits,
            sponsor_cost,
            least_fee,
            body: Body::Order(Box::new(order)),
        })
    }

    /// A swap to SOL whose transaction the bot puts together. A user pays the operator back in
    /// the same transaction, so both happen or none.
    async fn build(app: &App, trade: &Trade, terms: Option<&Terms>) -> Result<Self, SwapError> {
        let mut build = Jupiter::of(app).build(trade, terms, OWN_SLIPPAGE_BPS).await?;
        let payer = terms.map_or(trade.taker, |terms| terms.payer);
        let is_sponsored = has_sponsor(trade, terms);
        if is_sponsored {
            build.swap = app.wallet.open_only_new(&payer, build.swap).await?;
        }
        let signers = if is_sponsored { 2 } else { 1 };
        let assemble = |units: u64, repayment: u64| -> Vec<Instruction> {
            // A limit is at most 1.4 million.
            let limit = set_compute_unit_limit(u32::try_from(units).unwrap_or(u32::MAX));
            let budget = build.budget.iter().filter(|instruction| !sets_compute_unit_limit(instruction)).cloned();
            let repay = is_sponsored.then(|| transfer_sol(&trade.taker, &payer, repayment));
            let swap = build.swap.iter().cloned().chain(repay).chain(build.other.iter().cloned());
            std::iter::once(limit).chain(budget).chain(swap).collect()
        };
        let trial = assemble(MAX_SWAP_UNITS, 0);
        let probe = app.wallet.probe_swap(&payer, &trial, &build.tables).await?;
        let units = probe.units.saturating_mul(6).div_ceil(5).min(MAX_SWAP_UNITS);
        let network_fee_now = network_fee(signers, &assemble(units, 0));
        // Deposits of accounts that the swap closes go to the user.
        let deposits = probe.payer_loss.saturating_sub(network_fee(signers, &trial));
        let repayment = if is_sponsored { network_fee_now.saturating_add(deposits) } else { 0 };
        let rest = |lamports: u64| lamports.checked_sub(repayment).filter(|rest| *rest > 0);
        let (Some(amount_out), Some(least_out)) = (rest(build.amount_out), rest(build.least_out)) else {
            let reason = format!("the swap gives {} lamports and costs {repayment}", build.least_out);
            return Err(SwapError::problem(PaymentProblem::AmountTooSmall, reason));
        };
        let (mut taker_cost, mut sponsor_cost) = (network_fee_now, 0);
        if is_sponsored {
            sponsor::check_operator(app, repayment).await?;
            (taker_cost, sponsor_cost) = (0, network_fee_now);
        }
        let fee_bps = terms.map(|terms| terms.fee_bps);
        Ok(Self {
            trade: *trade,
            terms: terms.copied(),
            amount_out,
            least_out,
            slippage_bps: OWN_SLIPPAGE_BPS,
            price_impact: None,
            shown_fee_bps: fee_bps.unwrap_or_default(),
            fee: SwapFee { mint: Some(WRAPPED_SOL_MINT), amount: None, bps: fee_bps },
            repayment,
            network_fee: network_fee_now,
            taker_cost,
            taker_deposits: if is_sponsored { 0 } else { unnamed_deposits(app, taker_cost) },
            sponsor_cost,
            least_fee: 0,
            body: Body::Own { instructions: assemble(units, repayment), tables: build.tables },
        })
    }

    /// Whether a newer offer is good enough for a user who confirmed this one. Even its worst
    /// result may be only as far below the confirmed minimum as that is below the confirmed amount.
    pub fn accepts(&self, newer: &Self) -> bool {
        let slippage = self.amount_out.saturating_sub(self.least_out);
        newer.amount_out >= self.least_out && newer.least_out >= self.least_out.saturating_sub(slippage)
    }

    /// The lamports that a swap to SOL adds to the wallet, at least.
    pub fn least_gain(&self) -> u64 {
        self.least_out.saturating_sub(self.taker_cost)
    }

    /// The least lamports that a swap to SOL gives for its tokens after the network fee. A deposit
    /// that the taker gets and pays back does not make it worse.
    pub fn least_value(&self) -> u64 {
        self.least_out.saturating_add(self.repayment.saturating_sub(self.network_fee))
    }

    /// The lamports that the taker pays for the network.
    pub fn own_network_fee(&self) -> u64 {
        if self.is_sponsored() {
            0
        } else {
            self.network_fee
        }
    }

    /// The same offer for a taker who may lose at most `lamports` besides the swap.
    pub fn limit_costs(self, lamports: u64) -> Self {
        let taker_cost = self.taker_cost.min(lamports);
        let taker_deposits = self.taker_deposits.min(lamports - taker_cost);
        Self { taker_cost, taker_deposits, ..self }
    }

    /// Puts what this offer gives into the plan of a swap.
    pub fn update(&self, plan: SwapPlan) -> SwapPlan {
        let sponsor = SwapSponsor { estimate: self.network_fee, repayment: self.repayment };
        let sponsor = self.is_sponsored().then_some(sponsor);
        SwapPlan { amount_out: self.amount_out, fee: self.fee, sponsor, ..plan }
    }

    /// Whether the operator pays for the network.
    pub fn is_sponsored(&self) -> bool {
        has_sponsor(&self.trade, self.terms.as_ref())
    }

    /// Signs the swap when it gives at least `least_out` and costs no more than this offer says.
    /// Sends nothing.
    pub async fn sign(&self, app: &App, taker: &Arc<Keypair>, least_out: u64) -> Result<Prepared, WalletError> {
        let operator = if self.is_sponsored() { Some(app.wallet.operator()?) } else { None };
        let terms = SwapTerms {
            taker,
            sponsor: operator.as_ref(),
            input: self.trade.input,
            output: self.trade.output,
            amount: self.trade.amount,
            least_out,
            promised_out: self.least_out.saturating_add(self.repayment),
            taker_cost: self.taker_cost,
            taker_deposits: self.taker_deposits,
            repayment: match self.body {
                // The deposit of an account that the swap closes.
                Body::Order(_) => ACCOUNT_DEPOSIT,
                Body::Own { .. } => self.repayment,
            },
            sponsor_cost: self.sponsor_cost,
            least_fee: self.least_fee,
        };
        let (transaction, deadline) = match &self.body {
            Body::Order(order) => (order.transaction.clone(), order.last_valid_block_height),
            Body::Own { instructions, tables } => {
                let lifetime = app.wallet.fresh_blockhash().await?;
                let payer = operator.as_ref().unwrap_or(taker).address();
                let message = MessageV0::compile(&payer, &lifetime.blockhash, instructions, tables)?;
                (message.into_transaction(), Some(lifetime.last_valid_block_height))
            }
        };
        app.wallet.sign_swap(transaction, deadline, &terms).await
    }

    /// Sends the signed swap and waits for its result. `Expired` and `Failed` mean that nothing
    /// was swapped. After `OutcomeUnknown` it may still happen.
    pub async fn send(&self, app: &App, signed: &Prepared) -> Result<(), WalletError> {
        match &self.body {
            Body::Own { .. } => find_unknown(app, signed, app.wallet.submit(signed).await).await,
            Body::Order(order) => match Jupiter::of(app).execute(&order.request_id, signed).await {
                // Only the chain knows the result.
                Ok(()) => app.wallet.settle(signed, None).await,
                Err(error) => {
                    warn!("Jupiter did not confirm the swap {}, asking the chain: {error}", signed.signature);
                    find_result(app, signed).await
                }
            },
        }
    }
}

/// Whether another wallet than the taker pays for the network.
fn has_sponsor(trade: &Trade, terms: Option<&Terms>) -> bool {
    terms.is_some_and(|terms| terms.payer != trade.taker)
}

/// Lamports for new accounts of others that a swap needs, such as the fee account of a pool. With
/// the other costs, a swap never takes more than the SOL that an amount leaves for fees.
fn unnamed_deposits(app: &App, taker_cost: u64) -> u64 {
    app.config.limits.swap_min_lamports.saturating_sub(taker_cost)
}

/// Asks the chain when the first answer about a sent transaction does not tell its result.
pub(super) async fn find_unknown(
    app: &App,
    signed: &Prepared,
    result: Result<(), WalletError>,
) -> Result<(), WalletError> {
    match result {
        Err(WalletError::OutcomeUnknown { .. }) => find_result(app, signed).await,
        result => result,
    }
}

/// Finds out on the chain what happened to a swap that was sent, or that may have been. It sends
/// the same signed bytes again, which can never swap twice.
pub(super) async fn find_result(app: &App, signed: &Prepared) -> Result<(), WalletError> {
    if let Err(error) = app.wallet.resend(signed).await {
        info!("The swap {} was not sent again: {error}", signed.signature);
    }
    app.wallet.settle(signed, None).await
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use timba_protocol::address::{ASSOCIATED_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID};
    use timba_protocol::Address;
    use timba_runtime::solana::instructions::set_compute_unit_price;

    use super::*;
    use crate::handlers::swaps::testing::{account_of, Market, RENT, WAY_MINT};
    use crate::handlers::wallet::testing::SOL;
    use crate::store::swaps::SwapKind;
    use crate::tokens::registry::{JUPITER_PROGRAM, USDC_MINT};
    use crate::tokens::Token;
    use crate::wallet::testing::{message, status, token_data};

    fn sells_usdc(market: &Market) -> Trade {
        Trade { input: USDC_MINT, output: WRAPPED_SOL_MINT, amount: 5_000_000, taker: market.owner() }
    }

    fn sponsored(market: &Market) -> Terms {
        Terms { fee_bps: 255, payer: market.operator, all_routers: false }
    }

    fn own(market: &Market) -> Terms {
        Terms { fee_bps: 100, payer: market.owner(), all_routers: true }
    }

    async fn find(market: &Market, terms: Terms) -> Result<Offer, SwapError> {
        Offer::find(&market.test.app, &sells_usdc(market), Some(&terms)).await
    }

    fn problem(error: SwapError) -> PaymentProblem {
        match error {
            SwapError::Problem { problem, .. } => problem,
            error => panic!("{error}"),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_taker_pays_at_most_what_jupiter_named() {
        let market = Market::open();
        let offer = find(&market, own(&market)).await.unwrap();
        assert!(!offer.is_sponsored());
        assert_eq!((offer.taker_cost, offer.sponsor_cost, offer.network_fee), (5_100 + 5_000, 0, 5_100));
        assert_eq!((offer.shown_fee_bps, offer.repayment, offer.price_impact), (100, 0, Some(-0.1)));
        assert_eq!((offer.least_value(), offer.least_gain()), (99_000_000, 99_000_000 - 10_100));
        // Never more than the SOL that the amount leaves for fees.
        market.jupiter().fields = json!({ "rentFeeLamports": 9_990_000 });
        assert_eq!(find(&market, own(&market)).await.unwrap().taker_cost, 10_000_000);
        let trade = Trade { input: WRAPPED_SOL_MINT, output: USDC_MINT, ..sells_usdc(&market) };
        for (rent, cost) in [(0, 10_100), (9_989_899, 9_999_999), (9_990_000, 10_000_000)] {
            market.jupiter().fields = json!({ "rentFeeLamports": rent });
            let offer = Offer::find(&market.test.app, &trade, Some(&own(&market))).await.unwrap();
            assert_eq!(offer.taker_cost, cost, "the same rule for every token");
        }
        // A swap of the operator itself has no fee and no other payer.
        market.jupiter().fields = json!({});
        let offer = Offer::find(&market.test.app, &sells_usdc(&market), None).await.unwrap();
        assert_eq!((offer.shown_fee_bps, offer.is_sponsored(), offer.taker_cost), (0, false, 10_100));
        assert_eq!(offer.fee.bps, None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_may_open_accounts_that_jupiter_does_not_name() {
        let market = Market::open();
        let (app, taker) = (&market.test.app, market.test.app.wallet.signer(7).unwrap());
        for trade in [sells_usdc(&market), Trade { input: WRAPPED_SOL_MINT, output: USDC_MINT, ..sells_usdc(&market) }]
        {
            // With the network fee, never more than the SOL that the amount leaves for fees.
            for (lamports, works) in [(RENT, true), (10_000_000 - 5_100, true), (10_000_000 - 5_099, false)] {
                (market.jupiter().opens, market.jupiter().gives) = (lamports, Some(99_000_000));
                let offer = Offer::find(app, &trade, Some(&own(&market))).await.unwrap();
                assert_eq!(offer.sign(app, &taker, offer.least_out).await.is_ok(), works, "{lamports} {trade:?}");
                assert_eq!(offer.taker_cost, 10_100);
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_fee_must_pay_the_sponsor_back() {
        let market = Market::open();
        let offer = find(&market, sponsored(&market)).await.unwrap();
        assert!(offer.is_sponsored());
        assert_eq!((offer.taker_cost, offer.sponsor_cost, offer.repayment), (0, 5_100 + 5_000, 0));
        assert_eq!(offer.taker_deposits, 0, "the operator pays only for what Jupiter names");

        // The whole fee of Jupiter is what a user reads.
        market.jupiter().fields = json!({ "feeBps": 265, "rentFeeLamports": 1_550_000 - 5_100 });
        let offer = find(&market, sponsored(&market)).await.unwrap();
        assert_eq!((offer.shown_fee_bps, offer.sponsor_cost), (265, 1_550_000), "no more than the fee returns");
        let taker = market.test.app.wallet.signer(7).unwrap();
        for (paid, works) in [(1_549_999, false), (1_550_000, true)] {
            market.jupiter().pays_fee = Some(paid);
            let offer = find(&market, sponsored(&market)).await.unwrap();
            assert_eq!(offer.sign(&market.test.app, &taker, offer.least_out).await.is_ok(), works, "{paid}");
        }
        market.jupiter().fields = json!({ "rentFeeLamports": 1_550_000 - 5_099 });
        assert_eq!(problem(find(&market, sponsored(&market)).await.unwrap_err()), PaymentProblem::AmountTooSmall);
        for fields in [
            json!({ "feeMint": USDC_MINT.to_base58() }),
            json!({ "signatureFeeLamports": 0, "prioritizationFeeLamports": 0 }),
        ] {
            market.jupiter().fields = fields;
            let error = find(&market, sponsored(&market)).await.unwrap_err();
            assert!(matches!(error, SwapError::Jupiter(JupiterError::BadAnswer(_))), "{error}");
        }
        market.jupiter().fields = json!({});
        // The reserve, all that the swap may cost, and the margin.
        let needed = 12_000_000 + 2 * RENT + 10_100 + 400_000;
        market.test.chain.fund(&market.operator, needed);
        assert!(find(&market, sponsored(&market)).await.is_ok());
        market.test.chain.fund(&market.operator, needed - 1);
        assert_eq!(problem(find(&market, sponsored(&market)).await.unwrap_err()), PaymentProblem::NotEnoughSolForFees);
    }

    #[tokio::test(start_paused = true)]
    async fn a_newer_offer_may_be_a_little_worse() {
        let market = Market::open();
        let offer = |amount_out: u64, least_out: u64| {
            (market.jupiter().amount_out, market.jupiter().least_out) = (amount_out, least_out);
            find(&market, own(&market))
        };
        let confirmed = offer(100, 98).await.unwrap();
        for (amount_out, least_out, accepted) in
            [(100, 98, true), (200, 96, true), (98, 96, true), (97, 96, false), (98, 95, false)]
        {
            let newer = offer(amount_out, least_out).await.unwrap();
            assert_eq!(confirmed.accepts(&newer), accepted, "{amount_out} {least_out}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_same_question_has_the_same_answer_for_five_seconds() {
        let market = Market::open();
        let app = &market.test.app;
        let (trade, terms) = (sells_usdc(&market), own(&market));
        let first = Offer::recent(app, &trade, &terms).await.unwrap();
        tokio::time::advance(Duration::from_millis(4_999)).await;
        assert_eq!(Offer::recent(app, &trade, &terms).await.unwrap(), first);
        Offer::recent(app, &Trade { amount: 1, ..trade }, &terms).await.unwrap();
        Offer::recent(app, &trade, &sponsored(&market)).await.unwrap();
        assert_eq!(market.requests("/order?").len(), 3);
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_ne!(Offer::recent(app, &trade, &terms).await.unwrap(), first);
    }

    /// Jupiter finds no route with another payer, and answers with instructions instead.
    fn build_only(market: &Market, amount_out: u64, least_out: u64) {
        market.jupiter().refusal = Some((400, json!({ "error": "Failed to get quotes" })));
        market.offer_build(market.owner(), market.operator, (amount_out, least_out));
        // The swap closes an account whose deposit the operator paid, and its fee is for 1.4M units.
        leaves(&market.test.chain, &market.operator, 2 * SOL - 11_400 - RENT);
    }

    fn leaves(chain: &crate::wallet::testing::FakeChain, owner: &Address, lamports: u64) {
        chain.simulate_account(owner, Some((&SYSTEM_PROGRAM_ID, lamports, &[])));
    }

    #[tokio::test(start_paused = true)]
    async fn the_bot_builds_a_swap_that_repays_the_operator() {
        let market = Market::open();
        build_only(&market, 100_000_000, 99_000_000);
        let offer = find(&market, sponsored(&market)).await.unwrap();
        // Two signatures and 240,000 units at 0.001 lamports, and the deposit.
        let (network_fee, repayment) = (10_240, 10_240 + RENT);
        assert_eq!((offer.network_fee, offer.repayment, offer.sponsor_cost), (network_fee, repayment, network_fee));
        assert_eq!((offer.amount_out, offer.least_out), (100_000_000 - repayment, 99_000_000 - repayment));
        assert_eq!((offer.taker_cost, offer.taker_deposits), (0, 0));
        assert_eq!((offer.shown_fee_bps, offer.slippage_bps), (255, 50));
        assert_eq!((offer.least_value(), offer.least_gain()), (99_000_000 - network_fee, 99_000_000 - repayment));
        assert_eq!(offer.fee, SwapFee { mint: Some(WRAPPED_SOL_MINT), amount: None, bps: Some(255) });
        let url = &market.requests("/build?")[0].url;
        assert!(url.contains("&slippageBps=50&platformFeeBps=255&"), "{url}");

        // The operator gets its money back in the same transaction, and the taker gets the rest.
        let (chain, app) = (&market.test.chain, &market.test.app);
        leaves(chain, &market.operator, 2 * SOL);
        leaves(chain, &market.owner(), 2 * SOL + offer.least_out);
        let usdc = token_data(&USDC_MINT, &market.owner(), 0, None);
        chain.simulate_account(&account_of(&market.owner(), &USDC_MINT), Some((&TOKEN_PROGRAM_ID, RENT, &usdc)));
        let taker = app.wallet.signer(7).unwrap();
        let signed = offer.sign(app, &taker, offer.least_out).await.unwrap();
        let sent = message(&signed.wire);
        assert_eq!(sent.static_keys[0], market.operator);
        let instructions = sent.instructions(&[]).unwrap();
        assert_eq!(instructions[0], set_compute_unit_limit(240_000));
        assert_eq!(instructions[1], set_compute_unit_price(1_000));
        assert_eq!(opened(&instructions), [WRAPPED_SOL_MINT, WAY_MINT]);
        assert_eq!(instructions[4].program_id, JUPITER_PROGRAM);
        assert_eq!(instructions[5].data, transfer_sol(&market.owner(), &market.operator, repayment).data);
        assert_eq!(instructions[5].accounts[1].address, market.operator);
        assert_eq!((instructions[6].data.as_slice(), instructions.len()), (&[17][..], 7));

        offer.send(app, &signed).await.unwrap();
        assert_eq!(chain.sent(), std::slice::from_ref(&signed.wire));
        assert!(market.requests("/execute").is_empty());
        // One lamport too few for the taker.
        leaves(chain, &market.owner(), 2 * SOL + offer.least_out - 1);
        assert!(offer.sign(app, &taker, offer.least_out).await.is_err());
        let plan = plan(&offer);
        assert_eq!((plan.amount, plan.amount_out), (5, offer.amount_out));
        assert_eq!(plan.sponsor, Some(SwapSponsor { estimate: network_fee, repayment }));
        assert_eq!(plan.fee, offer.fee);
    }

    /// The tokens whose accounts these instructions open.
    fn opened(instructions: &[Instruction]) -> Vec<Address> {
        let open = instructions.iter().filter(|instruction| instruction.program_id == ASSOCIATED_TOKEN_PROGRAM_ID);
        open.map(|instruction| instruction.accounts[3].address).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_opens_only_accounts_that_do_not_exist() {
        let market = Market::open();
        market.offer_build(market.owner(), market.operator, (100_000_000, 99_000_000));
        let (chain, app) = (&market.test.chain, &market.test.app);
        let taker = app.wallet.signer(7).unwrap();
        let instructions = |offer: &Offer| match &offer.body {
            Body::Own { instructions, .. } => Some(instructions.clone()),
            Body::Order(_) => None,
        };
        // Anybody can send SOL to the address of an account.
        let wrapped = account_of(&market.owner(), &WRAPPED_SOL_MINT);
        chain.set_account(&wrapped, &SYSTEM_PROGRAM_ID, 5, &[]);
        let offer = find(&market, sponsored(&market)).await.unwrap();
        assert_eq!(instructions(&offer), None);
        assert!(offer.sign(app, &taker, offer.least_out).await.is_ok());

        // Without a new account, the operator pays only the network fee.
        market.wrap(7);
        leaves(chain, &market.operator, 2 * SOL - 11_400);
        let error = offer.sign(app, &taker, offer.least_out).await.unwrap_err().to_string();
        assert!(error.contains("no swap needs the instruction 01"), "{error}");
        let offer = find(&market, sponsored(&market)).await.unwrap();
        assert_eq!(opened(&instructions(&offer).unwrap()), [WAY_MINT]);
        assert_eq!((offer.repayment, offer.least_out), (10_240, 99_000_000 - 10_240));
        leaves(chain, &market.operator, 2 * SOL);
        leaves(chain, &market.owner(), 2 * SOL + offer.least_out);
        let usdc = token_data(&USDC_MINT, &market.owner(), 0, None);
        chain.simulate_account(&account_of(&market.owner(), &USDC_MINT), Some((&TOKEN_PROGRAM_ID, RENT, &usdc)));
        assert!(offer.sign(app, &taker, offer.least_out).await.is_ok());

        market.hold(WAY_MINT, 1);
        let offer = find(&market, sponsored(&market)).await.unwrap();
        assert!(opened(&instructions(&offer).unwrap()).is_empty());
        // The taker pays for its own accounts, whether they exist or not.
        assert_eq!(instructions(&find(&market, own(&market)).await.unwrap()), None);
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_pays_for_its_own_swap_when_jupiter_would() {
        let market = Market::open();
        let (operator, lamports) = (market.operator, 9_999_999);
        market.stock_operator(lamports, &[(USDC_MINT, 5_000_000)]);
        market.offer_build(operator, operator, (100_000_000, 99_000_000));
        let (app, chain) = (&market.test.app, &market.test.chain);
        let trade = Trade { taker: operator, ..sells_usdc(&market) };
        let offer = Offer::find(app, &trade, None).await.unwrap();
        // One signature and 240,000 units at 0.001 lamports.
        assert_eq!((offer.network_fee, offer.taker_cost, offer.taker_deposits), (5_240, 5_240, 10_000_000 - 5_240));
        assert_eq!((offer.repayment, offer.sponsor_cost, offer.least_fee), (0, 0, 0));
        assert_eq!((offer.amount_out, offer.least_out), (100_000_000, 99_000_000));
        assert_eq!((offer.is_sponsored(), offer.shown_fee_bps, offer.fee.bps), (false, 0, None));

        let key = app.wallet.operator().unwrap();
        leaves(chain, &operator, lamports + 99_000_000 - 5_241);
        assert!(offer.sign(app, &key, offer.least_out).await.is_err());
        leaves(chain, &operator, lamports + 99_000_000 - 5_240);
        let signed = offer.sign(app, &key, offer.least_out).await.unwrap();
        assert_eq!(message(&signed.wire).header.num_required_signatures, 1);
    }

    /// The plan of a swap after this offer.
    fn plan(offer: &Offer) -> SwapPlan {
        let token = Token { mint: USDC_MINT, ticker: "USDC".into(), decimals: 6, native: false };
        let plan = SwapPlan {
            kind: SwapKind::Swap,
            from: token.clone(),
            to: token,
            amount: 5,
            amount_out: 6,
            fee: SwapFee::default(),
            sponsor: None,
        };
        offer.update(plan)
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_cannot_repay_the_operator_is_too_small() {
        let market = Market::open();
        let repayment = 10_240 + RENT;
        for (amount_out, least_out, works) in
            [(repayment + 2, repayment + 1, true), (repayment + 2, repayment, false), (repayment, repayment, false)]
        {
            build_only(&market, amount_out, least_out);
            let result = find(&market, sponsored(&market)).await;
            assert_eq!(result.is_ok(), works, "{amount_out} {least_out}");
            assert!(result.err().is_none_or(|error| problem(error) == PaymentProblem::AmountTooSmall));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_needs_its_reserve_for_a_built_swap() {
        let market = Market::open();
        build_only(&market, 100_000_000, 99_000_000);
        let poor = 16_000_000;
        market.test.chain.fund(&market.operator, poor);
        leaves(&market.test.chain, &market.operator, poor - 11_400 - RENT);
        assert_eq!(problem(find(&market, sponsored(&market)).await.unwrap_err()), PaymentProblem::NotEnoughSolForFees);
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_missing_route_leads_to_an_own_transaction() {
        let market = Market::open();
        build_only(&market, 100_000_000, 99_000_000);
        assert_eq!(find(&market, own(&market)).await, Err(JupiterError::NoRoute.into()));
        let trade = sells_usdc(&market);
        assert_eq!(Offer::find(&market.test.app, &trade, None).await, Err(JupiterError::NoRoute.into()));
        market.jupiter().refusal = Some((503, json!({})));
        assert!(find(&market, sponsored(&market)).await.unwrap_err().is_busy());
        assert!(market.requests("/build?").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_built_swap_with_a_lost_answer_is_looked_up() {
        let market = Market::open();
        build_only(&market, 100_000_000, 99_000_000);
        let app = &market.test.app;
        let offer = find(&market, sponsored(&market)).await.unwrap();
        let wallet = &app.wallet;
        let signed = wallet.prepare(&wallet.wrap_payment(&wallet.signer(7).unwrap(), 5).await.unwrap()).await.unwrap();
        // It arrives only after the usual wait for a confirmation.
        market.test.chain.lose();
        market.test.chain.set_status_after(
            Duration::from_secs(80),
            &signed.signature,
            status("confirmed", Value::Null),
        );
        market.test.chain.change(|settings| settings.blockhash_life = 1_000);
        let late = Prepared { last_valid_block_height: 9_999, ..signed };
        assert_eq!(offer.send(app, &late).await, Ok(()));
    }
}
