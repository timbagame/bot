//! Which token a user means.
//!
//! An address always means the token with this address, and is never read as a ticker. A ticker
//! means, in this order: SOL or a token of the [`registry`], the default token of the bot, the
//! default token of the chat, the only token with this ticker that Jupiter verified, or, when
//! Jupiter verified none, the only one that the bot remembers. In all other cases, also without the
//! list of Jupiter, the user must give the address.

mod amount;
pub mod registry;
mod verified;

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::env::js_trim;
use timba_runtime::{time, warn};

pub use amount::{in_dollars, Amount, AmountProblem, MAX_GAME_AMOUNT};
pub use verified::{Source, SNAPSHOT};

use crate::format::{address_ticker, compare, has_ticker_of_sol};
use crate::store::chats::ChatToken;
use crate::store::tokens::{KnownToken, Tokens as Store};
use crate::store::StoreError;
use crate::telegram::without_joiners;
use crate::wallet::Wallet;
use registry::{Listed, LISTED};
use verified::{key, Verified};

/// Base units of a token with more decimals do not fit the numbers of the bot.
const MAX_DECIMALS: u8 = 18;
/// The shortest text of an address. Longer text is an address with a mistake, not a ticker.
const SHORTEST_ADDRESS: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Token {
    /// The mint of wrapped SOL for native SOL.
    pub mint: Address,
    /// In upper case. The creator of the token chose it, see [`crate::format::symbol`].
    pub ticker: String,
    pub decimals: u8,
    /// Native SOL, not wrapped SOL.
    pub native: bool,
}

/// What a token is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    /// Only tokens that the contract takes. Does not remember new ones.
    Game,
    /// Tips, withdrawals, faucets and swaps.
    Transfer,
}

/// Why there is no token. Holds the text of the user in upper case, or the ticker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenProblem {
    Unknown(String),
    Unsupported(String),
    /// Several tokens use this ticker, and nothing shows which one the user means.
    Ambiguous(String),
}

/// What Solana says about mints.
pub trait Mints: Send + Sync {
    /// The decimals of a mint. An error also means that nobody knows them now: a guess would
    /// change the size of a payment.
    fn decimals<'a>(&'a self, mint: &'a Address) -> BoxFuture<'a, anyhow::Result<u8>>;

    /// The symbols that the creators chose. Tokens without one are left out.
    fn symbols<'a>(&'a self, mints: &'a [Address]) -> BoxFuture<'a, HashMap<Address, String>>;
}

impl Mints for Wallet {
    fn decimals<'a>(&'a self, mint: &'a Address) -> BoxFuture<'a, anyhow::Result<u8>> {
        Box::pin(async move { Ok(self.token_facts(mint).await?.decimals) })
    }

    fn symbols<'a>(&'a self, mints: &'a [Address]) -> BoxFuture<'a, HashMap<Address, String>> {
        Box::pin(
            async move { self.token_names(mints).await.into_iter().map(|(mint, name)| (mint, name.symbol)).collect() },
        )
    }
}

pub struct TokenSettings {
    /// The token of games and tips that name none.
    pub default_mint: Address,
    pub default_ticker: String,
    /// The contract itself refuses tokens, so games may offer all of them.
    pub contract_decides: bool,
}

pub struct Tokens {
    store: Store,
    mints: Arc<dyn Mints>,
    verified: Verified,
    settings: TokenSettings,
}

/// Native SOL.
pub fn sol() -> Token {
    Token { mint: WRAPPED_SOL_MINT, ticker: "SOL".into(), decimals: 9, native: true }
}

fn from_registry(listed: &Listed) -> Token {
    Token { mint: listed.mint, ticker: listed.ticker.into(), decimals: listed.decimals, native: false }
}

fn from_store(known: KnownToken) -> Option<Token> {
    let mint = Address::parse(&known.token_mint).ok()?;
    Some(Token { mint, ticker: known.token_ticker, decimals: known.decimals, native: false })
}

fn listed(mint: &Address) -> Option<Token> {
    LISTED.iter().find(|listed| listed.mint == *mint).map(from_registry)
}

fn ticker_from(symbol: &str, mint: &Address) -> Option<String> {
    let ticker = js_trim(symbol).to_uppercase();
    (!ticker.is_empty() && ticker != "UNKNOWN" && !has_ticker_of_sol(&ticker, &mint.to_base58())).then_some(ticker)
}

