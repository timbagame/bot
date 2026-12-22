//! What a wallet holds, with the names that menus show.

use std::collections::HashMap;

use timba_protocol::Address;
use timba_runtime::warn;

use super::marks;
use crate::app::App;
use crate::error::UserError;
use crate::format::{amount, symbol};
use crate::wallet::Holding;

/// A token in a wallet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeldToken {
    pub mint: Address,
    /// The creator of the token chose it, so menus show [`HeldToken::symbol`]. Empty when the
    /// token has no usable name.
    pub ticker: String,
    /// In base units.
    pub amount: u64,
    /// The part of it that a payment can use.
    pub spendable: u64,
    pub decimals: u8,
}

impl HeldToken {
    /// The name of the token in one short line of plain text, or its short mint.
    pub fn symbol(&self) -> String {
        symbol(&self.ticker, &self.mint.to_base58())
    }

    /// The exact amount, for example `1.5`.
    pub fn amount_text(&self) -> String {
        amount(self.amount, self.decimals)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Balances {
    pub owner: Address,
    pub lamports: u64,
    /// Trusted tokens first, then by ticker. Wrapped SOL is one of them.
    pub tokens: Vec<HeldToken>,
}

impl Balances {
    pub fn token(&self, mint: &Address) -> Option<&HeldToken> {
        self.tokens.iter().find(|token| token.mint == *mint)
    }
}

/// The balances of a user for a menu, at most 20 seconds old. When Solana does not answer, the
/// last known ones. Payments must not trust them: the wallet checks the current balance.
pub async fn load(app: &App, user: u64) -> anyhow::Result<Balances> {
    let owner = app.wallet.address(user)?;
    let (lamports, holdings) = match app.wallet.current_balances(&owner) {
        Some(balances) => balances,
        None => {
            app.states
                .wallet
                .count_read(app, user)
                .map_err(|wait| UserError::err(format!("⏳ Too many wallet refreshes. Try again in {wait}s.")))?;
            let (lamports, holdings) = tokio::join!(app.wallet.sol_balance(&owner), app.wallet.holdings(&owner));
            if let Ok(holdings) = &holdings {
                marks::keep_only(app, &owner, holdings);
            }
            if let Some(error) = lamports.as_ref().err().or(holdings.as_ref().err()) {
                warn!("Could not read the balances of {owner}, trying the last ones: {error}");
            }
            let lamports = lamports.or_else(|error| app.wallet.last_sol_balance(&owner).ok_or(error))?;
            (lamports, holdings.or_else(|error| app.wallet.last_holdings(&owner).ok_or(error))?)
        }
    };
    let mints: Vec<(Address, u8)> = holdings.iter().map(|holding| (holding.mint, holding.decimals)).collect();
    let tokens = in_order(app, &holdings, app.tokens.tickers(&mints).await);
    Ok(Balances { owner, lamports, tokens })
}

/// Gives the tokens their tickers and puts them in the order of menus.
pub(super) fn in_order(app: &App, holdings: &[Holding], mut tickers: HashMap<Address, String>) -> Vec<HeldToken> {
    let name = |&Holding { mint, amount, spendable, decimals, .. }: &Holding| HeldToken {
        mint,
        ticker: tickers.remove(&mint).unwrap_or_default(),
        amount,
        spendable,
        decimals,
    };
    let mut tokens: Vec<HeldToken> = holdings.iter().map(name).collect();
    app.tokens.sort(&mut tokens, |token| (token.mint, &token.ticker));
    tokens
}

#[cfg(test)]
mod tests {
    use timba_protocol::address::WRAPPED_SOL_MINT;
    use timba_runtime::solana::rpc::RpcError;

    use super::*;
    use crate::error::written_text;
    use crate::handlers::wallet::testing::{fund, owner, unnamed, usual, SOL, TIMBA};
    use crate::testing::{test_app, test_app_with, TestApp};
    use crate::tokens::registry::USDC_MINT;

    fn token(mint: Address, ticker: &str, amount: u64) -> HeldToken {
        HeldToken { mint, ticker: ticker.into(), amount, spendable: amount, decimals: 6 }
    }

    fn down(test: &TestApp, method: &'static str) {
        test.chain.rpc.on(move |_, called, _| (called == method).then(|| Err(RpcError::json_rpc(-32000, "down"))));
    }

    #[tokio::test(start_paused = true)]
    async fn trusted_tokens_come_first() {
        let test = test_app();
        usual(&test);
        fund(&test, 2 * SOL, &[(unnamed(9), 1_500_000)]);
        let balances = load(&test.app, 7).await.unwrap();
        let tokens = [
            token(TIMBA, "TIMBA", 10_000_000_000),
            token(USDC_MINT, "USDC", 5_000_000),
            token(unnamed(9), "", 1_500_000),
        ];
        assert_eq!(balances, Balances { owner: owner(&test), lamports: 2 * SOL, tokens: tokens.to_vec() });
        assert_eq!(balances.token(&USDC_MINT), Some(&tokens[1]));
        assert_eq!(balances.token(&WRAPPED_SOL_MINT), None);
        assert_eq!((tokens[1].symbol(), tokens[2].symbol()), ("USDC".into(), "cGfH…izuN".to_string()));
        assert_eq!(tokens[2].amount_text(), "1.5");
    }

    #[tokio::test(start_paused = true)]
    async fn only_reads_from_solana_count() {
        let test = test_app_with(|config| config.limits.wallet_calls = 1);
        usual(&test);
        let first = load(&test.app, 7).await.unwrap();
        assert_eq!(load(&test.app, 7).await.unwrap(), first);
        assert_eq!(test.chain.rpc.calls_for("getBalance").len(), 1);
        test.app.wallet.forget(&owner(&test));
        let error = load(&test.app, 7).await.unwrap_err();
        assert_eq!(written_text(&error), Some("⏳ Too many wallet refreshes. Try again in 30s."));
        assert!(load(&test.app, 8).await.unwrap().tokens.is_empty(), "each user has their own limit");
    }

    #[tokio::test(start_paused = true)]
    async fn the_last_balances_stand_in_for_failed_reads() {
        let test = test_app();
        usual(&test);
        let first = load(&test.app, 7).await.unwrap();
        for method in ["getBalance", "getTokenAccountsByOwner"] {
            down(&test, method);
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            assert_eq!(load(&test.app, 7).await.unwrap(), first, "{method}");
        }
        test.app.wallet.forget(&owner(&test));
        assert_eq!(written_text(&load(&test.app, 7).await.unwrap_err()), None);
    }
}
