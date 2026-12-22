//! The swap that gives a wallet the SOL for the fees of a game.

use std::sync::Arc;

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_runtime::solana::Keypair;
use timba_runtime::{error, info, time};

use super::execute::{conclude, finish, is_old, pay, send, Work};
use super::jupiter::{JupiterError, Terms, Trade};
use super::offer::Offer;
use super::problem::SwapError;
use super::rate::Rate;
use super::sponsor;
use crate::app::App;
use crate::handlers::wallet::receipt;
use crate::store::swaps::{OpenSwap, SwapFee, SwapKind, SwapPlan};
use crate::store::StoreError;
use crate::tokens::{sol, Token};
use crate::wallet::{PaymentProblem, Unwrap, WalletError};

/// More SOL than one game needs, so that the next one does not need a swap too.
const CUSHION: u64 = 1_400_000;
/// How often the bot asks for another amount, to swap neither too many tokens nor too few.
const TRIES: usize = 3;
/// A swap for so many times the lamports that it costs is worth its costs.
const WORTH_ITS_COSTS: u64 = 15;

/// Tokens that the bot may swap for SOL, so that a wallet can pay the fees of a game.
pub struct TopUp<'a> {
    pub key: &'a Arc<Keypair>,
    pub token: &'a Token,
    /// The most tokens to swap, in base units. The stake of the game is not in it.
    pub spare: u64,
    /// The SOL that the wallet needs after the swap.
    pub lamports: u64,
}

