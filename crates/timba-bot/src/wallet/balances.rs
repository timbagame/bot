//! What a wallet holds, with short caches.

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
        let lamports = self.rpc.get_balance(owner).await?;
        self.sol.put(*owner, lamports, self.settings.balance_life);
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
            match holdings.iter_mut().find(|holding| holding.mint == account.mint) {
                // The supply of a mint is a u64, so this does not saturate.
                Some(holding) => holding.amount = holding.amount.saturating_add(account.amount),
                None => holdings.push(Holding {
                    mint: account.mint,
                    amount: account.amount,
                    decimals: account.decimals,
                    program,
                }),
            }
        }
        holdings.sort_by_key(|holding| holding.mint.to_base58());
        self.holdings.put(*owner, holdings.clone(), self.settings.balance_life);
        Ok(holdings)
    }

    /// The last known tokens, however old.
    pub fn last_holdings(&self, owner: &Address) -> Option<Vec<Holding>> {
        self.holdings.stale(owner)
    }

    /// Forgets the balances of a wallet after something changed them. [`Wallet::pay`] does it
    /// for the payer.
    pub fn forget(&self, owner: &Address) {
        self.sol.remove(owner);
        self.holdings.remove(owner);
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
