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
        let is_usable = |account: &TokenAccount| account.owner == *owner && account.state != AccountState::Frozen;
        Ok(account.filter(|(account, _)| is_usable(account)).map_or(0, |(account, _)| account.amount))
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

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;
    use timba_runtime::solana::metaplex::METAPLEX_PROGRAM_ID;
    use timba_runtime::solana::rpc::BoxFuture;
    use timba_runtime::solana::rpc::RpcError;
    use timba_runtime::solana::token::{MintExtensions, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID};

    use super::super::testing::{frozen, mint_data, token_data, FakeChain};
    use super::*;
    use crate::http::{HttpError, HttpTransport, Response};

    const OWNER: Address = Address::from_static("AaFSjyXjYqZWwjkYEaf3oCBfJuJ7sb1nVqGtuxZ9pxnt");
    const MINT: Address = Address([3; 32]);

    fn metaplex_data(name: &str, symbol: &str) -> Vec<u8> {
        let mut data = vec![4; 65];
        for text in [name, symbol] {
            data.extend(u32::try_from(text.len()).unwrap().to_le_bytes());
            data.extend(text.as_bytes());
        }
        data
    }

    fn set_metaplex(chain: &FakeChain, mint: &Address, name: &str, symbol: &str) {
        let address = metaplex::metadata_address(mint).unwrap();
        chain.set_account(&address, &METAPLEX_PROGRAM_ID, 1, &metaplex_data(name, symbol));
    }

    fn named(name: &str, symbol: &str) -> Option<TokenName> {
        Some(TokenName { name: name.into(), symbol: symbol.into() })
    }

    #[tokio::test(start_paused = true)]
    async fn facts_come_from_the_mint_and_are_kept() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        assert_eq!(wallet.token_facts(&MINT).await, Err(WalletError::MintNotFound(MINT)));
        chain.set_account(&MINT, &TOKEN_2022_PROGRAM_ID, 1, &mint_data(9));
        tokio::time::advance(Duration::from_secs(19)).await;
        assert_eq!(wallet.token_facts(&MINT).await, Err(WalletError::MintNotFound(MINT)), "asked a moment ago");
        tokio::time::advance(Duration::from_secs(1)).await;
        let facts = TokenFacts { program: TokenProgram::Token2022, decimals: 9 };
        assert_eq!(wallet.token_facts(&MINT).await, Ok(facts));
        chain.rpc.on(|_, _, _| Some(Err(RpcError::json_rpc(-32602, "broken"))));
        tokio::time::advance(Duration::from_secs(80_000)).await;
        assert_eq!(wallet.token_facts(&MINT).await, Ok(facts));
        // Without the mint the scale of an amount is unknown. The old bot guessed 6 decimals.
        tokio::time::advance(Duration::from_secs(6_400)).await;
        assert!(matches!(wallet.token_facts(&MINT).await, Err(WalletError::Rpc(_))));
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_mint_is_a_mint() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let mut unfinished = mint_data(6);
        unfinished[45] = 0;
        chain.set_account(&MINT, &TOKEN_PROGRAM_ID, 1, &unfinished);
        assert_eq!(wallet.review_token(&MINT).await, Err(WalletError::MintNotFound(MINT)));
        chain.set_account(&MINT, &TOKEN_PROGRAM_ID, 1, &token_data(&MINT, &OWNER, 5, None));
        assert!(matches!(wallet.review_token(&MINT).await, Err(WalletError::Account(_))));
        chain.fund(&MINT, 5);
        assert!(matches!(wallet.token_facts(&MINT).await, Err(WalletError::Account(_))));
    }

    #[tokio::test(start_paused = true)]
    async fn a_review_reads_the_mint_each_time() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        for decimals in [6, 9] {
            chain.set_account(&MINT, &TOKEN_PROGRAM_ID, 1, &mint_data(decimals));
            let review = wallet.review_token(&MINT).await.unwrap();
            assert_eq!(review, TokenReview { decimals, warnings: Vec::new(), blocked: None });
        }
    }

    #[test]
    fn a_review_warns_about_what_a_transfer_does() {
        const DELEGATE: &str = "This token has a permanent delegate that can transfer or burn balances.";
        const FROZEN: &str = "New accounts for this token are frozen by default.";
        const HOOK: &str = "Transfers for this token use a hook that the wallet does not support.";
        const STUCK: &str = "This token is non-transferable.";
        let none = MintExtensions::default;
        let fee = |points| MintExtensions { transfer_fee_bps: Some(points), ..none() };
        let everything = MintExtensions {
            permanent_delegate: true,
            transfer_hook: true,
            transfer_fee_bps: Some(5),
            non_transferable: true,
            default_state: Some(AccountState::Frozen),
        };
        for (extensions, warnings, blocked) in [
            (none(), vec![], None),
            (MintExtensions { permanent_delegate: true, ..none() }, vec![DELEGATE], None),
            (MintExtensions { transfer_hook: true, ..none() }, vec![], Some(HOOK)),
            (fee(0), vec![], None),
            (fee(1), vec!["This token charges a transfer fee of up to 0.01%."], None),
            (fee(150), vec!["This token charges a transfer fee of up to 1.5%."], None),
            (fee(10_000), vec!["This token charges a transfer fee of up to 100%."], None),
            (MintExtensions { non_transferable: true, ..none() }, vec![], Some(STUCK)),
            (MintExtensions { default_state: Some(AccountState::Frozen), ..none() }, vec![FROZEN], None),
            (MintExtensions { default_state: Some(AccountState::Initialized), ..none() }, vec![], None),
            (everything.clone(), vec![DELEGATE], Some(HOOK)),
            (
                MintExtensions { transfer_hook: false, ..everything },
                vec![DELEGATE, "This token charges a transfer fee of up to 0.05%."],
                Some(STUCK),
            ),
        ] {
            let mint = Mint {
                program: TokenProgram::Token2022,
                mint_authority: None,
                supply: 1,
                decimals: 6,
                initialized: true,
                freeze_authority: None,
                extensions,
            };
            let review = review(&mint);
            assert_eq!((review.warnings, review.blocked), (warnings.into_iter().map(String::from).collect(), blocked));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn names_come_from_metaplex_first() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        set_metaplex(&chain, &MINT, "Timba", "TMB");
        assert_eq!(wallet.token_name(&MINT).await, named("Timba", "TMB"));
        set_metaplex(&chain, &MINT, "", "NEW");
        tokio::time::advance(Duration::from_secs(21_599)).await;
        assert_eq!(wallet.token_name(&MINT).await, named("Timba", "TMB"));
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(wallet.token_name(&MINT).await, named("NEW", "NEW"), "the symbol stands in for the name");
        assert!(chain.http.requests.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn names_come_from_jupiter_next() {
        let id = MINT.to_base58();
        for (tokens, name) in [
            (
                json!([{ "id": "other", "symbol": "NO" }, { "id": id, "symbol": "TMB", "name": "Timba" }]),
                named("Timba", "TMB"),
            ),
            (json!([{ "id": format!(" {id} "), "symbol": "TMB" }]), named("TMB", "TMB")),
            (json!([{ "id": id, "symbol": "TMB", "name": "" }]), named("TMB", "TMB")),
            (json!([{ "id": id, "symbol": "", "name": "Timba" }]), None),
            (json!([]), None),
        ] {
            for metaplex in [None, Some(""), Some("UNKNOWN")] {
                let chain = FakeChain::default();
                if let Some(symbol) = metaplex {
                    set_metaplex(&chain, &MINT, "x", symbol);
                }
                chain.http.json("jupiter.example", 200, tokens.clone());
                assert_eq!(chain.wallet().token_name(&MINT).await, name, "{tokens}");
                let requests = chain.http.requests.lock().unwrap();
                assert_eq!(requests[0].url, format!("https://jupiter.example/tokens/v2/search?query={id}"));
                let headers = [("accept", "application/json"), ("x-api-key", "jupiter-key")];
                assert_eq!(requests[0].headers, headers.map(|(name, value)| (name.to_string(), value.to_string())));
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_missing_name_is_asked_again_sooner() {
        let chain = FakeChain::default();
        let mut wallet = chain.wallet();
        wallet.settings.jupiter_key = None;
        let asked = || chain.http.requests.lock().unwrap().len();
        chain.http.json("jupiter", 200, json!([]));
        assert_eq!(wallet.token_name(&MINT).await, None);
        assert_eq!(chain.http.requests.lock().unwrap()[0].headers.len(), 1, "no empty key");
        tokio::time::advance(Duration::from_secs(599)).await;
        assert_eq!((wallet.token_name(&MINT).await, asked()), (None, 1));
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!((wallet.token_name(&MINT).await, asked()), (None, 2));
        // A lookup that failed is not an answer.
        tokio::time::advance(NO_NAME_LIFE).await;
        for (status, body) in [(500, json!([])), (200, json!({ "error": 1 }))] {
            chain.http.json("jupiter", status, body);
            assert_eq!(wallet.token_name(&MINT).await, None);
        }
        chain.http.json("jupiter", 200, json!([{ "id": MINT.to_base58(), "symbol": "TMB" }]));
        assert_eq!(wallet.token_name(&MINT).await, named("TMB", "TMB"));
        assert_eq!(asked(), 5);
    }

    #[tokio::test(start_paused = true)]
    async fn a_broken_metaplex_account_does_not_stop_the_lookup() {
        let chain = FakeChain::default();
        chain.http.json("jupiter", 200, json!([{ "id": MINT.to_base58(), "symbol": "TMB" }]));
        let address = metaplex::metadata_address(&MINT).unwrap();
        chain.set_account(&address, &METAPLEX_PROGRAM_ID, 1, &[4; 70]);
        assert_eq!(chain.wallet().token_name(&MINT).await, named("TMB", "TMB"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_name_lookup_ends_after_5_seconds() {
        struct Silent;
        impl HttpTransport for Silent {
            fn send(&self, _: Request) -> BoxFuture<'_, Result<Response, HttpError>> {
                Box::pin(std::future::pending())
            }
        }
        let mut wallet = FakeChain::default().wallet();
        wallet.http = Arc::new(Silent);
        let started = tokio::time::Instant::now();
        assert_eq!(wallet.token_name(&MINT).await, None);
        assert_eq!(started.elapsed(), NAME_LIMIT);
    }

    #[tokio::test(start_paused = true)]
    async fn names_of_a_wallet_have_a_limit() {
        let chain = FakeChain::default();
        chain.http.json("jupiter", 200, json!([]));
        let mints: Vec<Address> = (0..70).map(|n| Address([n; 32])).collect();
        for mint in [&mints[0], &mints[63], &mints[64]] {
            set_metaplex(&chain, mint, "Timba", "TMB");
        }
        let names = chain.wallet().token_names(&[&mints[..1], &mints[..]].concat()).await;
        let mut found: Vec<u8> = names.keys().map(|mint| mint.0[0]).collect();
        found.sort_unstable();
        assert_eq!(found, [0, 63], "64 different mints");
        assert_eq!(names[&mints[63]], named("Timba", "TMB").unwrap());
        assert_eq!(chain.rpc.calls_for("getAccountInfo").len(), 64);
    }

    #[tokio::test(start_paused = true)]
    async fn a_balance_is_the_one_of_the_associated_account() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        assert_eq!(wallet.token_balance(&OWNER, &MINT).await, Ok(0), "no mint");
        tokio::time::advance(MISSING_LIFE).await;
        chain.set_account(&MINT, &TOKEN_2022_PROGRAM_ID, 1, &mint_data(9));
        assert_eq!(wallet.token_balance(&OWNER, &MINT).await, Ok(0), "no account");
        let account = TokenProgram::Token2022.account_of(&OWNER, &MINT);
        chain.set_account(&account, &TOKEN_2022_PROGRAM_ID, 1, &token_data(&MINT, &OWNER, 77, None));
        assert_eq!(wallet.token_balance(&OWNER, &MINT).await, Ok(77));
        chain.set_account(&account, &TOKEN_2022_PROGRAM_ID, 1, &frozen(token_data(&MINT, &OWNER, 77, None)));
        assert_eq!(wallet.token_balance(&OWNER, &MINT).await, Ok(0), "its issuer froze it");
        chain.set_account(&account, &TOKEN_2022_PROGRAM_ID, 1, &token_data(&MINT, &Address([5; 32]), 77, None));
        assert_eq!(wallet.token_balance(&OWNER, &MINT).await, Ok(0), "somebody else owns it");
        chain.rpc.push("getAccountInfo", Err(RpcError::json_rpc(-32602, "broken")));
        assert!(matches!(wallet.token_balance(&OWNER, &MINT).await, Err(WalletError::Rpc(_))));
        let other = Address([6; 32]);
        chain.rpc.push("getAccountInfo", Err(RpcError::json_rpc(-32602, "broken")));
        assert!(matches!(wallet.token_balance(&OWNER, &other).await, Err(WalletError::Rpc(_))));
    }

    #[tokio::test(start_paused = true)]
    async fn a_seat_is_created_only_when_it_is_missing() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let payer = Address([7; 32]);
        assert_eq!(wallet.token_seat(&OWNER, &MINT, &payer).await, Err(WalletError::MintNotFound(MINT)));
        tokio::time::advance(MISSING_LIFE).await;
        chain.set_account(&MINT, &TOKEN_PROGRAM_ID, 1, &mint_data(9));
        let seat = wallet.token_seat(&OWNER, &MINT, &payer).await.unwrap();
        let account = TokenProgram::Token.account_of(&OWNER, &MINT);
        assert_eq!((seat.address, seat.program), (account, TokenProgram::Token));
        assert_eq!(seat.create.unwrap(), create_token_account(&payer, &account, &OWNER, &MINT, &TOKEN_PROGRAM_ID));
        chain.set_account(&account, &TOKEN_PROGRAM_ID, 1, &token_data(&MINT, &OWNER, 0, None));
        assert_eq!(wallet.token_seat(&OWNER, &MINT, &payer).await.unwrap().create, None);
        // Tokens in the account of a program address would be lost.
        assert_eq!(wallet.token_seat(&account, &MINT, &payer).await, Err(WalletError::OwnerOffCurve(account)));
    }
}
