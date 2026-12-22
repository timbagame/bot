//! Swaps to SOL for users without SOL. The operator pays the network and lends the SOL for new
//! accounts, and gets both back in the same transaction.

use std::collections::VecDeque;
use std::sync::{Mutex, PoisonError};

use timba_protocol::Address;
use timba_runtime::time;

use super::jupiter::Terms;
use super::problem::SwapError;
use crate::app::App;
use crate::store::swaps::OpenSwap;
use crate::tokens::Token;
use crate::wallet::{PaymentProblem, LOAN};

/// Kept for priority fees that rise between the quote and the swap.
const MIN_PRIORITY_RESERVE: u64 = 200_000;
/// Added to the network fee, or a quarter of the fee when that is more.
const MIN_COST_MARGIN: u64 = 400_000;
/// Nobody pays the operator back for a swap that fails on the chain, so it pays only for so many
/// of one user in [`COUNTED`].
const MAX_FAILURES: usize = 3;
const COUNTED: i64 = 24 * 60 * 60 * 1_000;
/// The most failures to remember. The oldest one makes room.
const KEPT_FAILURES: usize = 10_000;

struct Failure {
    owner: Address,
    signature: String,
    /// In milliseconds, when the user confirmed the swap.
    at: i64,
}

/// The sponsored swaps that failed on the chain, or that may do so now.
#[derive(Default)]
pub struct Failures(Mutex<VecDeque<Failure>>);

