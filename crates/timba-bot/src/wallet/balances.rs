//! What a wallet holds, with short caches.

use std::sync::atomic::Ordering;
use std::time::Duration;

use timba_protocol::Address;
use timba_runtime::solana::token::TokenProgram;
use timba_runtime::{time, warn};
use tokio::time::Instant;

use super::{Wallet, WalletError};

const CLOCK_LIFE: Duration = Duration::from_secs(5);

/// The tokens of one mint in a wallet, over all its accounts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holding {
    pub mint: Address,
    /// In base units.
    pub amount: u64,
    /// The part that a payment can use: what the associated account holds, unless its issuer
    /// froze it.
    pub spendable: u64,
    pub decimals: u8,
    pub program: TokenProgram,
}

impl Wallet {
    /// The SOL of a wallet in lamports, at most 20 seconds old.
    pub async fn sol_balance(&self, owner: &Address) -> Result<u64, WalletError> {
        match self.sol.get(owner) {
            Some(lamports) => Ok(lamports),
            None => self.fresh_sol_balance(owner).await,
        }
    }

    /// The SOL of a wallet in lamports, read now.
    pub async fn fresh_sol_balance(&self, owner: &Address) -> Result<u64, WalletError> {
        self.pace.wait(owner).await;
        let version = self.balance_version(owner);
        let lamports = self.rpc.get_balance(owner).await?;
        if self.balance_version(owner) == version {
            self.sol.put(*owner, lamports, self.settings.balance_life);
        }
        Ok(lamports)
    }

    /// The last known SOL balance, however old. For a menu that opens before the RPC answers,
    /// or when the RPC fails.
    pub fn last_sol_balance(&self, owner: &Address) -> Option<u64> {
        self.sol.stale(owner)
    }

    /// Every token in a wallet, at most 20 seconds old, in the order of the mint addresses.
    /// Mints without a balance are left out.
    pub async fn holdings(&self, owner: &Address) -> Result<Vec<Holding>, WalletError> {
        match self.holdings.get(owner) {
            Some(holdings) => Ok(holdings),
            None => self.fresh_holdings(owner).await,
        }
    }

    pub async fn fresh_holdings(&self, owner: &Address) -> Result<Vec<Holding>, WalletError> {
        self.pace.wait(owner).await;
        let version = self.balance_version(owner);
        let (token, token_2022) = tokio::join!(
            self.rpc.get_token_accounts_by_owner(owner, TokenProgram::Token),
            self.rpc.get_token_accounts_by_owner(owner, TokenProgram::Token2022)
        );
        let accounts = [(TokenProgram::Token, token?), (TokenProgram::Token2022, token_2022?)];
        let mut holdings: Vec<Holding> = Vec::new();
        for (program, account) in
            accounts.into_iter().flat_map(|(program, accounts)| accounts.into_iter().map(move |a| (program, a)))
        {
            if account.amount == 0 {
                continue;
            }
            let is_usable = !account.is_frozen && account.address == program.account_of(owner, &account.mint);
            let spendable = if is_usable { account.amount } else { 0 };
            match holdings.iter_mut().find(|holding| holding.mint == account.mint) {
                Some(holding) => {
                    // The supply of a mint is a u64, so this does not saturate.
                    holding.amount = holding.amount.saturating_add(account.amount);
                    holding.spendable = holding.spendable.max(spendable);
                }
                None => holdings.push(Holding {
                    mint: account.mint,
                    amount: account.amount,
                    spendable,
                    decimals: account.decimals,
                    program,
                }),
            }
        }
        holdings.sort_by_key(|holding| holding.mint.to_base58());
        if self.balance_version(owner) == version {
            self.holdings.put(*owner, holdings.clone(), self.settings.balance_life);
        }
        Ok(holdings)
    }

    /// The last known tokens, however old.
    pub fn last_holdings(&self, owner: &Address) -> Option<Vec<Holding>> {
        self.holdings.stale(owner)
    }