/// A database error only hides what the bot remembers: the chain still knows every token.
fn remembered<T: Default>(read: Result<T, StoreError>) -> T {
    read.unwrap_or_else(|error| {
        warn!("The remembered tokens are not readable: {error}");
        T::default()
    })
}

impl Tokens {
    /// `databases` is the directory of the database files, which also keeps the verified list.
    pub fn new(store: Store, mints: Arc<dyn Mints>, source: Source, databases: &Path, settings: TokenSettings) -> Self {
        Self { store, mints, verified: Verified::new(source, databases.join(SNAPSHOT)), settings }
    }

    /// Reads the list of verified tokens at once and keeps it current. Runs as long as the bot.
    pub async fn keep_current(&self) {
        loop {
            tokio::time::sleep_until(self.verified.refresh().await).await;
        }
    }

    fn is_trusted(&self, mint: &Address) -> bool {
        *mint == self.settings.default_mint || listed(mint).is_some() || self.verified.contains(mint)
    }

    /// The order of token lists: trusted tokens first, then by ticker and mint. A token without a
    /// ticker has the place of its mint. A menu with a limit sorts before it cuts.
    pub fn sort<T>(&self, tokens: &mut [T], name: impl Fn(&T) -> (Address, &str)) {
        tokens.sort_by(|left, right| {
            let ((left, left_ticker), (right, right_ticker)) = (name(left), name(right));
            let trust = self.is_trusted(&right).cmp(&self.is_trusted(&left));
            trust.then_with(|| {
                let (left, right) = (left.to_base58(), right.to_base58());
                let left_name = if left_ticker.is_empty() { &left } else { left_ticker };
                let right_name = if right_ticker.is_empty() { &right } else { right_ticker };
                compare(left_name, right_name).then_with(|| compare(&left, &right))
            })
        });
    }

    /// The tokens to offer for games, the default first.
    pub fn for_games(&self) -> Vec<(Address, &str)> {
        let default = (self.settings.default_mint, self.settings.default_ticker.as_str());
        let games = LISTED.iter().filter(|listed| listed.games && listed.mint != default.0);
        std::iter::once(default).chain(games.map(|listed| (listed.mint, listed.ticker))).collect()
    }

    /// All tokens that the bot remembers, with the ones of the registry.
    pub fn known(&self) -> Vec<Token> {
        let stored = remembered(self.store.all()).into_iter().filter_map(from_store);
        LISTED.iter().map(from_registry).chain(stored.filter(|token| listed(&token.mint).is_none())).collect()
    }

    fn stored(&self, mint: &Address) -> Option<Token> {
        listed(mint).or_else(|| remembered(self.store.by_mint(&mint.to_base58())).and_then(from_store))
    }

    fn remember(&self, token: &Token) {
        if token.decimals > MAX_DECIMALS {
            return;
        }
        let mint = token.mint.to_base58();
        if let Err(error) = self.store.add(&mint, &token.ticker, token.decimals, time::now_ms()) {
            warn!("Token {mint} was not saved: {error}");
        }
    }

    /// The token with this address. Does not remember a new one: nobody of the bot chose it.
    pub async fn by_address(&self, mint: &Address) -> Result<Token, TokenProblem> {
        self.by_mint(mint, &mint.to_base58(), false).await
    }

    /// The token that a user names with a ticker or an address. Remembers a new one.
    pub async fn find(&self, text: &str) -> Result<Token, TokenProblem> {
        self.look_up(js_trim(text), None, true).await
    }

    async fn look_up(&self, text: &str, chat: Option<&ChatToken>, remember: bool) -> Result<Token, TokenProblem> {
        // People copy tickers from messages.
        let text = &without_joiners(text);
        let named = text.to_uppercase();
        if let Ok(mint) = Address::parse(text) {
            return self.by_mint(&mint, &named, remember).await;
        }
        let ticker = key(text);
        if ticker.is_empty() || text.chars().count() >= SHORTEST_ADDRESS {
            return Err(TokenProblem::Unknown(named));
        }
        if ticker == "SOL" {
            return Ok(sol());
        }
        let is_default = ticker == key(&self.settings.default_ticker);
        let listed = LISTED.iter().find(|listed| listed.ticker == ticker);
        if let Some(listed) = listed.filter(|listed| !(is_default && listed.gives_way())) {
            return Ok(from_registry(listed));
        }
        if is_default {
            return self.by_mint(&self.settings.default_mint, &named, remember).await;
        }
        if let Some(chat) = chat.filter(|chat| key(&chat.token_ticker) == ticker) {
            return self.of_chat(chat, remember).await;
        }
        let Some(mut mints) = self.verified.with_ticker(&ticker).await else {
            return Err(TokenProblem::Unknown(named));
        };
        if mints.is_empty() {
            let stored = |ticker: &str| remembered(self.store.by_ticker(ticker)).into_iter().filter_map(from_store);
            mints = stored(&ticker).chain(stored(&format!("${ticker}"))).map(|token| token.mint).collect();
        }
        match mints[..] {
            [] => Err(TokenProblem::Unknown(named)),
            [mint] => self.by_mint(&mint, &named, remember).await,
            _ => Err(TokenProblem::Ambiguous(named)),
        }
    }