#[derive(Debug, thiserror::Error)]
enum Problem {
    #[error("another swap for the fees of this wallet is not finished")]
    Busy,
    #[error("the spare tokens give too little SOL")]
    TooFewTokens,
    #[error(transparent)]
    Swap(#[from] SwapError),
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// The SOL that is missing.
struct Gap {
    /// Without it, the game cannot start.
    need: u64,
    /// With some more for the next fees.
    wish: u64,
}

/// Swaps as few tokens as possible for the missing SOL, and waits for the confirmation. The
/// caller reads the balances again. An error is a text for the user in HTML.
pub async fn top_up(app: &App, order: TopUp<'_>) -> Result<(), String> {
    fund(app, &order).await.map_err(|problem| {
        error!("❌ No SOL for the fees of {}: {problem}", order.key.address());
        text(app, &problem, order.token)
    })
}

fn text(app: &App, problem: &Problem, token: &Token) -> String {
    let text = match problem {
        Problem::Busy => "⏳ The bot already gets SOL for your fees. Try again in a moment.",
        Problem::Swap(SwapError::Wallet(WalletError::OutcomeUnknown { signature, .. })) => {
            let link = receipt::transaction_link(app, signature);
            return format!(
                "⏳ The bot does not know yet whether it got the SOL for your fees. Try again when this transaction has a result.\n\n{link}"
            );
        }
        Problem::TooFewTokens
        | Problem::Swap(
            SwapError::Jupiter(JupiterError::TooSmall) | SwapError::TooCostly { .. },
        ) => "The available tokens cannot provide enough SOL for fees. Add a small amount of SOL manually and try again.",
        Problem::Swap(SwapError::Problem { problem: PaymentProblem::NoPrice, .. }) => {
            "The bot does not know what this token is worth right now, so it did not swap any for your fees. Add a small amount of SOL manually or try again later."
        }
        Problem::Swap(SwapError::Problem { problem: PaymentProblem::PriceImpact, .. }) => {
            "Jupiter gives much less SOL than your tokens are worth, so the bot did not swap any for your fees. Add a small amount of SOL manually or try again later."
        }
        _ if token.mint == WRAPPED_SOL_MINT => {
            "Unable to unwrap WSOL for fees. Add a small amount of SOL manually and try again."
        }
        Problem::Swap(SwapError::Jupiter(JupiterError::NoRoute | JupiterError::NotTradable)) => {
            "Jupiter could not find a route for the automatic SOL fee top-up. Add a small amount of SOL manually or try again later."
        }
        _ => {
            "Jupiter could not prepare the automatic SOL fee top-up. Try again shortly or add a small amount of SOL manually."
        }
    };
    text.into()
}

async fn fund(app: &App, order: &TopUp<'_>) -> Result<(), Problem> {
    let owner = order.key.address();
    // A wallet has at most one such swap at a time, also after a restart.
    let id = owner.to_base58();
    let _work = Work::begin(app, &id).ok_or(Problem::Busy)?;
    match earlier(app, &id).await? {
        None => {}
        Some(Err(error)) if !error.is_unknown() => info!("The earlier swap for the fees of {id} is over: {error}"),
        Some(result) => return Ok(result?),
    }
    let balance = app.wallet.fresh_sol_balance(&owner).await.map_err(SwapError::from)?;
    let Some(need) = order.lamports.checked_sub(balance).filter(|need| *need > 0) else { return Ok(()) };
    let fees = app.wallet.fee_budget().await;
    let usual = [fees.game, fees.swap, CUSHION].into_iter().fold(0, u64::saturating_add);
    let wish = order.lamports.max(usual).saturating_sub(balance).saturating_add(fees.swap);
    if order.token.mint == WRAPPED_SOL_MINT {
        unwrap(app, order, Gap { need, wish }, id).await
    } else {
        swap(app, order, Gap { need, wish }, id).await
    }
}

/// The result of the swap for the fees of a wallet that is still open, if there is one.
async fn earlier(app: &App, id: &str) -> Result<Option<Result<(), SwapError>>, StoreError> {
    let swaps = &app.stores.swaps;
    let problem = match swaps.get(id) {
        Ok(None) => return Ok(None),
        Ok(Some(swap)) => return Ok(Some(finish(app, swap).await)),
        Err(problem) => problem,
    };
    error!("Cannot read the open swap for the fees of {id}: {problem}");
    // Its signature still tells what happened, and its age whether it can still arrive.
    let trace = swaps.trace(id)?.ok_or(problem)?;
    let result = match trace.signature {
        None => Err(SwapError::NotSent),
        Some(signature) => {
            let outcome = app.wallet.outcome(&signature).await;
            let expired = is_old(trace.created_at, time::now_ms());
            outcome
                .map(|outcome| outcome.settled(&signature))
                .unwrap_or_default()
                .unwrap_or_else(|| {
                    let detail = "no node has it".into();
                    Err(if expired {
                        WalletError::Expired { signature }
                    } else {
                        WalletError::OutcomeUnknown { signature, detail }
                    })
                })
                .map_err(SwapError::from)
        }
    };
    if !result.as_ref().is_err_and(SwapError::is_unknown) {
        swaps.finish(id)?;
    }
    Ok(Some(result))
}

fn open_swap(id: String, order: &TopUp<'_>, kind: SwapKind, amount: u64) -> OpenSwap {
    let (from, to) = (order.token.clone(), sol());
    let plan = SwapPlan { kind, from, to, amount, amount_out: amount, fee: SwapFee::default(), sponsor: None };
    let owner = order.key.address();
    OpenSwap { id, owner, at: None, plan, signed: None, told: false, created_at: time::now_ms() }
}

async fn unwrap(app: &App, order: &TopUp<'_>, gap: Gap, id: String) -> Result<(), Problem> {
    let amount = gap.wish.min(order.spare);
    if amount < gap.need {
        return Err(Problem::TooFewTokens);
    }
    let unwrap = Unwrap { amount: Some(amount), expected_balance: None };
    let planned = app.wallet.user_unwrap_payment(order.key, unwrap).await.map_err(SwapError::from)?;
    let mut swap = open_swap(id, order, SwapKind::Unwrap, amount);
    let result = pay(app, &planned.payment, &mut swap).await;
    conclude(app, swap, &result, true).await;
    Ok(result?)
}

async fn swap(app: &App, order: &TopUp<'_>, gap: Gap, id: String) -> Result<(), Problem> {
    let offer = fitting_offer(app, order, &gap).await?;
    let signed = offer.sign(app, order.key, offer.least_out).await.map_err(SwapError::from)?;
    let mut swap = open_swap(id, order, SwapKind::Swap, offer.trade.amount);
    info!("Swapping {} of {} for the fees of {}", offer.trade.amount, order.token.mint, swap.id);
    let result = send(app, &offer, signed, &mut swap).await;
    conclude(app, swap, &result, true).await;
    Ok(result?)
}

/// Finds a swap that gives the missing SOL and not much more. Nobody confirms it, so each offer
/// must be close to the known price. This also limits how much a better amount can grow.
async fn fitting_offer(app: &App, order: &TopUp<'_>, gap: &Gap) -> Result<Offer, Problem> {
    let rate = Rate::find(app, &order.token.mint, order.token.decimals).await?;
    let mut amount = scaled(rate.units(gap.wish), 1, 1).clamp(1, order.spare);
    let mut least = 1;
    let mut problem = Problem::TooFewTokens;
    for tries_left in (0..TRIES).rev() {
        // The costs are the same for every amount.
        let (value, costs, result) = match offer(app, order, amount).await {
            Ok(offer) => {
                let value = offer.least_value();
                (value, value - offer.least_gain(), rate.check(offer))
            }
            Err(SwapError::TooCostly { gives, costs }) => (gives, costs, Err(SwapError::TooCostly { gives, costs })),
            Err(error) => return Err(error.into()),
        };
        let offer = match result {
            Ok(offer) => offer,
            Err(error) => {
                // A larger swap has the same costs, so they can be a small enough part of it.
                least = scaled(amount, costs.saturating_mul(WORTH_ITS_COSTS), value).min(order.spare);
                if !rate.is_good(amount, value) || least <= amount {
                    return Err(error.into());
                }
                (amount, problem) = (least, error.into());
                continue;
            }
        };
        let better = scaled(amount, gap.wish.saturating_add(costs), value).clamp(least, order.spare);
        let is_enough = offer.least_gain() >= gap.need;
        let is_too_much = amount / 2 > better && tries_left > 0;
        if is_enough && !is_too_much {
            // Whatever the swap opens for others, the wallet can pay for the game after it.
            let spare = offer.least_out - gap.need;
            return Ok(offer.limit_costs(spare));
        }
        if !is_enough && amount == order.spare {
            return Err(Problem::TooFewTokens);
        }
        amount = better;
    }
    Err(problem)
}

async fn offer(app: &App, order: &TopUp<'_>, amount: u64) -> Result<Offer, SwapError> {
    let trade = Trade { input: order.token.mint, output: WRAPPED_SOL_MINT, amount, taker: order.key.address() };
    let terms = sponsor::terms(app, &trade.taker, &sol()).await?;
    // Nobody confirms this swap, so it uses only the program whose limits the bot can read in full.
    Offer::find(app, &trade, Some(&Terms { all_routers: false, ..terms })).await
}

/// The tokens for `lamports`, when `amount` of them give `value`, with 5% more for a worse price.
fn scaled(amount: u64, lamports: u64, value: u64) -> u64 {
    let tokens = (u128::from(amount) * u128::from(lamports)).div_ceil(value.max(1).into());
    u64::try_from(tokens.saturating_mul(21).div_ceil(20)).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::{json, Value};
    use timba_protocol::Address;
    use tokio::time::advance;

    use super::*;
    use crate::handlers::swaps::execute::recover;
    use crate::handlers::swaps::testing::Market;
    use crate::handlers::wallet::testing::{SOL, TIMBA};
    use crate::tokens::registry::USDC_MINT;
    use crate::wallet::testing::{message, status};

    const TOO_FEW: &str =
        "The available tokens cannot provide enough SOL for fees. Add a small amount of SOL manually and try again.";
    const NOT_PREPARED: &str = "Jupiter could not prepare the automatic SOL fee top-up. Try again shortly or add a small amount of SOL manually.";
    const NO_PRICE: &str = "The bot does not know what this token is worth right now, so it did not swap any for your fees. Add a small amount of SOL manually or try again later.";
    const BAD_PRICE: &str = "Jupiter gives much less SOL than your tokens are worth, so the bot did not swap any for your fees. Add a small amount of SOL manually or try again later.";
    const NOT_UNWRAPPED: &str = "Unable to unwrap WSOL for fees. Add a small amount of SOL manually and try again.";

    /// User 7 has 0.001 SOL and 5 USDC, and one USDC gives 1/150 SOL.
    fn market() -> Market {
        let market = Market::open();
        market.fund(1_000_000);
        market.jupiter().rate = Some((20, 3));
        market
    }

    /// What the network takes for a swap that the operator pays for.
    const NETWORK: u64 = 10_246;

    /// The same with 0.012 SOL. This wallet pays for its own swap, so Jupiter sends it.
    fn wealthier_market() -> Market {
        let market = market();
        market.fund(12_000_000);
        market
    }

    fn token(mint: Address) -> Token {
        Token { mint, ticker: "ANY".into(), decimals: 6, native: false }
    }

    async fn ask(market: &Market, mint: Address, spare: u64, lamports: u64) -> Result<(), String> {
        let app = &market.test.app;
        let key = &app.wallet.signer(7).unwrap();
        top_up(app, TopUp { key, token: &token(mint), spare, lamports }).await
    }

    /// The amounts of all questions to Jupiter.
    fn amounts(market: &Market) -> Vec<u64> {
        let amount = |url: &str| url.split_once("&amount=").unwrap().1.split('&').next().unwrap().parse().unwrap();
        market.requests("&amount=").iter().map(|question| amount(&question.url)).collect()
    }

    /// The tokens for the missing SOL at 150 dollars, with 5% more.
    async fn usdc_for(market: &Market, lamports: u64) -> u64 {
        let fees = market.test.app.wallet.fee_budget().await;
        let wish = lamports.max(fees.game + fees.swap + 1_400_000) - 1_000_000 + fees.swap;
        (wish * 3 / 20 * 21).div_ceil(20)
    }

    #[tokio::test(start_paused = true)]
    async fn swaps_only_what_the_fees_need() {
        for lamports in [1_000_001, 9_000_000] {
            let market = market();
            assert_eq!(ask(&market, USDC_MINT, 5_000_000, lamports).await, Ok(()));
            let [amount] = amounts(&market)[..] else { panic!("one order") };
            assert!(amount.abs_diff(usdc_for(&market, lamports).await) <= 2, "{amount} for {lamports}");
            assert_eq!((market.executions(), market.open_swaps().len()), (1, 0));
            assert_eq!(message(&market.swaps()[0]).static_keys[0], market.operator, "it pays the network");
            let [swap] = &market.history()[..] else { panic!("one swap") };
            assert_eq!((&swap.signature, swap.amount_in), (&market.signature(), amount));
            assert_eq!((swap.input_ticker.as_str(), swap.output_ticker.as_str()), ("ANY", "SOL"));
            assert!(market.test.tg.methods().is_empty(), "the menu of the game talks to the user");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_on_the_way_does_not_change_the_amount() {
        let market = market();
        market.jupiter().has_way = true;
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 1_000_001).await, Ok(()));
        let [amount] = amounts(&market)[..] else { panic!("one order") };
        assert!(amount.abs_diff(usdc_for(&market, 1_000_001).await) <= 2, "{amount}");
        assert_eq!(market.executions(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_larger_swap_is_worth_an_account_of_the_exchange() {
        let costs = 682_375 + NETWORK;
        // The value of 15 times the costs with 5% more, at 99% of the price.
        let worth_it = (costs * 15 * 3 / 20 * 21 / 20 * 100).div_ceil(99);
        // Of 1,155,000 units, nine tenths of the value are left.
        for (spare, larger, result) in [
            (5_000_000, worth_it, Ok(())),
            (1_160_000, 1_160_000, Ok(())),
            (1_150_000, 1_150_000, Err(BAD_PRICE.to_string())),
        ] {
            let market = market();
            market.jupiter().opens = 682_375;
            assert_eq!(ask(&market, USDC_MINT, spare, 1_000_001).await, result, "{spare}");
            let first = usdc_for(&market, 1_000_001).await;
            let asked = amounts(&market);
            assert!(asked[0].abs_diff(first) <= 2 && asked.len() == 2, "{asked:?}");
            assert!(asked[1].abs_diff(larger) <= 2, "{asked:?} {larger}");
            assert_eq!(market.executions(), usize::from(result.is_ok()));
        }
        // All tokens are already in the first question, or the price itself is bad.
        for (spare, rate, opens) in [(130_000, (20, 3), 682_375), (5_000_000, (59, 10), 0)] {
            let market = market();
            (market.jupiter().rate, market.jupiter().opens) = (Some(rate), opens);
            assert_eq!(ask(&market, USDC_MINT, spare, 1_000_001).await, Err(BAD_PRICE.into()), "{rate:?}");
            assert_eq!((amounts(&market).len(), market.executions()), (1, 0));
        }
        // The price leaves too little room for the costs, also in a larger swap.
        let market = market();
        (market.jupiter().rate, market.jupiter().opens) = (Some((62, 10)), 682_375);
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 1_000_001).await, Err(BAD_PRICE.into()));
        assert!(amounts(&market).iter().all(|amount| *amount < 1_800_000), "{:?}", amounts(&market));
    }

    #[tokio::test(start_paused = true)]
    async fn a_first_amount_below_its_costs_becomes_larger() {
        // The wallet lacks little SOL, or the exchange opens more than that is worth.
        for (had, need, opens) in [(4_900_000, 5_000_000, 682_375), (1_000_000, 1_000_001, 1_364_750)] {
            let market = market();
            market.fund(had);
            market.jupiter().opens = opens;
            assert_eq!(ask(&market, USDC_MINT, 5_000_000, need).await, Ok(()), "{had}");
            let [first, second] = amounts(&market)[..] else { panic!("two orders") };
            let costs = opens + NETWORK;
            assert!(first * 20 / 3 * 99 / 100 < costs, "{first}");
            let larger = (costs * 15 * 3 / 20 * 21 / 20 * 100).div_ceil(99);
            assert!(second.abs_diff(larger) <= 20, "{second} {larger}");
            assert_eq!(market.executions(), 1);
        }
        // All tokens are already in the first question, or the price itself is bad.
        for (spare, rate) in [(180_000, (20, 3)), (5_000_000, (59, 10))] {
            let market = market();
            (market.jupiter().rate, market.jupiter().opens) = (Some(rate), 1_364_750);
            assert_eq!(ask(&market, USDC_MINT, spare, 1_000_001).await, Err(TOO_FEW.into()), "{rate:?}");
            assert_eq!((amounts(&market).len(), market.executions()), (1, 0));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn costs_that_grow_with_each_answer_stop_the_swap() {
        let market = Arc::new(market());
        let jupiter = market.clone();
        market.test.http.on(move |request| {
            if request.url.contains("/build?") {
                jupiter.jupiter().opens += 700_000;
            }
            None
        });
        assert_eq!(ask(&market, USDC_MINT, u64::MAX, 1_000_001).await, Err(BAD_PRICE.into()));
        let [first, second, third] = amounts(&market)[..] else { panic!("three orders") };
        assert!(first < second && second < third, "{first} {second} {third}");
        assert_eq!(market.executions(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_cheap_token_needs_more_units() {
        let market = market();
        // $0.002 for one TIMBA.
        market.jupiter().rate = Some((1, 75));
        assert_eq!(ask(&market, TIMBA, 10_000_000_000, 9_000_000).await, Ok(()));
        let [amount] = amounts(&market)[..] else { panic!("one order") };
        assert!(amount.abs_diff(500 * usdc_for(&market, 9_000_000).await) <= 500, "{amount}");
    }

    #[tokio::test(start_paused = true)]
    async fn twice_the_tokens_that_it_needs_are_not_too_much() {
        // This Jupiter gives the same for every amount, so a second order changes nothing.
        for (more, orders) in [(0, 1), (1_000, 3)] {
            let market = wealthier_market();
            let wish = 9_000_000 + market.test.app.wallet.fee_budget().await.swap;
            assert_eq!(wish % 10, 0);
            // The bot plans with 5% more than the last offer asks for, and the network costs 10,100.
            let gives = (wish + 10_100) / 10 * 21 + more;
            market.jupiter().rate = None;
            (market.jupiter().amount_out, market.jupiter().least_out) = (gives, gives);
            // Fewer tokens than the prices ask for, so all of them are the first question.
            assert_eq!(ask(&market, USDC_MINT, 1_260_000, 21_000_000).await, Ok(()));
            assert_eq!((amounts(&market)[0], amounts(&market).len()), (1_260_000, orders), "{more}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_wallet_with_enough_sol_swaps_nothing() {
        let market = market();
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 1_000_000).await, Ok(()));
        assert!(amounts(&market).is_empty() && market.test.chain.payments().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn swaps_never_more_than_the_spare_tokens() {
        let market = market();
        // One more lamport than 99% of what 600,000 units give, without the cost of the network.
        assert_eq!(ask(&market, USDC_MINT, 600_000, 1_000_000 + 3_960_001 - NETWORK).await, Err(TOO_FEW.into()));
        assert_eq!((amounts(&market), market.executions()), (vec![600_000], 0));
        assert_eq!(ask(&market, USDC_MINT, 600_000, 1_000_000 + 3_960_000 - NETWORK).await, Ok(()));
        assert_eq!((amounts(&market), market.executions()), (vec![600_000, 600_000], 1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_better_amount_follows_from_the_last_offer() {
        // Jupiter gives 93% of what the prices promise, and at least 99% of that.
        let market = wealthier_market();
        market.jupiter().rate = Some((62, 10));
        assert_eq!(ask(&market, USDC_MINT, 50_000_000, 212_000_000).await, Ok(()));
        let [first, second] = amounts(&market)[..] else { panic!("two orders") };
        let wish = 200_000_000 + market.test.app.wallet.fee_budget().await.swap;
        let expected = |lamports: u64, rate: f64| (lamports as f64 / rate * 1.05) as u64;
        assert!(first.abs_diff(expected(wish, 1_000.0 / 150.0)) <= 2, "{first}");
        assert!(second.abs_diff(expected(wish + 10_100, 6.2 * 0.99)) <= 2, "{second}");

        // Three times more than the prices promise.
        let market = self::market();
        market.jupiter().rate = Some((20, 1));
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 5_000_000).await, Ok(()));
        let [first, second] = amounts(&market)[..] else { panic!("two orders") };
        let network = NETWORK * 21 / 20 * 100 / 1_980;
        assert!(second.abs_diff(first * 100 / 297 + network) <= 2, "{first} {second}");

        // An amount that is less than twice too large is good enough.
        let market = self::market();
        market.jupiter().rate = Some((12, 1));
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 5_000_000).await, Ok(()));
        assert_eq!(amounts(&market).len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_price_that_never_fits_stops_after_three_orders() {
        let market = wealthier_market();
        market.jupiter().rate = None;
        (market.jupiter().amount_out, market.jupiter().least_out) = (900_000_000, 900_000_000);
        assert_eq!(ask(&market, USDC_MINT, u64::MAX, 21_000_000).await, Ok(()));
        assert_eq!((amounts(&market).len(), market.executions()), (3, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn swaps_only_close_to_the_known_price() {
        // One unit of USDC is worth 6.67 lamports.
        let least = 3_000_000 + NETWORK;
        let refused = || Err(BAD_PRICE.to_string());
        for (opens, gives, result, executions) in [
            (0, least, Ok(()), 1),
            (0, least - 1, refused(), 0),
            // A new account of the pool costs the user as much as the network does.
            (700_000, least + 700_000, Ok(()), 1),
            (700_000, least + 699_999, refused(), 0),
        ] {
            let market = market();
            (market.jupiter().rate, market.jupiter().opens) = (None, opens);
            (market.jupiter().amount_out, market.jupiter().least_out) = (gives, gives);
            assert_eq!(ask(&market, USDC_MINT, 500_000, 1_000_000 + 3_000_000).await, result, "{gives}");
            assert_eq!((amounts(&market), market.executions()), (vec![500_000], executions));
        }
        // An offer that gives next to nothing never leads to all the spare tokens.
        let market = wealthier_market();
        market.jupiter().rate = Some((1, 1_000));
        assert_eq!(ask(&market, USDC_MINT, u64::MAX, 21_000_000).await, Err(BAD_PRICE.into()));
        assert_eq!((amounts(&market).len(), market.executions()), (1, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn rent_that_comes_back_does_not_need_more_tokens() {
        // Jupiter names the rent of an account that the swap closes again. Only the simulation knows
        // what the wallet really loses, so the first amount stays.
        for (loses, result, executions) in [(0, Ok(()), 1), (890_880, Err(NOT_PREPARED.to_string()), 0)] {
            let market = wealthier_market();
            market.jupiter().fields = json!({ "rentFeeLamports": 2_039_280 });
            market.jupiter().opens = loses;
            assert_eq!(ask(&market, USDC_MINT, 5_000_000, 12_000_000 + 328_312).await, result, "{loses}");
            assert_eq!((amounts(&market).len(), market.executions()), (1, executions), "{loses}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn accounts_of_others_leave_the_sol_for_the_game() {
        // A wallet with 0.012 SOL pays for its own swap. It gets 99% of what the price promises for
        // 5% more than it wants, so that is 99% of 105%, and the network costs 5,100.
        let swap = async |need: u64, least_out: u64, opens: u64| {
            let market = wealthier_market();
            (market.jupiter().gives, market.jupiter().opens) = (Some(least_out), opens);
            let result = ask(&market, USDC_MINT, 5_000_000, 12_000_000 + need).await;
            let order = market.requests("/order?").pop().unwrap().url;
            assert!(order.ends_with("&excludeRouters=jupiterz,dflow,okx"), "{order}");
            (result, market.executions())
        };
        let refused = (Err(NOT_PREPARED.to_string()), 0);
        // All of the lamports above the need.
        let least_out = (9_000_000 + 200_000) * 21 / 20 * 99 / 100;
        let spare = least_out - 9_000_000 - 5_100;
        assert_eq!(swap(9_000_000, least_out, spare - 50).await, (Ok(()), 1));
        assert_eq!(swap(9_000_000, least_out, spare + 50).await, refused);
        // Never more than a tenth of the value.
        let worth = (1_000_000 + 200_000) * 21 / 20;
        let least_out = worth * 99 / 100;
        let spare = least_out - worth * 9 / 10 - 5_100;
        assert_eq!(swap(1_000_000, least_out, spare - 50).await, (Ok(()), 1));
        assert_eq!(swap(1_000_000, least_out, spare + 50).await, refused);
    }

    #[tokio::test(start_paused = true)]
    async fn without_a_price_nothing_is_swapped() {
        let market = market();
        let unknown = Address([5; 32]);
        market.hold(unknown, 5_000_000);
        assert_eq!(ask(&market, unknown, 5_000_000, 9_000_000).await, Err(NO_PRICE.into()));
        assert!(amounts(&market).is_empty() && market.open_swaps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn an_unknown_result_never_becomes_a_second_swap() {
        let market = market();
        market.hide_results();
        let error = ask(&market, USDC_MINT, 5_000_000, 9_000_000).await.unwrap_err();
        let signature = market.signature();
        let unknown = format!("⏳ The bot does not know yet whether it got the SOL for your fees. Try again when this transaction has a result.\n\n<a href=\"https://solscan.io/tx/{signature}\">🔗 View transaction</a>");
        assert_eq!(error, unknown);
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Err(unknown));
        assert_eq!((amounts(&market).len(), market.executions(), market.open_swaps().len()), (1, 1, 1));

        market.find_results();
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Ok(()));
        assert_eq!((amounts(&market).len(), market.executions(), market.open_swaps().len()), (1, 1, 0));
        assert_eq!(market.history()[0].signature, signature);
    }

    #[tokio::test(start_paused = true)]
    async fn the_word_of_jupiter_is_not_enough_for_a_game() {
        let market = wealthier_market();
        market.jupiter().execution = (200, None);
        market.jupiter().claim = Some("Success");
        market.test.chain.lose();
        let error = ask(&market, USDC_MINT, 5_000_000, 20_000_000).await.unwrap_err();
        assert!(error.starts_with("⏳ The bot does not know yet"), "{error}");
        assert_eq!((market.executions(), market.open_swaps().len(), market.history().len()), (1, 1, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn the_recovery_finds_the_result_without_a_message() {
        let market = market();
        market.hide_results();
        ask(&market, USDC_MINT, 5_000_000, 9_000_000).await.unwrap_err();
        market.find_results();
        recover(market.test.app.clone()).await.unwrap();
        assert_eq!((market.history().len(), market.open_swaps().len()), (1, 0));
        assert!(market.test.tg.methods().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_changed_nothing_can_be_repeated() {
        let market = wealthier_market();
        market.jupiter().execution = (503, None);
        market.test.chain.lose();
        let error = ask(&market, USDC_MINT, 5_000_000, 20_000_000).await.unwrap_err();
        assert!(error.starts_with("⏳"), "{error}");
        // Now its blockhash is too old, so it can never arrive.
        advance(Duration::from_secs(60)).await;
        market.jupiter().execution = (200, Some(status("confirmed", json!({ "InstructionError": [0, "Custom"] }))));
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 20_000_000).await, Err(NOT_PREPARED.into()));
        assert_eq!((market.executions(), market.open_swaps().len(), market.history().len()), (2, 0, 0));
        market.jupiter().execution = (200, Some(status("confirmed", Value::Null)));
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 20_000_000).await, Ok(()));
        assert_eq!((market.executions(), market.history().len()), (3, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_without_a_result_blocks_the_wallet_for_a_day() {
        let market = wealthier_market();
        market.jupiter().execution = (503, None);
        market.test.chain.lose();
        ask(&market, USDC_MINT, 5_000_000, 20_000_000).await.unwrap_err();
        market.jupiter().execution = (200, Some(status("confirmed", Value::Null)));
        let mut swap = market.open_swaps().remove(0);
        swap.created_at -= 24 * 60 * 60 * 1_000;
        market.test.app.stores.swaps.save(&swap).unwrap();
        // Its blockhash is too old, and still a missing transaction proves nothing.
        advance(Duration::from_secs(60)).await;
        let error = ask(&market, USDC_MINT, 5_000_000, 20_000_000).await.unwrap_err();
        assert!(error.starts_with("⏳ The bot does not know yet"), "{error}");
        assert_eq!((market.executions(), market.open_swaps().len()), (1, 0));
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 20_000_000).await, Ok(()));
        assert_eq!(market.executions(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_swap_that_the_operator_pays_for_can_be_repeated() {
        let market = market();
        // The bot sends it alone, so it knows when it can no longer arrive.
        market.test.chain.lose();
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Err(NOT_PREPARED.into()));
        assert_eq!((market.executions(), market.open_swaps().len(), market.history().len()), (1, 0, 0));
        market.test.chain.land(Duration::ZERO, status("confirmed", Value::Null));
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Ok(()));
        assert_eq!((market.executions(), market.history().len()), (2, 1));
    }

    /// A swap for fees whose result nobody knows, in a row whose plan nobody can read.
    async fn unreadable(market: &Market) -> rusqlite::Connection {
        market.hide_results();
        ask(market, USDC_MINT, 5_000_000, 9_000_000).await.unwrap_err();
        let file = rusqlite::Connection::open(market.test.dir.path().join("swaps.sqlite")).unwrap();
        file.execute("UPDATE open_swaps SET plan = '{}'", []).unwrap();
        file
    }

    fn rows(file: &rusqlite::Connection) -> i64 {
        file.query_row("SELECT COUNT(*) FROM open_swaps", [], |row| row.get(0)).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn an_unreadable_swap_is_found_by_its_signature() {
        let market = market();
        let file = unreadable(&market).await;
        for (mint, spare) in [(USDC_MINT, 5_000_000), (WRAPPED_SOL_MINT, SOL)] {
            market.wrap(SOL);
            let error = ask(&market, mint, spare, 9_000_000).await.unwrap_err();
            assert!(error.contains(&format!("https://solscan.io/tx/{}", market.signature())), "{error}");
        }
        assert_eq!((market.executions(), market.test.chain.payments().len(), rows(&file)), (1, 1, 1));
        // It worked, so the game reads the balance again.
        market.find_results();
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Ok(()));
        assert_eq!((market.executions(), rows(&file)), (1, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn an_unreadable_swap_that_failed_can_be_repeated() {
        let market = market();
        let file = unreadable(&market).await;
        let failed = json!({ "context": { "slot": 9 }, "value": [status("finalized", json!("AccountInUse"))] });
        let first = market.signature();
        market.find_results();
        market.test.chain.rpc.on(move |_, method, parameters| {
            (method == "getSignatureStatuses" && parameters[0][0] == json!(first)).then(|| Ok(failed.clone()))
        });
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Ok(()));
        assert_eq!((market.executions(), rows(&file)), (2, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn an_unreadable_swap_blocks_the_wallet_for_a_day() {
        let market = market();
        let file = unreadable(&market).await;
        let day = 24 * 60 * 60 * 1_000;
        // No node knows the transaction.
        let nothing = json!({ "context": { "slot": 9 }, "value": [null] });
        let first = market.signature();
        market.find_results();
        market.test.chain.rpc.on(move |_, method, parameters| {
            (method == "getSignatureStatuses" && parameters[0][0] == json!(first)).then(|| Ok(nothing.clone()))
        });
        let set_age = |age: i64| {
            file.execute("UPDATE open_swaps SET created_at = ?", [time::now_ms() - age]).unwrap();
        };
        set_age(day - 60_000);
        assert!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await.unwrap_err().starts_with("⏳"));
        assert_eq!((market.executions(), rows(&file)), (1, 1));
        set_age(day + 1);
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Ok(()));
        assert_eq!((market.executions(), rows(&file)), (2, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn an_unreadable_swap_that_was_never_signed_does_not_block() {
        let market = market();
        let file = unreadable(&market).await;
        file.execute("UPDATE open_swaps SET signature = NULL", []).unwrap();
        market.find_results();
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Ok(()));
        assert_eq!((market.executions(), rows(&file)), (2, 0));
        // Without its age, nobody knows whether the transaction can still arrive.
        let file = unreadable(&market).await;
        file.execute("UPDATE open_swaps SET created_at = 'soon'", []).unwrap();
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Err(NOT_PREPARED.into()));
        assert_eq!((market.executions(), rows(&file)), (3, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn two_games_at_once_need_one_swap() {
        let market = market();
        let both = || ask(&market, USDC_MINT, 5_000_000, 9_000_000);
        let busy = "⏳ The bot already gets SOL for your fees. Try again in a moment.";
        assert_eq!(tokio::join!(both(), both()), (Ok(()), Err(busy.into())));
        assert_eq!(market.executions(), 1);
        assert_eq!(both().await, Ok(()), "the wallet is free again");
    }

    #[tokio::test(start_paused = true)]
    async fn wrapped_sol_is_unwrapped() {
        let market = market();
        market.wrap(SOL);
        let fees = market.test.app.wallet.fee_budget().await;
        assert_eq!(ask(&market, WRAPPED_SOL_MINT, SOL, 9_000_000).await, Ok(()));
        assert_eq!((market.test.chain.payments().len(), market.requests("/swap/").len()), (1, 0));
        let instructions = message(&market.test.chain.payments()[0]).instructions(&[]).unwrap();
        let rest = (SOL - 8_000_000 - fees.swap).to_le_bytes();
        assert!(instructions.iter().any(|instruction| instruction.data.ends_with(&rest)), "{instructions:?}");
        assert!(market.open_swaps().is_empty() && market.history().is_empty());

        assert_eq!(ask(&market, WRAPPED_SOL_MINT, 7_999_999, 9_000_000).await, Err(TOO_FEW.into()));
        assert_eq!(ask(&market, WRAPPED_SOL_MINT, 8_000_000, 9_000_000).await, Ok(()));
        let market = self::market();
        assert_eq!(ask(&market, WRAPPED_SOL_MINT, SOL, 9_000_000).await, Err(NOT_UNWRAPPED.into()));
    }

    #[tokio::test(start_paused = true)]
    async fn a_reason_has_its_text() {
        let market = market();
        let no_route = "Jupiter could not find a route for the automatic SOL fee top-up. Add a small amount of SOL manually or try again later.";
        let app = &market.test.app;
        let swap = |error: JupiterError| text(app, &SwapError::from(error).into(), &token(USDC_MINT));
        assert_eq!(swap(JupiterError::NoRoute), no_route);
        assert_eq!(swap(JupiterError::NotTradable), no_route);
        assert_eq!(swap(JupiterError::TooSmall), TOO_FEW);
        assert_eq!(swap(JupiterError::NotEnoughSol), NOT_PREPARED);
        let small = SwapError::TooCostly { gives: 5, costs: 7 };
        assert_eq!(text(app, &small.into(), &token(USDC_MINT)), TOO_FEW);

        let file = rusqlite::Connection::open(market.test.dir.path().join("swaps.sqlite")).unwrap();
        file.execute_batch("DROP TABLE open_swaps").unwrap();
        assert_eq!(ask(&market, USDC_MINT, 5_000_000, 9_000_000).await, Err(NOT_PREPARED.into()));
        assert_eq!(market.executions(), 0);
    }
}
