//! How the price of a token changed since the bot first saw it in a wallet.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::{time, warn};

use super::balances::HeldToken;
use crate::app::App;
use crate::prices::Quote;
use crate::store::hold_marks::HoldMarks;
use crate::store::StoreError;
use crate::tokens::registry::{USDC_MINT, USDT_MINT};
use crate::wallet::Holding;

/// An older price is only good enough to show it.
const FIRST_PRICE_AGE: Duration = Duration::from_secs(60);

/// SOL and dollars. People pay with them, so they have no profit of their own.
pub(super) fn is_money(mint: &Address) -> bool {
    [WRAPPED_SOL_MINT, USDC_MINT, USDT_MINT].contains(mint)
}

/// The change of each price as a ratio. The first price of a token is remembered and gives none.
pub(super) fn changes(
    app: &App,
    owner: &Address,
    tokens: &[HeldToken],
    prices: &HashMap<Address, Quote>,
) -> HashMap<Address, f64> {
    let change = |token: &HeldToken| {
        let quote = prices.get(&token.mint).filter(|_| !is_money(&token.mint))?;
        let first = first_price(&app.stores.hold_marks, owner, &token.mint, quote).unwrap_or_else(|error| {
            warn!("The first price of {} is not available: {error}", token.mint);
            None
        })?;
        Some((token.mint, (quote.usd - first) / first))
    };
    tokens.iter().filter_map(change).collect()
}

fn first_price(marks: &HoldMarks, owner: &Address, mint: &Address, now: &Quote) -> Result<Option<f64>, StoreError> {
    let (owner, mint) = (owner.to_base58(), mint.to_base58());
    let first = marks.price(&owner, &mint)?;
    if first.is_none() && now.asked_at.elapsed() < FIRST_PRICE_AGE {
        marks.set_price(&owner, &mint, now.usd, time::now_ms())?;
    }
    Ok(first)
}

/// Forgets the first price of each token that left the wallet, given everything that it holds.
pub(super) fn keep_only(app: &App, owner: &Address, holdings: &[Holding]) {
    let held: HashSet<String> = holdings.iter().map(|holding| holding.mint.to_base58()).collect();
    let (marks, owner) = (&app.stores.hold_marks, owner.to_base58());
    let forget = || -> Result<(), StoreError> {
        let mints = marks.mints(&owner)?;
        mints.iter().filter(|mint| !held.contains(*mint)).try_for_each(|mint| marks.delete(&owner, mint))
    };
    if let Err(error) = forget() {
        warn!("Old prices of {owner} were not removed: {error}");
    }
}

#[cfg(test)]
mod tests {
    use timba_protocol::address::TOKEN_PROGRAM_ID;
    use tokio::time::Instant;

    use super::*;
    use crate::handlers::wallet::testing::{owner, unnamed, TIMBA};
    use crate::testing::{test_app, TestApp};

    fn change(test: &TestApp, mint: Address, usd: f64) -> Option<f64> {
        let token = HeldToken { mint, ticker: String::new(), amount: 1, spendable: 1, decimals: 6 };
        let prices = HashMap::from([(mint, Quote { usd, asked_at: Instant::now() })]);
        changes(&test.app, &owner(test), &[token], &prices).remove(&mint)
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_price_is_never_the_first_one() {
        let quote = |usd: f64| Quote { usd, asked_at: Instant::now() };
        // The oldest price that counts is just under a minute old.
        for (age, first) in [(FIRST_PRICE_AGE, None), (FIRST_PRICE_AGE - Duration::from_millis(1), Some(0.5))] {
            let test = test_app();
            let change = |quote: Quote| {
                let token = HeldToken { mint: TIMBA, ticker: String::new(), amount: 1, spendable: 1, decimals: 6 };
                changes(&test.app, &owner(&test), &[token], &HashMap::from([(TIMBA, quote)])).remove(&TIMBA)
            };
            let old = quote(2.0);
            tokio::time::advance(age).await;
            assert_eq!((change(old), change(quote(3.0))), (None, first));
        }
    }

    async fn sold(test: &TestApp, still_held: &[Address]) {
        for mint in still_held {
            test.chain.hold(&owner(test), &TOKEN_PROGRAM_ID, mint, 1, 6);
        }
        let holdings = test.app.wallet.fresh_holdings(&owner(test)).await.unwrap();
        keep_only(&test.app, &owner(test), &holdings);
    }

    #[tokio::test(start_paused = true)]
    async fn a_price_compares_with_the_first_one() {
        let test = test_app();
        assert_eq!(change(&test, TIMBA, 2.0), None);
        assert_eq!((change(&test, TIMBA, 3.0), change(&test, TIMBA, 1.0)), (Some(0.5), Some(-0.5)));
        for money in [WRAPPED_SOL_MINT, USDC_MINT, USDT_MINT] {
            assert_eq!((change(&test, money, 2.0), change(&test, money, 3.0)), (None, None));
        }
        let unpriced = HeldToken { mint: TIMBA, ticker: String::new(), amount: 1, spendable: 1, decimals: 6 };
        assert!(changes(&test.app, &owner(&test), &[unpriced], &HashMap::new()).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_that_comes_back_starts_again() {
        let test = test_app();
        for mint in [TIMBA, unnamed(9)] {
            change(&test, mint, 2.0);
        }
        sold(&test, &[TIMBA]).await;
        assert_eq!((change(&test, TIMBA, 4.0), change(&test, unnamed(9), 4.0)), (Some(1.0), None));
    }

    #[tokio::test(start_paused = true)]
    async fn the_wallet_opens_without_the_database() {
        let test = test_app();
        change(&test, TIMBA, 2.0);
        let file = rusqlite::Connection::open(test.dir.path().join("hold-marks.sqlite")).unwrap();
        file.execute_batch("DROP TABLE hold_marks").unwrap();
        assert_eq!(change(&test, TIMBA, 3.0), None);
        sold(&test, &[]).await;
    }
}