    /// `named` is what the user calls it, for the error.
    async fn by_mint(&self, mint: &Address, named: &str, remember: bool) -> Result<Token, TokenProblem> {
        let mut token = match self.stored(mint) {
            Some(token) => token,
            None => {
                let decimals = self.mints.decimals(mint).await.map_err(|error| {
                    warn!("The decimals of {mint} are unknown: {error:#}");
                    TokenProblem::Unknown(named.into())
                })?;
                let symbols = self.mints.symbols(&[*mint]).await;
                let ticker = symbols.get(mint).and_then(|symbol| ticker_from(symbol, mint));
                let ticker = ticker.unwrap_or_else(|| address_ticker(&mint.to_base58()));
                let token = Token { mint: *mint, ticker, decimals, native: false };
                if remember {
                    self.remember(&token);
                }
                token
            }
        };
        if token.decimals > MAX_DECIMALS {
            return Err(TokenProblem::Unsupported(named.into()));
        }
        if *mint == self.settings.default_mint && listed(mint).is_none() {
            token.ticker.clone_from(&self.settings.default_ticker);
        }
        Ok(token)
    }

    /// The token for a command: the one that the user names, or else the default of the chat,
    /// or else the default of the bot.
    pub async fn choose(
        &self,
        purpose: Purpose,
        chat: Option<&ChatToken>,
        named: Option<&str>,
    ) -> Result<Token, TokenProblem> {
        let remember = purpose == Purpose::Transfer;
        let named = named.map(js_trim).filter(|text| !text.is_empty());
        let token = match (named, chat) {
            (Some(text), _) => self.look_up(text, chat, remember).await?,
            (None, Some(chat)) => self.of_chat(chat, remember).await?,
            (None, None) => {
                let TokenSettings { default_mint, default_ticker, .. } = &self.settings;
                self.by_mint(default_mint, default_ticker, remember).await?
            }
        };
        let takes = |token: &Token| {
            self.settings.contract_decides || self.for_games().iter().any(|(mint, _)| *mint == token.mint)
        };
        if purpose == Purpose::Game && !takes(&token) {
            return Err(TokenProblem::Unsupported(token.ticker));
        }
        Ok(token)
    }

    /// An error does not fall back to another token: the same amount could be worth much more.
    async fn of_chat(&self, chat: &ChatToken, remember: bool) -> Result<Token, TokenProblem> {
        let unknown = || TokenProblem::Unknown(chat.token_ticker.clone());
        let mint = Address::parse(&chat.token_mint).map_err(|_| unknown())?;
        if mint == WRAPPED_SOL_MINT && chat.token_ticker == "SOL" {
            return Ok(sol());
        }
        let token = self.by_mint(&mint, &chat.token_ticker, remember).await?;
        Ok(Token { ticker: chat.token_ticker.clone(), ..token })
    }

    /// The tickers that the bot already knows, without asking anyone.
    pub fn known_tickers(&self, mints: &[Address]) -> HashMap<Address, String> {
        let known = |mint: &Address| {
            let token = self.stored(mint).filter(|token| token.ticker != address_ticker(&mint.to_base58()))?;
            Some((*mint, token.ticker))
        };
        mints.iter().filter_map(known).collect()
    }

    /// The tickers of the tokens in a wallet, given with their decimals. Remembers new tokens.
    /// Tokens without a usable symbol are left out.
    pub async fn tickers(&self, holdings: &[(Address, u8)]) -> HashMap<Address, String> {
        let mints: Vec<Address> = holdings.iter().map(|(mint, _)| *mint).collect();
        let mut tickers = self.known_tickers(&mints);
        let new = self.new_tickers(&mints, &tickers).await;
        for (mint, decimals) in holdings {
            if let Some(ticker) = new.get(mint) {
                self.remember(&Token { mint: *mint, ticker: ticker.clone(), decimals: *decimals, native: false });
            }
        }
        tickers.extend(new);
        tickers
    }

