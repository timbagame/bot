//! Mints, their names, and the accounts that hold tokens.

use std::collections::HashMap;
use std::time::Duration;

use futures::future::join_all;
use serde::Deserialize;
use timba_protocol::address::SYSTEM_PROGRAM_ID;
use timba_protocol::{Address, Instruction};
use timba_runtime::env::js_trim;
use timba_runtime::solana::instructions::create_token_account;
use timba_runtime::solana::metaplex;
use timba_runtime::solana::token::{AccountState, Mint, TokenAccount, TokenProgram};
use timba_runtime::warn;

pub use timba_runtime::solana::metaplex::TokenName;

use super::{Wallet, WalletError};
use crate::http::Request;

/// The token programs never change the program or the decimals of a mint.
const FACTS_LIFE: Duration = Duration::from_secs(24 * 60 * 60);
/// A mint can appear, or the RPC can catch up.
const MISSING_LIFE: Duration = Duration::from_secs(20);
const NAME_LIFE: Duration = Duration::from_secs(6 * 60 * 60);
const NO_NAME_LIFE: Duration = Duration::from_secs(10 * 60);
const NAME_LIMIT: Duration = Duration::from_secs(5);
/// A wallet full of spam tokens must not start hundreds of lookups.
const MAX_NAMES: usize = 64;
const NAMES_AT_ONCE: usize = 8;

/// What a mint keeps for its whole life.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenFacts {
    pub program: TokenProgram,
    pub decimals: u8,
}

/// What to tell a user before a transfer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenReview {
    pub decimals: u8,
    pub warnings: Vec<String>,
    /// Set when the wallet cannot transfer this token.
    pub blocked: Option<&'static str>,
}

/// The account that holds a token for a wallet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenSeat {
    pub address: Address,
    pub program: TokenProgram,
    /// Creates the account. Add it before the instructions that use the account.
    pub create: Option<Instruction>,
}

#[derive(Deserialize)]
struct JupiterToken {
    id: String,
    symbol: String,
    #[serde(default)]
    name: Option<String>,
}

fn review(mint: &Mint) -> TokenReview {
    let extensions = &mint.extensions;
    let mut warnings = Vec::new();
    let mut blocked = None;
    if extensions.permanent_delegate {
        warnings.push("This token has a permanent delegate that can transfer or burn balances.".to_string());
    }
    if extensions.transfer_hook {
        blocked = Some("Transfers for this token use a hook that the wallet does not support.");
    } else {
        if let Some(points) = extensions.transfer_fee_bps.filter(|points| *points > 0) {
            let percent = f64::from(points) / 100.0;
            warnings.push(format!("This token charges a transfer fee of up to {percent}%."));
        }
        if extensions.non_transferable {
            blocked = Some("This token is non-transferable.");
        } else if extensions.default_state == Some(AccountState::Frozen) {
            warnings.push("New accounts for this token are frozen by default.".to_string());
        }
    }
    TokenReview { decimals: mint.decimals, warnings, blocked }
}

impl Wallet {
    /// The program and decimals of a mint. An error means that they are unknown: never guess
    /// the scale of an amount.
    pub async fn token_facts(&self, mint: &Address) -> Result<TokenFacts, WalletError> {
        if let Some(known) = self.tokens.get(mint) {
            return known.ok_or(WalletError::MintNotFound(*mint));
        }
        let state = self.read_mint(mint).await?;
        Ok(TokenFacts { program: state.program, decimals: state.decimals })
    }

    /// Reads the mint account now.
    pub(super) async fn read_mint(&self, mint: &Address) -> Result<Mint, WalletError> {
        self.pace.wait(mint).await;
        let Some(account) = self.rpc.get_account_info(mint).await? else {
            self.tokens.put(*mint, None, MISSING_LIFE);
            return Err(WalletError::MintNotFound(*mint));
        };
        let state = Mint::decode(&account)?;
        if !state.initialized {
            return Err(WalletError::MintNotFound(*mint));
        }
        let facts = TokenFacts { program: state.program, decimals: state.decimals };
        self.tokens.put(*mint, Some(facts), FACTS_LIFE);
        Ok(state)
    }

    /// What a user must know before sending a token, from the mint account itself. Metadata
    /// services can report other decimals.
    pub async fn review_token(&self, mint: &Address) -> Result<TokenReview, WalletError> {
        Ok(review(&self.read_mint(mint).await?))
    }

    /// The name and symbol of a token, from Metaplex or else from Jupiter. Anyone can pick
    /// them, so a name does not show that a token is genuine.
    pub async fn token_name(&self, mint: &Address) -> Option<TokenName> {
        if let Some(known) = self.names.get(mint) {
            return known;
        }
        // Only reads, so the limit may drop them.
        let found = tokio::time::timeout(NAME_LIMIT, self.find_name(mint)).await;
        match found {
            Ok(Ok(name)) => {
                let life = if name.is_some() { NAME_LIFE } else { NO_NAME_LIFE };
                self.names.put(*mint, name.clone(), life);
                name
            }
            Ok(Err(reason)) => {
                warn!("No name for {mint}: {reason}");
                None
            }
            Err(_) => {
                warn!("No name for {mint}: the lookup timed out");
                None
            }
        }
    }