    /// The SOL and the tokens of a wallet, when both are at most 20 seconds old. For work that
    /// has a limit only when it asks the RPC.
    pub fn current_balances(&self, owner: &Address) -> Option<(u64, Vec<Holding>)> {
        self.sol.get(owner).zip(self.holdings.get(owner))
    }

    /// Forgets the balances of a wallet after something changed them. [`Wallet::pay`] does it
    /// for the payer. A read that started before this is not kept.
    pub fn forget(&self, owner: &Address) {
        let version = self.forgotten.fetch_add(1, Ordering::Relaxed) + 1;
        self.versions.put(*owner, version, Duration::MAX);
        self.sol.remove(owner);
        self.holdings.remove(owner);
    }

    /// Changes with every [`Wallet::forget`], so that a copy of the balances with another version
    /// is outdated.
    pub fn balance_version(&self, owner: &Address) -> u64 {
        self.versions.stale(owner).unwrap_or(0)
    }

    /// The time of the chain in seconds since 1970, which games use for their deadlines. It
    /// falls back to the clock of this computer.
    pub async fn chain_time(&self) -> i64 {
        let now = Instant::now();
        if let Some((seconds, read_at)) = self.clock.get(&()) {
            return seconds + i64::try_from(now.duration_since(read_at).as_secs()).unwrap_or(0);
        }
        let read = async { self.rpc.get_block_time(self.rpc.get_slot().await?).await };
        match read.await {
            Ok(Some(seconds)) if seconds > 0 => {
                self.clock.put((), (seconds, Instant::now()), CLOCK_LIFE);
                seconds
            }
            result => {
                let reason = result.err().map_or_else(|| "no block time".to_string(), |error| error.to_string());
                warn!("Falling back to system time: {reason}");
                time::now_secs()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use timba_runtime::solana::rpc::RpcError;
    use timba_runtime::solana::token::{TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID};

    use super::super::testing::{FakeChain, OWN_RPC};
    use super::*;

    const OWNER: Address = Address([1; 32]);

    fn broken() -> RpcError {
        RpcError::json_rpc(-32602, "broken")
    }

    #[tokio::test(start_paused = true)]
    async fn sol_is_read_again_after_20_seconds() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        assert_eq!(wallet.last_sol_balance(&OWNER), None);
        assert_eq!(wallet.sol_balance(&OWNER).await.unwrap(), 0);
        chain.fund(&OWNER, 5);
        tokio::time::advance(Duration::from_secs(19)).await;
        assert_eq!(wallet.sol_balance(&OWNER).await.unwrap(), 0);
        assert_eq!(wallet.fresh_sol_balance(&OWNER).await.unwrap(), 5);
        chain.fund(&OWNER, 6);
        tokio::time::advance(Duration::from_secs(20)).await;
        assert_eq!(wallet.sol_balance(&OWNER).await.unwrap(), 6);
        // The RPC fails, and the menu still shows the last balance.
        tokio::time::advance(Duration::from_secs(20)).await;
        chain.rpc.push("getBalance", Err(broken()));
        assert_eq!(wallet.sol_balance(&OWNER).await, Err(WalletError::Rpc(broken())));
        assert_eq!(wallet.last_sol_balance(&OWNER), Some(6));
        chain.fund(&OWNER, 7);
        assert_eq!(wallet.sol_balance(&OWNER).await.unwrap(), 7);
        wallet.forget(&OWNER);
        assert_eq!(wallet.last_sol_balance(&OWNER), None);
    }

    #[tokio::test(start_paused = true)]
    async fn holdings_add_up_the_accounts_of_a_mint() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let (a, b, c) = (Address([40; 32]), Address([30; 32]), Address([20; 32]));
        chain.hold_in(&Address([99; 32]), "initialized", &OWNER, &TOKEN_PROGRAM_ID, &a, (u64::MAX - 5, 6));
        chain.hold(&OWNER, &TOKEN_PROGRAM_ID, &b, 0, 6);
        chain.hold(&OWNER, &TOKEN_PROGRAM_ID, &a, 5, 6);
        let frozen = TokenProgram::Token2022.account_of(&OWNER, &c);
        chain.hold_in(&frozen, "frozen", &OWNER, &TOKEN_2022_PROGRAM_ID, &c, (7, 0));
        let holdings = wallet.holdings(&OWNER).await.unwrap();
        assert_eq!(
            holdings,
            [
                Holding { mint: c, amount: 7, spendable: 0, decimals: 0, program: TokenProgram::Token2022 },
                Holding { mint: a, amount: u64::MAX, spendable: 5, decimals: 6, program: TokenProgram::Token },
            ],
            "in the order of the addresses {c} and {a}"
        );
        chain.hold(&OWNER, &TOKEN_PROGRAM_ID, &b, 1, 6);
        assert_eq!(wallet.holdings(&OWNER).await.unwrap(), holdings);
        assert_eq!(wallet.fresh_holdings(&OWNER).await.unwrap().len(), 3);
        // Half an answer would look like lost tokens.
        chain.rpc.push("getTokenAccountsByOwner", Err(broken()));
        assert_eq!(wallet.fresh_holdings(&OWNER).await, Err(WalletError::Rpc(broken())));
        assert_eq!(wallet.last_holdings(&OWNER).unwrap().len(), 3);
        tokio::time::advance(Duration::from_secs(20)).await;
        chain.hold(&OWNER, &TOKEN_PROGRAM_ID, &Address([9; 32]), 1, 6);
        assert_eq!(wallet.holdings(&OWNER).await.unwrap().len(), 4);
        wallet.forget(&OWNER);
        assert_eq!(wallet.last_holdings(&OWNER), None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_read_from_before_a_change_is_not_kept() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        chain.fund(&OWNER, 5);
        chain.hold(&OWNER, &TOKEN_PROGRAM_ID, &Address([9; 32]), 1, 6);
        assert_eq!((wallet.balance_version(&OWNER), wallet.current_balances(&OWNER)), (0, None));
        wallet.sol_balance(&OWNER).await.unwrap();
        assert_eq!(wallet.current_balances(&OWNER), None, "only a part");
        wallet.holdings(&OWNER).await.unwrap();
        let (lamports, holdings) = wallet.current_balances(&OWNER).unwrap();
        assert_eq!((lamports, holdings.len()), (5, 1));
        tokio::time::advance(Duration::from_secs(20)).await;
        assert_eq!(wallet.current_balances(&OWNER), None);

        wallet.forget(&Address([2; 32]));
        assert_eq!(wallet.balance_version(&OWNER), 0, "another wallet");
        chain.rpc.delay(OWN_RPC, Duration::from_secs(1));
        let reads = async { tokio::try_join!(wallet.fresh_sol_balance(&OWNER), wallet.fresh_holdings(&OWNER)) };
        let change = async {
            tokio::time::sleep(Duration::from_millis(700)).await;
            wallet.forget(&OWNER);
        };
        let (read, ()) = tokio::join!(reads, change);
        assert_eq!(read.unwrap().0, 5);
        assert_eq!((wallet.last_sol_balance(&OWNER), wallet.last_holdings(&OWNER)), (None, None));
        assert_eq!(wallet.balance_version(&OWNER), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn the_chain_has_its_own_clock() {
        let chain = FakeChain::default();
        chain.rpc.on(|_, method, params| {
            (method == "getBlockTime").then(|| Ok(json!(1_000_000 + params[0].as_i64().unwrap())))
        });
        let wallet = chain.wallet();
        assert_eq!(wallet.chain_time().await, 1_005_000);
        tokio::time::advance(Duration::from_millis(4_900)).await;
        assert_eq!(wallet.chain_time().await, 1_005_004, "without another request");
        assert_eq!(chain.rpc.calls_for("getBlockTime").len(), 1);
        tokio::time::advance(Duration::from_millis(100)).await;
        assert_eq!(wallet.chain_time().await, 1_005_012, "12 blocks later");
        for answer in [Ok(Value::Null), Ok(json!(0)), Err(broken())] {
            tokio::time::advance(Duration::from_secs(5)).await;
            chain.rpc.push("getBlockTime", answer);
            assert!((wallet.chain_time().await - time::now_secs()).abs() <= 1);
        }
    }
}