    /// The tickers of the tokens on one page of a list that is in the order of
    /// [`known_tickers`](Self::known_tickers). Remembers none of them, so that no token moves to
    /// another page while a user reads the list.
    pub async fn page_tickers(&self, mints: &[Address]) -> HashMap<Address, String> {
        let mut tickers = self.known_tickers(mints);
        tickers.extend(self.new_tickers(mints, &tickers).await);
        tickers
    }

    async fn new_tickers(&self, mints: &[Address], known: &HashMap<Address, String>) -> HashMap<Address, String> {
        let new: Vec<Address> = mints.iter().filter(|mint| !known.contains_key(mint)).copied().collect();
        if new.is_empty() {
            return HashMap::new();
        }
        let symbols = self.mints.symbols(&new).await;
        symbols.into_iter().filter_map(|(mint, symbol)| Some((mint, ticker_from(&symbol, &mint)?))).collect()
    }
}

#[cfg(test)]
pub mod testing {
    use std::sync::Mutex;

    use serde_json::{json, Value};

    use super::*;
    use crate::testing::FakeHttp;

    /// The mints on a fake chain, with their decimals and symbols.
    #[derive(Default)]
    pub struct Chain {
        pub mints: HashMap<Address, (u8, Option<String>)>,
        /// What was asked, in order.
        pub reads: Mutex<Vec<(&'static str, Vec<Address>)>>,
    }

    impl Mints for Chain {
        fn decimals<'a>(&'a self, mint: &'a Address) -> BoxFuture<'a, anyhow::Result<u8>> {
            self.reads.lock().unwrap().push(("decimals", vec![*mint]));
            let decimals = self.mints.get(mint).map(|(decimals, _)| *decimals);
            Box::pin(async move { decimals.ok_or_else(|| anyhow::anyhow!("no such mint")) })
        }

        fn symbols<'a>(&'a self, mints: &'a [Address]) -> BoxFuture<'a, HashMap<Address, String>> {
            self.reads.lock().unwrap().push(("symbols", mints.to_vec()));
            let symbol = |mint: &Address| Some((*mint, self.mints.get(mint)?.1.clone()?));
            let symbols = mints.iter().filter_map(symbol).collect();
            Box::pin(async move { symbols })
        }
    }

    /// A chain from a fixture: `{ mint: { symbol, decimals } }`.
    pub fn chain(mints: &Value) -> Chain {
        let read = |(mint, token): (&String, &Value)| {
            let decimals = u8::try_from(token["decimals"].as_u64().unwrap()).unwrap();
            (mint.parse().unwrap(), (decimals, token["symbol"].as_str().map(str::to_string)))
        };
        Chain { mints: mints.as_object().unwrap().iter().map(read).collect(), ..Chain::default() }
    }

    pub struct World {
        pub tokens: Tokens,
        pub chain: Arc<Chain>,
        pub http: Arc<FakeHttp>,
        pub dir: tempfile::TempDir,
    }

    pub fn settings() -> TokenSettings {
        TokenSettings { default_mint: LISTED[0].mint, default_ticker: "TIMBA".into(), contract_decides: false }
    }

    pub fn tokens(chain: Chain) -> World {
        tokens_with(chain, settings(), tempfile::tempdir().unwrap())
    }

    pub fn tokens_with(chain: Chain, settings: TokenSettings, dir: tempfile::TempDir) -> World {
        let (chain, http) = (Arc::new(chain), Arc::new(FakeHttp::default()));
        let store = Store::open(&dir.path().join("tokens.sqlite")).unwrap();
        let list = json!([{ "id": registry::USDC_MINT, "symbol": "USDC" }]);
        http.json("https://jupiter.example/tokens/v2/tag?query=verified", 200, list);
        let source = Source { http: http.clone(), jupiter: "https://jupiter.example".into(), key: None };
        World { tokens: Tokens::new(store, chain.clone(), source, dir.path(), settings), chain, http, dir }
    }

    pub fn chat_token(mint: &str, ticker: &str) -> ChatToken {
        ChatToken {
            chat_id: -1,
            token_mint: mint.into(),
            token_ticker: ticker.into(),
            set_by_telegram_id: "7".into(),
            set_at: 1,
        }
    }
}

#[cfg(test)]
mod tests;
