//! The price of a swap at this moment, with everything that the bot needs to sign and send it.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Instruction;
use timba_runtime::solana::lookup_table::LookupTable;
use timba_runtime::solana::message::MessageV0;
use timba_runtime::solana::Keypair;
use timba_runtime::{info, warn};

use super::draft::{Draft, OWN_SLIPPAGE_BPS};
use super::jupiter::{Build, Jupiter, Order, Terms, Trade, FEE_BPS};
use super::problem::SwapError;
use super::sponsor;
use crate::app::App;
use crate::store::swaps::{SwapFee, SwapPlan, SwapSponsor};
use crate::wallet::{network_fee, Prepared, SwapTerms, WalletError, LOAN, MAX_SWAP_UNITS};

/// The same question gets the same answer for this time.
const OFFER_LIFE: Duration = Duration::from_secs(5);
/// Room for one more signature than Jupiter counted.
const COST_MARGIN: u64 = 5_000;
/// More compute units than the end of an own transaction uses, and than each close before it. A
/// probe leaves them out.
const END_UNITS: u64 = 5_000;

#[derive(Debug, Clone, PartialEq)]
pub struct Offer {
    pub trade: Trade,
    /// Without terms, the taker pays only what Jupiter takes.
    pub terms: Option<Terms>,
    /// What the taker gets, without the sponsored cost.
    pub amount_out: u64,
    pub least_out: u64,
    pub slippage_bps: u64,
    /// In percent, negative for a loss. Only to show it.
    pub price_impact: Option<f64>,
    /// The whole fee that a user reads.
    pub shown_fee_bps: u16,
    /// What the bot earns.
    pub fee: SwapFee,
    /// What the network and new accounts take from a swap that the operator pays for, in lamports.
    pub sponsored_cost: u64,
    /// The estimated network fee in lamports.
    pub network_fee: u64,
    /// Lamports that the taker may lose besides the swap.
    taker_cost: u64,
    /// Lamports that the taker may also lose for accounts that Jupiter does not name.
    taker_deposits: u64,
    /// The most lamports that the operator pays for the network.
    sponsor_cost: u64,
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
        if terms.is_some_and(|terms| terms.sponsor.is_some()) {
            return Self::build(app, trade, terms).await;
        }
        let order = Jupiter::of(app).order(trade, terms).await?;
        if terms.is_none() && order.has_other_signer() {
            return Self::build(app, trade, None).await;
        }
        Ok(Self::from_order(app, order, terms))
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

    fn from_order(app: &App, order: Order, terms: Option<&Terms>) -> Self {
        // The taker spends what Jupiter named, and what it opens for others without naming it.
        let taker_cost = order.cost.saturating_add(COST_MARGIN).min(app.config.limits.swap_min_lamports);
        Self {
            trade: order.trade,
            terms: terms.copied(),
            amount_out: order.amount_out,
            least_out: order.least_out,
            slippage_bps: order.slippage_bps,
            price_impact: order.price_impact,
            shown_fee_bps: order.whole_fee_bps.or(terms.map(|_| FEE_BPS)).unwrap_or_default(),
            fee: SwapFee { mint: order.fee_mint, amount: order.fee_amount, bps: order.fee_bps },
            sponsored_cost: 0,
            network_fee: order.network_fee,
            taker_cost,
            taker_deposits: unnamed_deposits(app, taker_cost),
            sponsor_cost: 0,
            body: Body::Order(Box::new(order)),
        }
    }

