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
use crate::wallet::{network_fee, PaymentProblem, Prepared, SwapTerms, WalletError, MAX_SWAP_UNITS};

/// The same question gets the same answer for this time.
const OFFER_LIFE: Duration = Duration::from_secs(5);
/// For a transaction that the bot puts together. Jupiter chooses it for its own.
const OWN_SLIPPAGE_BPS: u64 = 50;
/// Room for one more signature than Jupiter counted.
const COST_MARGIN: u64 = 5_000;
/// The user and the operator.
const SPONSORED_SIGNERS: usize = 2;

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
    /// Lamports that the operator may lose.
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
        match Jupiter::of(app).order(trade, terms).await {
            Ok(order) => Self::from_order(app, order, terms).await,
            Err(error) => match terms.filter(|terms| terms.payer != trade.taker) {
                // Jupiter knows fewer routes when another wallet pays for the network.
                Some(terms) if error == JupiterError::NoRoute => Self::build(app, trade, terms).await,
                _ => Err(error.into()),
            },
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
        let (mut taker_cost, mut sponsor_cost) = (app.config.limits.swap_min_lamports, 0);
        if terms.is_some_and(|terms| terms.payer != trade.taker) {
            if order.fee_mint != Some(WRAPPED_SOL_MINT) || order.cost == 0 {
                let reason = format!("no way to pay the operator back: {:?}, cost {}", order.fee_mint, order.cost);
                return Err(JupiterError::BadAnswer(reason).into());
            }
            let recovered = sponsor::recovered(order.fee_bps.unwrap_or_default(), order.amount_out);
            if order.cost > recovered {
                let reason = format!("the fee returns {recovered} lamports and the swap costs {}", order.cost);
                return Err(SwapError::problem(PaymentProblem::AmountTooSmall, reason));
            }
            sponsor::check_operator(app, order.cost).await?;
            (taker_cost, sponsor_cost) = (0, recovered);
        } else if trade.output == WRAPPED_SOL_MINT {
            // The cost comes out of what the user gets, so it must be the one that Jupiter named.
            taker_cost = taker_cost.min(order.cost.saturating_add(COST_MARGIN));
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
            sponsor_cost,
            body: Body::Order(Box::new(order)),
        })
    }

    /// A swap to SOL whose transaction the bot puts together. The user pays the operator back in
    /// the same transaction, so both happen or none.
    async fn build(app: &App, trade: &Trade, terms: &Terms) -> Result<Self, SwapError> {
        let build = Jupiter::of(app).build(trade, terms, OWN_SLIPPAGE_BPS).await?;
        let assemble = |units: u64, repayment: u64| -> Vec<Instruction> {
            // A limit is at most 1.4 million.
            let limit = set_compute_unit_limit(u32::try_from(units).unwrap_or(u32::MAX));
            let budget = build.budget.iter().filter(|instruction| !sets_compute_unit_limit(instruction)).cloned();
            let repay = transfer_sol(&trade.taker, &terms.payer, repayment);
            let swap = build.swap.iter().cloned().chain([repay]).chain(build.other.iter().cloned());
            std::iter::once(limit).chain(budget).chain(swap).collect()
        };
        let trial = assemble(MAX_SWAP_UNITS, 0);
        let probe = app.wallet.probe_swap(&terms.payer, &trial, &build.tables).await?;
        let units = probe.units.saturating_mul(6).div_ceil(5).min(MAX_SWAP_UNITS);
        let network_fee_now = network_fee(SPONSORED_SIGNERS, &assemble(units, 0));
        // Deposits of accounts that the swap closes go to the user.
        let deposits = probe.payer_loss.saturating_sub(network_fee(SPONSORED_SIGNERS, &trial));
        let repayment = network_fee_now.saturating_add(deposits);
        let rest = |lamports: u64| lamports.checked_sub(repayment).filter(|rest| *rest > 0);
        let (Some(amount_out), Some(least_out)) = (rest(build.amount_out), rest(build.least_out)) else {
            let reason = format!("the swap gives {} lamports and costs {repayment}", build.least_out);
            return Err(SwapError::problem(PaymentProblem::AmountTooSmall, reason));
        };
        sponsor::check_operator(app, repayment).await?;
        Ok(Self {
            trade: *trade,
            terms: Some(*terms),
            amount_out,
            least_out,
            slippage_bps: OWN_SLIPPAGE_BPS,
            price_impact: None,
            shown_fee_bps: terms.fee_bps,
            fee: SwapFee { mint: Some(WRAPPED_SOL_MINT), amount: None, bps: Some(terms.fee_bps) },
            repayment,
            network_fee: network_fee_now,
            taker_cost: 0,
            sponsor_cost: network_fee_now,
            body: Body::Own { instructions: assemble(units, repayment), tables: build.tables },
        })
    }

    /// Whether a newer offer is good enough for a user who confirmed this one. Even its worst
    /// result may be only as far below the confirmed minimum as that is below the confirmed amount.
    pub fn accepts(&self, newer: &Self) -> bool {
        let slippage = self.amount_out.saturating_sub(self.least_out);
        newer.amount_out >= self.least_out && newer.least_out >= self.least_out.saturating_sub(slippage)
    }

    /// Puts what this offer gives into the plan of a swap.
    pub fn update(&self, plan: SwapPlan) -> SwapPlan {
        let sponsor = SwapSponsor { estimate: self.network_fee, repayment: self.repayment };
        let sponsor = self.is_sponsored().then_some(sponsor);
        SwapPlan { amount_out: self.amount_out, fee: self.fee, sponsor, ..plan }
    }

    /// Whether the operator pays for the network.
    pub fn is_sponsored(&self) -> bool {
        self.terms.is_some_and(|terms| terms.payer != self.trade.taker)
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
            taker_cost: self.taker_cost,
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
                Ok(()) => Ok(()),
                Err(error) => {
                    warn!("Jupiter did not confirm the swap {}, asking the chain: {error}", signed.signature);
                    find_result(app, signed).await
                }
            },
        }
    }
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