    /// The names of up to 64 tokens. Tokens without a name are left out.
    pub async fn token_names(&self, mints: &[Address]) -> HashMap<Address, TokenName> {
        let mut unique: Vec<&Address> = Vec::new();
        for mint in mints {
            if unique.len() < MAX_NAMES && !unique.contains(&mint) {
                unique.push(mint);
            }
        }
        let mut names = HashMap::new();
        for batch in unique.chunks(NAMES_AT_ONCE) {
            let found = join_all(batch.iter().map(|mint| self.token_name(mint))).await;
            names.extend(batch.iter().zip(found).filter_map(|(mint, name)| Some((**mint, name?))));
        }
        names
    }

    async fn find_name(&self, mint: &Address) -> Result<Option<TokenName>, String> {
        match self.metaplex_name(mint).await {
            Ok(Some(name)) => return Ok(Some(name)),
            Ok(None) => {}
            Err(error) => warn!("Metaplex metadata of {mint} is not available: {error}"),
        }
        self.jupiter_name(mint).await
    }

    async fn metaplex_name(&self, mint: &Address) -> Result<Option<TokenName>, WalletError> {
        let Ok(address) = metaplex::metadata_address(mint) else { return Ok(None) };
        let Some(account) = self.rpc.get_account_info(&address).await? else { return Ok(None) };
        let TokenName { name, symbol } = TokenName::decode(&account)?;
        if symbol.is_empty() || symbol == "UNKNOWN" {
            return Ok(None);
        }
        let name = if name.is_empty() { symbol.clone() } else { name };
        Ok(Some(TokenName { name, symbol }))
    }

    async fn jupiter_name(&self, mint: &Address) -> Result<Option<TokenName>, String> {
        let url = format!("{}/tokens/v2/search?query={mint}", self.settings.jupiter);
        let mut request = Request::get(url, NAME_LIMIT).header("accept", "application/json");
        if let Some(key) = &self.settings.jupiter_key {
            request = request.header("x-api-key", key);
        }
        let response = self.http.send(request).await.map_err(|error| error.to_string())?;
        if !response.is_success() {
            return Err(format!("Jupiter answered with status {}", response.status));
        }
        let tokens: Vec<JupiterToken> = response.json().map_err(|error| error.to_string())?;
        // The search also returns tokens that only look like the query.
        let token = tokens.into_iter().find(|token| js_trim(&token.id) == mint.to_base58());
        Ok(token.filter(|token| !token.symbol.is_empty()).map(|token| {
            let name = token.name.filter(|name| !name.is_empty()).unwrap_or_else(|| token.symbol.clone());
            TokenName { name, symbol: token.symbol }
        }))
    }

    /// The tokens of one mint that a wallet can send, in base units. A wallet that never held
    /// the token has 0.
    pub async fn token_balance(&self, owner: &Address, mint: &Address) -> Result<u64, WalletError> {
        let facts = match self.token_facts(mint).await {
            Err(WalletError::MintNotFound(_)) => return Ok(0),
            facts => facts?,
        };
        let account = facts.program.account_of(owner, mint);
        let account = self.read_token_account(owner, &account).await?;
        Ok(account.filter(|(account, _)| account.owner == *owner).map_or(0, |(account, _)| account.amount))
    }

    /// A token account and its lamports. Anyone can send lamports to an address where the
    /// account does not exist yet, which then still belongs to the system program.
    pub(super) async fn read_token_account(
        &self,
        owner: &Address,
        address: &Address,
    ) -> Result<Option<(TokenAccount, u64)>, WalletError> {
        self.pace.wait(owner).await;
        let account = self.rpc.get_account_info(address).await?;
        let Some(account) = account.filter(|account| account.owner != SYSTEM_PROGRAM_ID) else { return Ok(None) };
        Ok(Some((TokenAccount::decode(&account)?, account.lamports)))
    }

    /// The account that holds a token for `owner`, and the instruction that creates it when it
    /// is missing. `payer` then pays its rent.
    pub async fn token_seat(&self, owner: &Address, mint: &Address, payer: &Address) -> Result<TokenSeat, WalletError> {
        let facts = self.token_facts(mint).await?;
        self.seat_in(facts.program, owner, mint, payer).await
    }

    pub(super) async fn seat_in(
        &self,
        program: TokenProgram,
        owner: &Address,
        mint: &Address,
        payer: &Address,
    ) -> Result<TokenSeat, WalletError> {
        if owner.is_off_curve() {
            return Err(WalletError::OwnerOffCurve(*owner));
        }
        let address = program.account_of(owner, mint);
        let exists = match self.read_token_account(owner, &address).await {
            // The owner of an account can give it away. The instruction that creates it then
            // stops the transaction, so that nothing goes to the new owner.
            Ok(account) => account.is_some_and(|(account, _)| account.owner == *owner),
            // Creating an account that exists does nothing, so a failed read is no reason to stop.
            Err(error) => {
                warn!("Error checking token account {address}: {error}");
                false
            }
        };
        let create = (!exists).then(|| create_token_account(payer, &address, owner, mint, &program.id()));
        Ok(TokenSeat { address, program, create })
    }
}
