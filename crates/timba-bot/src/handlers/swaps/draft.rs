//! The transaction of a swap to SOL that the bot puts together from the instructions of Jupiter.

use timba_protocol::{Address, Instruction};
use timba_runtime::info;
use timba_runtime::solana::instructions::{set_compute_unit_limit, sets_compute_unit_limit, transfer_sol};
use timba_runtime::solana::message::MessageV0;

use super::jupiter::{Build, Jupiter, JupiterError, RouteLimits, Terms, Trade};
use super::problem::SwapError;
use crate::app::App;
use crate::wallet::{closes_on_the_way, WalletError, LOAN, MAX_SWAP_UNITS};

/// Jupiter chooses the slippage of its own transactions.
pub const OWN_SLIPPAGE_BPS: u64 = 50;
/// For a route that leaves room for what the bot adds: a signature, the loan, the closes and the
/// repayment.
const LIMITS: RouteLimits = RouteLimits { accounts: 54, bytes: 960 };

pub struct Draft {
    pub build: Build,
    pub payer: Address,
    pub signers: usize,
    /// Closes the accounts for tokens on the way.
    pub closes: Vec<Instruction>,
    taker: Address,
    sponsor: Option<Address>,
}

impl Draft {
    /// Asks Jupiter for a swap whose whole transaction the network takes.
    pub async fn find(app: &App, trade: &Trade, terms: Option<&Terms>) -> Result<Self, SwapError> {
        let sponsor = terms.and_then(|terms| terms.sponsor);
        for limits in [None, Some(LIMITS)] {
            let build = Jupiter::of(app).build(trade, terms, OWN_SLIPPAGE_BPS, limits).await?;
            let draft = Self {
                payer: sponsor.unwrap_or(trade.taker),
                signers: if sponsor.is_some() { 2 } else { 1 },
                closes: closes_on_the_way(&trade.taker, [trade.input, trade.output], &build.swap),
                build,
                taker: trade.taker,
                sponsor,
            };
            if draft.fits()? {
                return Ok(draft);
            }
            info!("The route for {} of {} is too large with {limits:?}", trade.amount, trade.input);
        }
        Err(JupiterError::NoRoute.into())
    }

    fn fits(&self) -> Result<bool, WalletError> {
        let whole = self.whole(MAX_SWAP_UNITS, 0, &self.closes);
        Ok(MessageV0::compile(&self.payer, &Address([0; 32]), &whole, &self.build.tables)?.fits())
    }

    /// The swap with the loan before it. What it gives stays in the wrapped SOL account.
    pub fn trial(&self, units: u64) -> Vec<Instruction> {
        self.assemble(units, &[])
    }

    /// The transaction that the bot signs. After the swap the taker gets the SOL out of its
    /// accounts, and repays the operator.
    pub fn whole(&self, units: u64, network_fee: u64, closes: &[Instruction]) -> Vec<Instruction> {
        let owed = LOAN.saturating_add(network_fee);
        let repayment = self.sponsor.map(|sponsor| transfer_sol(&self.taker, &sponsor, owed));
        let end = closes.iter().chain(&self.build.unwrap).chain(&repayment);
        self.assemble(units, &Vec::from_iter(end.cloned()))
    }

    fn assemble(&self, units: u64, end: &[Instruction]) -> Vec<Instruction> {
        // A limit is at most 1.4 million.
        let limit = set_compute_unit_limit(u32::try_from(units).unwrap_or(u32::MAX));
        let budget = self.build.budget.iter().filter(|instruction| !sets_compute_unit_limit(instruction)).cloned();
        let loan = self.sponsor.map(|sponsor| transfer_sol(&sponsor, &self.taker, LOAN));
        let swap = self.build.swap.iter().chain(end).chain(&self.build.other).cloned();
        std::iter::once(limit).chain(budget).chain(loan).chain(swap).collect()
    }
}