impl Failures {
    fn change<T>(&self, change: impl FnOnce(&mut VecDeque<Failure>) -> T) -> T {
        change(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }

    fn check(all: &mut VecDeque<Failure>, owner: &Address, now: i64) -> Result<(), SwapError> {
        all.retain(|failure| now - failure.at < COUNTED);
        if all.iter().filter(|failure| failure.owner == *owner).count() < MAX_FAILURES {
            return Ok(());
        }
        let reason = format!("{MAX_FAILURES} sponsored swaps of {owner} failed within a day");
        Err(SwapError::problem(PaymentProblem::NotEnoughSolForFees, reason))
    }

    /// Counts a swap that is about to be sent, until [`end`](Self::end) knows its result. So a
    /// user cannot start many of them at the same time.
    pub fn begin(&self, swap: &OpenSwap, signature: &str) -> Result<(), SwapError> {
        self.change(|all| {
            Self::check(all, &swap.owner, time::now_ms())?;
            Self::add(all, swap, signature);
            Ok(())
        })
    }

    pub fn end(&self, swap: &OpenSwap, signature: &str, has_failed: bool) {
        self.change(|all| {
            all.retain(|failure| failure.signature != signature);
            if has_failed {
                Self::add(all, swap, signature);
            }
        });
    }

    fn add(all: &mut VecDeque<Failure>, swap: &OpenSwap, signature: &str) {
        if all.len() >= KEPT_FAILURES {
            all.pop_front();
        }
        all.push_back(Failure { owner: swap.owner, signature: signature.into(), at: swap.created_at });
    }
}

/// Who pays the network for a user's swap: the user, or the operator when a user with too little
/// SOL swaps to SOL.
pub(super) async fn terms(app: &App, taker: &Address, to: &Token) -> Result<Terms, SwapError> {
    let limits = &app.config.limits;
    if !to.native || app.wallet.sol_balance(taker).await? >= limits.sol_max_buffer.max(limits.swap_min_lamports) {
        return Ok(Terms { sponsor: None, all_routers: true });
    }
    app.states.swaps.failures.change(|all| Failures::check(all, taker, time::now_ms()))?;
    let operator = app.wallet.operator()?.address();
    check_operator(app, 0).await?;
    // The operator gives its signature only to Jupiter itself.
    Ok(Terms { sponsor: Some(operator), all_routers: false })
}

/// Checks that the operator can lend SOL for a swap, pay its network fee, and keep its reserve.
pub(super) async fn check_operator(app: &App, network_fee: u64) -> Result<(), SwapError> {
    let operator = app.wallet.operator()?.address();
    let balance = app.wallet.fresh_sol_balance(&operator).await?;
    let least = app.config.limits.swap_min_lamports;
    let margin = if network_fee > 0 { (network_fee / 4).max(MIN_COST_MARGIN) } else { 0 };
    let parts = [least, LOAN, (least / 5).max(MIN_PRIORITY_RESERVE), network_fee, margin];
    let needed = parts.into_iter().fold(0, u64::saturating_add);
    if balance < needed {
        let reason = format!("the operator has {balance} lamports and needs {needed} to sponsor a swap");
        return Err(SwapError::problem(PaymentProblem::NotEnoughSolForFees, reason));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::swaps::testing::Market;
    use crate::store::swaps::{SwapFee, SwapKind, SwapPlan};
    use crate::tokens::sol;
    use crate::wallet::WalletError;

    async fn terms_of(market: &Market, to: &str) -> Result<Terms, SwapError> {
        let app = &market.test.app;
        let to = app.tokens.find(to).await.unwrap();
        app.wallet.forget(&market.owner());
        terms(app, &market.owner(), &to).await
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_pays_only_for_swaps_to_sol_without_sol() {
        let market = Market::open();
        let own = Terms { sponsor: None, all_routers: true };
        for lamports in [2_000_000_000, 10_000_000] {
            market.fund(lamports);
            assert_eq!(terms_of(&market, "SOL").await, Ok(own));
        }
        for lamports in [9_999_999, 0] {
            market.fund(lamports);
            let sponsored = Terms { sponsor: Some(market.operator), all_routers: false };
            assert_eq!(terms_of(&market, "SOL").await, Ok(sponsored));
        }
        for output in ["WSOL", "TIMBA"] {
            assert_eq!(terms_of(&market, output).await, Ok(own), "{output}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_larger_limit_counts() {
        let market = Market::open_with(|config| config.limits.sol_max_buffer = 20_000_000);
        for (lamports, sponsor) in [(20_000_000, None), (19_999_999, Some(market.operator))] {
            market.fund(lamports);
            assert_eq!(terms_of(&market, "SOL").await.unwrap().sponsor, sponsor);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_operator_keeps_a_reserve() {
        let market = Market::open();
        let app = &market.test.app;
        // 0.01 SOL, the loan, 0.002 SOL for priority, the network fee and its margin.
        let reserve = 10_000_000 + 5_000_000 + 2_000_000;
        for (network_fee, needed) in [
            (0, reserve),
            (1, reserve + 1 + 400_000),
            (1_600_000, reserve + 1_600_000 + 400_000),
            (4_000_000, reserve + 5_000_000),
        ] {
            market.test.chain.fund(&market.operator, needed);
            assert_eq!(check_operator(app, network_fee).await, Ok(()), "{network_fee}");
            market.test.chain.fund(&market.operator, needed - 1);
            let error = check_operator(app, network_fee).await.unwrap_err();
            let reason = format!("the operator has {} lamports and needs {needed} to sponsor a swap", needed - 1);
            assert_eq!(error, SwapError::problem(PaymentProblem::NotEnoughSolForFees, reason));
        }
        market.fund(0);
        market.test.chain.fund(&market.operator, reserve - 1);
        assert!(terms_of(&market, "SOL").await.is_err());

        let market = Market::open_with(|config| config.limits.swap_min_lamports = 500_000);
        let reserve = 500_000 + 5_000_000 + 200_000;
        for (lamports, works) in [(reserve, true), (reserve - 1, false)] {
            market.test.chain.fund(&market.operator, lamports);
            assert_eq!(check_operator(&market.test.app, 0).await.is_ok(), works);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_missing_operator_is_an_error() {
        let test = crate::testing::test_app();
        let error = check_operator(&test.app, 0).await.unwrap_err();
        assert!(matches!(error, SwapError::Wallet(WalletError::OperatorKey(_))), "{error}");
    }

    const DAY: i64 = 24 * 60 * 60 * 1_000;

    /// A swap of a wallet that the user confirmed so many milliseconds ago.
    fn swap(owner: u8, age: i64) -> OpenSwap {
        let fee = SwapFee::default();
        let plan =
            SwapPlan { kind: SwapKind::Swap, from: sol(), to: sol(), amount: 1, amount_out: 1, fee, sponsor: None };
        let created_at = time::now_ms() - age;
        OpenSwap { id: "id".into(), owner: Address([owner; 32]), at: None, plan, signed: None, told: false, created_at }
    }

    fn is_refused(result: Result<(), SwapError>) -> bool {
        result.is_err_and(|error| {
            assert!(matches!(error, SwapError::Problem { problem: PaymentProblem::NotEnoughSolForFees, .. }));
            assert!(error.to_string().starts_with("3 sponsored swaps of "), "{error}");
            true
        })
    }

    #[test]
    fn after_three_failures_the_operator_pays_no_more() {
        let failures = Failures::default();
        for signature in ["a", "b", "c"] {
            assert_eq!(failures.begin(&swap(1, 0), signature), Ok(()));
            failures.end(&swap(1, 0), signature, true);
        }
        assert!(is_refused(failures.begin(&swap(1, 0), "d")));
        // Each user has a limit of its own.
        assert_eq!(failures.begin(&swap(2, 0), "e"), Ok(()));
    }

    #[test]
    fn a_failure_counts_for_a_day() {
        // A minute is more than this test takes.
        for (age, refused) in [(DAY - 60_000, true), (DAY, false), (DAY + 60_000, false)] {
            let failures = Failures::default();
            failures.end(&swap(1, age), "a", true);
            failures.end(&swap(1, 0), "b", true);
            failures.end(&swap(1, 0), "c", true);
            assert_eq!(is_refused(failures.begin(&swap(1, 0), "d")), refused, "{age}");
        }
    }

    #[test]
    fn a_swap_counts_until_its_result_is_known() {
        let failures = Failures::default();
        for signature in ["a", "b", "c"] {
            assert_eq!(failures.begin(&swap(1, 0), signature), Ok(()));
        }
        assert!(is_refused(failures.begin(&swap(1, 0), "d")));
        // It worked, or nobody knows what happened to it.
        failures.end(&swap(1, 0), "b", false);
        assert_eq!(failures.begin(&swap(1, 0), "d"), Ok(()));
        // Later, the chain says that it failed. The second time says nothing new.
        for signature in ["a", "a", "c", "c"] {
            failures.end(&swap(1, 0), signature, true);
        }
        failures.end(&swap(1, 0), "d", false);
        assert_eq!(failures.begin(&swap(1, 0), "e"), Ok(()));
        assert!(is_refused(failures.begin(&swap(1, 0), "f")));
    }

    #[test]
    fn the_oldest_failure_makes_room() {
        let failures = Failures::default();
        for signature in ["a", "b", "c"] {
            failures.end(&swap(1, 0), signature, true);
        }
        let fill = |count: usize| {
            (0..count).for_each(|_| failures.change(|all| Failures::add(all, &swap(2, 0), "x")));
        };
        fill(KEPT_FAILURES - 3);
        assert!(is_refused(failures.begin(&swap(1, 0), "d")));
        fill(1);
        assert_eq!(failures.change(|all| all.len()), KEPT_FAILURES);
        assert_eq!(failures.begin(&swap(1, 0), "d"), Ok(()));
        assert_eq!(failures.change(|all| all.len()), KEPT_FAILURES);
    }
}