    /// A swap to SOL whose transaction the bot puts together. The operator lends a user the SOL for
    /// new accounts, and gets it back in the same transaction with the network fee.
    async fn build(app: &App, trade: &Trade, terms: Option<&Terms>) -> Result<Self, SwapError> {
        let mut draft = Draft::find(app, trade, terms).await?;
        let is_sponsored = terms.is_some_and(|terms| terms.sponsor.is_some());
        // The wrapped SOL stays in its account here. All other SOL that is missing is a cost.
        let trial = draft.trial(MAX_SWAP_UNITS);
        if is_sponsored {
            sponsor::check_operator(app, network_fee(draft.signers, &trial)).await?;
        }
        let closes = std::mem::take(&mut draft.closes);
        let probe = app.wallet.probe_swap(&draft.payer, &trade.taker, &trial, &draft.build.tables, closes).await?;
        let end_units = END_UNITS.saturating_mul(1 + probe.closes.len() as u64);
        let units = probe.units.saturating_add(end_units).saturating_mul(6).div_ceil(5).min(MAX_SWAP_UNITS);
        let network_fee = network_fee(draft.signers, &draft.trial(units));

        let (mut sponsored_cost, mut sponsor_cost, mut least_wallet) = (0, 0, 0);
        let (mut taker_cost, mut taker_deposits) = (network_fee, unnamed_deposits(app, network_fee));
        if is_sponsored {
            let deposits = u64::try_from(i128::from(LOAN) - probe.taker_gain).unwrap_or(0);
            sponsored_cost = network_fee.saturating_add(deposits);
            sponsor_cost = network_fee.min(app.config.limits.swap_min_lamports);
            (taker_cost, taker_deposits) = (0, 0);
            // The network refuses a wallet with less.
            least_wallet =
                app.wallet.rpc().get_minimum_balance_for_rent_exemption(0).await.map_err(WalletError::from)?;
        }
        let rest = |lamports: u64| {
            let rest = lamports.checked_sub(sponsored_cost).filter(|rest| *rest > 0);
            rest.filter(|rest| probe.taker_had.saturating_add(*rest) >= least_wallet)
        };
        let Build { amount_out, least_out, price_impact, .. } = draft.build;
        let (Some(amount_out), Some(least_out)) = (rest(amount_out), rest(least_out)) else {
            return Err(SwapError::TooCostly { gives: least_out, costs: sponsored_cost });
        };
        let fee_bps = terms.map(|_| FEE_BPS);
        Ok(Self {
            trade: *trade,
            terms: terms.copied(),
            amount_out,
            least_out,
            slippage_bps: OWN_SLIPPAGE_BPS,
            price_impact,
            shown_fee_bps: fee_bps.unwrap_or_default(),
            fee: SwapFee { mint: Some(WRAPPED_SOL_MINT), amount: None, bps: fee_bps },
            sponsored_cost,
            network_fee,
            taker_cost,
            taker_deposits,
            sponsor_cost,
            body: Body::Own {
                instructions: draft.whole(units, network_fee, &probe.closes),
                tables: draft.build.tables,
            },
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

    /// The least lamports that a swap to SOL gives for its tokens, before all costs.
    pub fn least_value(&self) -> u64 {
        self.least_out.saturating_add(self.sponsored_cost)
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
        let sponsor = SwapSponsor { estimate: self.network_fee, repayment: self.network_fee };
        let sponsor = self.is_sponsored().then_some(sponsor);
        SwapPlan { amount_out: self.amount_out, fee: self.fee, sponsor, ..plan }
    }

    /// Whether the operator pays for the network.
    pub fn is_sponsored(&self) -> bool {
        self.terms.is_some_and(|terms| terms.sponsor.is_some())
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
            promised_out: self.least_value(),
            taker_cost: self.taker_cost,
            taker_deposits: self.taker_deposits,
            sponsor_cost: self.sponsor_cost,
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
    use base64::Engine;
    use serde_json::{json, Value};
    use timba_protocol::address::{
        ASSOCIATED_TOKEN_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID,
    };
    use timba_protocol::transaction::Transaction;
    use timba_protocol::Address;
    use timba_runtime::solana::instructions::{set_compute_unit_limit, set_compute_unit_price, transfer_sol};

    use super::*;
    use crate::handlers::swaps::jupiter::JupiterError;
    use crate::handlers::swaps::testing::{account_of, Market, LEAST_WALLET, RENT, WAY_MINT};
    use crate::handlers::wallet::testing::SOL;
    use crate::store::swaps::SwapKind;
    use crate::tokens::registry::{JUPITER_PROGRAM, USDC_MINT};
    use crate::tokens::Token;
    use crate::wallet::testing::{message, status};
    use crate::wallet::PaymentProblem;
    use crate::wallet::SwapRefusal;

    fn sells_usdc(market: &Market) -> Trade {
        Trade { input: USDC_MINT, output: WRAPPED_SOL_MINT, amount: 5_000_000, taker: market.owner() }
    }

    fn sponsored(market: &Market) -> Terms {
        Terms { sponsor: Some(market.operator), all_routers: false }
    }

    const OWN: Terms = Terms { sponsor: None, all_routers: true };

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
        let offer = find(&market, OWN).await.unwrap();
        assert!(!offer.is_sponsored());
        assert_eq!((offer.taker_cost, offer.sponsor_cost, offer.network_fee), (5_100 + 5_000, 0, 5_100));
        assert_eq!((offer.shown_fee_bps, offer.sponsored_cost, offer.price_impact), (100, 0, Some(-0.1)));
        assert_eq!((offer.least_value(), offer.least_gain()), (99_000_000, 99_000_000 - 10_100));
        // Never more than the SOL that the amount leaves for fees.
        market.jupiter().fields = json!({ "rentFeeLamports": 9_990_000 });
        assert_eq!(find(&market, OWN).await.unwrap().taker_cost, 10_000_000);
        let trade = Trade { input: WRAPPED_SOL_MINT, output: USDC_MINT, ..sells_usdc(&market) };
        for (rent, cost) in [(0, 10_100), (9_989_899, 9_999_999), (9_990_000, 10_000_000)] {
            market.jupiter().fields = json!({ "rentFeeLamports": rent });
            let offer = Offer::find(&market.test.app, &trade, Some(&OWN)).await.unwrap();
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
                let offer = Offer::find(app, &trade, Some(&OWN)).await.unwrap();
                assert_eq!(offer.sign(app, &taker, offer.least_out).await.is_ok(), works, "{lamports} {trade:?}");
                assert_eq!(offer.taker_cost, 10_100);
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_newer_offer_may_be_a_little_worse() {
        let market = Market::open();
        let offer = |amount_out: u64, least_out: u64| {
            (market.jupiter().amount_out, market.jupiter().least_out) = (amount_out, least_out);
            find(&market, OWN)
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
        let (trade, terms) = (sells_usdc(&market), OWN);
        let first = Offer::recent(app, &trade, &terms).await.unwrap();
        tokio::time::advance(Duration::from_millis(4_999)).await;
        assert_eq!(Offer::recent(app, &trade, &terms).await.unwrap(), first);
        Offer::recent(app, &Trade { amount: 1, ..trade }, &terms).await.unwrap();
        Offer::recent(app, &trade, &sponsored(&market)).await.unwrap();
        assert_eq!((market.requests("/order?").len(), market.requests("/build?").len()), (2, 1));
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_ne!(Offer::recent(app, &trade, &terms).await.unwrap(), first);
    }

    /// Two signatures, and 210,000 units with a fifth more at 0.001 lamports.
    const LENT_FEE: u64 = 10_252;

    /// User 7 without SOL, and what Jupiter gives for the 5 USDC through another token.
    fn poor_market(amount_out: u64, least_out: u64) -> Market {
        let market = Market::open();
        market.fund(0);
        market.jupiter().has_way = true;
        (market.jupiter().amount_out, market.jupiter().least_out) = (amount_out, least_out);
        market
    }

    /// The lamports of the operator and of user 7 after a signed swap.
    async fn after(market: &Market, signed: &Prepared) -> [u64; 2] {
        let wallets = [market.operator, market.owner()];
        let (simulation, after) = market.test.app.wallet.rpc().simulate_accounts(&signed.wire, &wallets).await.unwrap();
        assert_eq!(simulation.err, None);
        [&after[0], &after[1]].map(|account| account.as_ref().unwrap().lamports)
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_lends_what_a_swap_needs() {
        let market = poor_market(100_000_000, 99_000_000);
        let app = &market.test.app;
        let offer = find(&market, sponsored(&market)).await.unwrap();
        assert!(offer.is_sponsored());
        // The rent of both new accounts comes back.
        assert_eq!((offer.network_fee, offer.sponsored_cost, offer.sponsor_cost), (LENT_FEE, LENT_FEE, LENT_FEE));
        assert_eq!((offer.amount_out, offer.least_out), (100_000_000 - LENT_FEE, 99_000_000 - LENT_FEE));
        assert_eq!((offer.taker_cost, offer.taker_deposits, offer.own_network_fee()), (0, 0, 0));
        assert_eq!((offer.shown_fee_bps, offer.slippage_bps, offer.price_impact), (100, 50, Some(-0.1)));
        assert_eq!((offer.least_value(), offer.least_gain()), (99_000_000, 99_000_000 - LENT_FEE));
        assert_eq!(offer.fee, SwapFee { mint: Some(WRAPPED_SOL_MINT), amount: None, bps: Some(100) });
        assert!(market.requests("/order?").is_empty());
        let url = &market.requests("/build?")[0].url;
        assert!(url.contains("&slippageBps=50&platformFeeBps=100&") && !url.contains("payer="), "{url}");
        assert!(!url.contains("excludeDexes"), "{url}");

        let taker = app.wallet.signer(7).unwrap();
        let signed = offer.sign(app, &taker, offer.least_out).await.unwrap();
        let sent = message(&signed.wire);
        assert_eq!((sent.static_keys[0], sent.header.num_required_signatures), (market.operator, 2));
        let instructions = sent.instructions(&[]).unwrap();
        assert_eq!(instructions[..2], [set_compute_unit_limit(252_000), set_compute_unit_price(1_000)]);
        let has_data = |index: usize, other: &Instruction| instructions[index].data == other.data;
        assert!(has_data(2, &transfer_sol(&market.operator, &market.owner(), 5_000_000)));
        let programs: Vec<Address> = instructions[3..].iter().map(|instruction| instruction.program_id).collect();
        let (open, token) = (ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID);
        assert_eq!(programs, [open, open, JUPITER_PROGRAM, token, token, SYSTEM_PROGRAM_ID, token]);
        let closed = [6, 7].map(|index: usize| instructions[index].accounts[0].address);
        assert_eq!(closed, [WAY_MINT, WRAPPED_SOL_MINT].map(|mint| account_of(&market.owner(), &mint)));
        assert!(has_data(8, &transfer_sol(&market.owner(), &market.operator, 5_000_000 + LENT_FEE)));
        assert_eq!(after(&market, &signed).await, [2 * SOL, offer.amount_out]);

        offer.send(app, &signed).await.unwrap();
        assert_eq!(market.test.chain.sent(), std::slice::from_ref(&signed.wire));
        assert!(market.requests("/execute").is_empty());
        let plan = plan(&offer);
        assert_eq!((plan.amount, plan.amount_out, plan.fee), (5, offer.amount_out, offer.fee));
        assert_eq!(plan.sponsor, Some(SwapSponsor { estimate: LENT_FEE, repayment: LENT_FEE }));
    }

    #[tokio::test(start_paused = true)]
    async fn a_sponsored_swap_gives_at_least_what_the_offer_says() {
        for (gives, works) in [(99_000_000, true), (98_999_999, false)] {
            let market = poor_market(100_000_000, 99_000_000);
            let app = &market.test.app;
            market.jupiter().has_way = false;
            let offer = find(&market, sponsored(&market)).await.unwrap();
            market.jupiter().gives = Some(gives);
            let signed = offer.sign(app, &app.wallet.signer(7).unwrap(), offer.least_out).await;
            assert_eq!(signed.is_ok(), works, "{gives}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_cost_is_what_new_accounts_need() {
        // Only what the exchange opens for itself. An account that the user has already stays open.
        for (opens, has_accounts) in [(0, true), (700_000, true), (0, false), (921_440, false)] {
            let market = poor_market(100_000_000, 99_000_000);
            if has_accounts {
                market.hold(WAY_MINT, 1);
                market.wrap(7);
            }
            market.jupiter().opens = opens;
            let offer = find(&market, sponsored(&market)).await.unwrap();
            let fee = if has_accounts { 10_246 } else { LENT_FEE };
            assert_eq!(offer.sponsored_cost, fee + opens, "{opens} {has_accounts}");
            let app = &market.test.app;
            let signed = offer.sign(app, &app.wallet.signer(7).unwrap(), offer.least_out).await.unwrap();
            // The wrapped SOL that was there becomes SOL too.
            let old = if has_accounts { RENT + 7 } else { 0 };
            assert_eq!(after(&market, &signed).await, [2 * SOL, offer.amount_out + old]);
        }
        // More than the loan.
        let market = poor_market(100_000_000, 99_000_000);
        market.jupiter().opens = 921_441;
        let error = find(&market, sponsored(&market)).await.unwrap_err();
        assert!(matches!(error, SwapError::Wallet(WalletError::SwapRefused(SwapRefusal::Fails(_)))), "{error}");
    }

    #[tokio::test(start_paused = true)]
    async fn the_network_fee_of_a_sponsored_swap_has_a_limit() {
        // For 252,000 units, one of these prices makes the fee 0.01 SOL, and the other one more.
        for (price, works) in [(39_642_857, true), (39_642_858, false)] {
            let market = poor_market(100_000_000, 99_000_000);
            let data = base64::engine::general_purpose::STANDARD.encode(set_compute_unit_price(price).data);
            let price = json!({ "programId": COMPUTE_BUDGET_PROGRAM_ID.to_base58(), "accounts": [], "data": data });
            market.jupiter().fields = json!({ "computeBudgetInstructions": [price] });
            let offer = find(&market, sponsored(&market)).await.unwrap();
            assert_eq!((offer.network_fee > 10_000_000, offer.sponsor_cost), (!works, 10_000_000));
            let app = &market.test.app;
            let signed = offer.sign(app, &app.wallet.signer(7).unwrap(), offer.least_out).await;
            assert_eq!(signed.is_ok(), works);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_pays_for_its_own_swap_when_jupiter_would() {
        let market = Market::open();
        let (operator, lamports) = (market.operator, 9_999_999);
        market.stock_operator(lamports, &[(USDC_MINT, 5_000_000)]);
        let app = &market.test.app;
        let trade = Trade { taker: operator, ..sells_usdc(&market) };
        let offer = Offer::find(app, &trade, None).await.unwrap();
        // One signature.
        assert_eq!((offer.network_fee, offer.taker_cost, offer.taker_deposits), (5_246, 5_246, 10_000_000 - 5_246));
        assert_eq!((offer.sponsored_cost, offer.sponsor_cost), (0, 0));
        assert_eq!((offer.amount_out, offer.least_out), (100_000_000, 99_000_000));
        assert_eq!((offer.is_sponsored(), offer.shown_fee_bps, offer.fee.bps), (false, 0, None));

        let key = app.wallet.operator().unwrap();
        for (gives, works) in [(99_000_000, true), (98_999_999, false)] {
            market.jupiter().gives = Some(gives);
            let signed = offer.sign(app, &key, offer.least_out).await;
            assert_eq!(signed.is_ok(), works, "{gives}");
            let Ok(signed) = signed else { continue };
            assert_eq!(message(&signed.wire).header.num_required_signatures, 1);
        }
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
    async fn a_sponsored_swap_that_gives_too_little_is_too_small() {
        let cost = LENT_FEE;
        for (had, more, works) in [
            // An empty wallet must get what the network asks for.
            (0, LEAST_WALLET, true),
            (0, LEAST_WALLET - 1, false),
            (LEAST_WALLET - 1, 1, true),
            (LEAST_WALLET, 1, true),
            (LEAST_WALLET, 0, false),
        ] {
            let market = poor_market(cost + more + 1, cost + more);
            market.fund(had);
            let result = find(&market, sponsored(&market)).await;
            assert_eq!(result.is_ok(), works, "{had} {more}");
            let error = SwapError::TooCostly { gives: cost + more, costs: cost };
            assert!(result.err().is_none_or(|refused| refused == error));
        }
        let market = poor_market(cost - 1, cost - 1);
        let error = SwapError::TooCostly { gives: cost - 1, costs: cost };
        assert_eq!(find(&market, sponsored(&market)).await.unwrap_err(), error);
        // One that gives less than the quote in the end would fail.
        let market = poor_market(cost + LEAST_WALLET, cost + LEAST_WALLET);
        let offer = find(&market, sponsored(&market)).await.unwrap();
        market.jupiter().gives = Some(cost + LEAST_WALLET - 1);
        let app = &market.test.app;
        let error = offer.sign(app, &app.wallet.signer(7).unwrap(), offer.least_out).await.unwrap_err();
        assert!(matches!(error, WalletError::SwapRefused(SwapRefusal::Fails(_))), "{error}");
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_needs_its_reserve_for_a_sponsored_swap() {
        // The reserve with the loan, the fee for the most units, and the margin.
        let needed = 17_000_000 + 11_400 + 400_000;
        for (lamports, works) in [(needed, true), (needed - 1, false)] {
            let market = poor_market(100_000_000, 99_000_000);
            market.test.chain.fund(&market.operator, lamports);
            let result = find(&market, sponsored(&market)).await;
            assert_eq!(result.is_ok(), works);
            assert!(result.err().is_none_or(|error| problem(error) == PaymentProblem::NotEnoughSolForFees));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_whole_transaction_of_an_offer_fits() {
        let sizes = async |markets: [u8; 2]| {
            let market = poor_market(100_000_000, 99_000_000);
            market.jupiter().markets = markets;
            let app = &market.test.app;
            let size = match find(&market, sponsored(&market)).await {
                Err(error) => Err(error),
                Ok(offer) => {
                    let signed = offer.sign(app, &app.wallet.signer(7).unwrap(), offer.least_out).await.unwrap();
                    Ok(Transaction::from_base64(&signed.wire).unwrap().encode().len())
                }
            };
            (size, market.requests("/build?").into_iter().map(|request| request.url).collect::<Vec<_>>())
        };
        // Each account of an exchange needs its address and one byte.
        let small = sizes([0, 0]).await.0.unwrap();
        let most = u8::try_from((1_232 - small) / 33).unwrap();
        let (largest, questions) = sizes([most, 0]).await;
        assert_eq!((largest, questions.len()), (Ok(small + usize::from(most) * 33), 1));
        let (size, questions) = sizes([most + 1, 1]).await;
        assert_eq!((size, questions.len()), (Ok(small + 33), 2));
        assert_eq!(questions[1], format!("{}&maxAccounts=54&maxBytes=960", questions[0]));
        let (size, questions) = sizes([most + 1, most + 1]).await;
        assert_eq!((size, questions.len()), (Err(JupiterError::NoRoute.into()), 2));
    }

    #[tokio::test(start_paused = true)]
    async fn only_empty_accounts_are_closed() {
        let market = poor_market(100_000_000, 99_000_000);
        market.jupiter().leaves = 1;
        let offer = find(&market, sponsored(&market)).await.unwrap();
        assert_eq!((offer.network_fee, offer.sponsored_cost), (10_246, 10_246 + RENT));
        let app = &market.test.app;
        let taker = app.wallet.signer(7).unwrap();
        let signed = offer.sign(app, &taker, offer.least_out).await.unwrap();
        assert_eq!(after(&market, &signed).await, [2 * SOL, offer.amount_out]);
        // One that is empty for the offer and not for the swap.
        market.jupiter().leaves = 0;
        let offer = find(&market, sponsored(&market)).await.unwrap();
        market.jupiter().leaves = 1;
        let error = offer.sign(app, &taker, offer.least_out).await.unwrap_err();
        assert!(matches!(error, WalletError::SwapRefused(SwapRefusal::Fails(_))), "{error}");
    }

    #[tokio::test(start_paused = true)]
    async fn an_answer_without_a_route_is_an_error() {
        let market = Market::open();
        market.jupiter().refusal = Some((400, json!({ "error": "Failed to get quotes" })));
        for terms in [sponsored(&market), OWN] {
            assert_eq!(find(&market, terms).await, Err(JupiterError::NoRoute.into()));
        }
        let trade = sells_usdc(&market);
        assert_eq!(Offer::find(&market.test.app, &trade, None).await, Err(JupiterError::NoRoute.into()));
        market.jupiter().refusal = Some((503, json!({})));
        assert!(find(&market, sponsored(&market)).await.unwrap_err().is_busy());
        assert_eq!(market.requests("/build?").len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_built_swap_with_a_lost_answer_is_looked_up() {
        let market = Market::open();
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
