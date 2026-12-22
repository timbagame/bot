//! The custodial wallets: keys, balances, and every Solana payment the bot makes.
//!
//! # Paying
//!
//! 1. Build a [`Payment`], for example with [`Wallet::sol_transfer`], or [`Payment::new`] for
//!    instructions of your own.
//! 2. [`Wallet::pay`] signs, sends and confirms it. Use [`Wallet::pay_with`] to save the
//!    signature first, or to look for the effect of the payment when its status is not clear.
//! 3. For a payment that must survive a restart, call [`Wallet::prepare`], save the
//!    [`Prepared`] transaction, and then [`Wallet::submit`] it.
//!
//! Decide what to do next from the [`WalletError`] variant:
//!
//! | Error | Was it paid? | Next step |
//! | --- | --- | --- |
//! | `Refused` | no, it was never sent | show the problem |
//! | `Failed` | no, only the network fee | show the problem |
//! | `Expired` | no, and it cannot land any more | paying again is safe |
//! | `OutcomeUnknown` | unknown | never pay again; ask [`Wallet::check`] later |
//! | any other | no, it was never sent | show the problem |
//!
//! Dropping a payment future stops it halfway. Run payments with `app.tasks.spawn`, and never
//! inside `select!` or `timeout`.
//!
//! # Keys
//!
//! [`Wallet::signer`] gives the Solana key of one user, and [`Wallet::evm_signer`] the EVM key.
//! The mnemonic never leaves `keys.rs`.

mod absence;
mod balances;
mod confirm;
mod dflow;
mod error;
mod fees;
mod game_transaction;
mod keys;
mod operator;
mod pace;
mod payment;
mod problem;
mod submit;
pub mod surcharge;
mod swap_instructions;
mod swap_transaction;
#[cfg(test)]
pub mod testing;
mod tokens;
mod transfers;

use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::Duration;

use timba_protocol::Address;
use timba_runtime::env::read_env;
use timba_runtime::solana::pool::{parse_rpc_endpoint_list, RpcPool};
use timba_runtime::solana::rpc::LatestBlockhash;
use timba_runtime::solana::{Keypair, Network};

pub use absence::{Absence, ExpiredCreation};
pub use balances::Holding;
pub use error::WalletError;
pub use fees::{FeeBudget, FeePolicy};
pub use game_transaction::GameTransaction;
pub use keys::{evm_signer_of, EvmSigner, Mnemonic};
pub use payment::{Payment, Prepared};
pub use problem::{callback_text, shortfall_text, sol_text, PaymentProblem};
pub use submit::{Outcome, Probe, HISTORY_MS};
#[cfg(test)]
pub(crate) use swap_instructions::testing::route;
pub use swap_instructions::ACCOUNT_DEPOSIT;
pub use swap_transaction::{network_fee, SwapProbe, SwapRefusal, SwapTerms, MAX_SWAP_UNITS};
pub use tokens::{TokenFacts, TokenReview, TokenSeat};
pub use transfers::{Unwrap, UnwrapPayment, Unwrapped};

use crate::cache::Cache;
use crate::config::Config;
use crate::http::Http;
use keys::Keys;
use operator::OperatorKeys;
use pace::Pace;

/// Balances are read again after this time.
const DEFAULT_BALANCE_LIFE: Duration = Duration::from_secs(20);
const CACHED_WALLETS: usize = 5_000;
const CACHED_MINTS: usize = 5_000;
/// A signature stays unique for longer than its blockhash is valid, which is about a minute.
const CACHED_SIGNATURES: usize = 5_000;

/// The settings of a [`Wallet`] that come from the environment.
pub struct WalletSettings {
    /// Host of the Jupiter API, which knows the names of tokens without Metaplex metadata.
    pub jupiter: String,
    pub jupiter_key: Option<String>,
    pub balance_life: Duration,
    pub fees: FeePolicy,
}

impl WalletSettings {
    pub fn from_env(jupiter: &str) -> Self {
        let balance_life = read_env("WALLET_RPC_CACHE_TTL_MS").and_then(|text| text.parse().ok());
        Self {
            jupiter: jupiter.into(),
            jupiter_key: read_env("JUPITER_API_KEY"),
            balance_life: balance_life.filter(|life| *life > 0).map_or(DEFAULT_BALANCE_LIFE, Duration::from_millis),
            fees: FeePolicy::from_env(),
        }
    }
}

pub struct Wallet {
    rpc: Arc<RpcPool>,
    http: Http,
    settings: WalletSettings,
    keys: Keys,
    operators: OperatorKeys,
    pace: Pace,
    blockhash: Cache<(), LatestBlockhash>,
    /// The signatures of recent payments. A payment with the same content and blockhash as one
    /// of them would be the same transaction, and the network runs a transaction only once.
    signatures: Cache<String, ()>,
    sol: Cache<Address, u64>,
    holdings: Cache<Address, Vec<Holding>>,
    /// The number of the last [`Wallet::forget`] of each wallet, counted over all wallets.
    versions: Cache<Address, u64>,
    forgotten: AtomicU64,
    tokens: Cache<Address, Option<TokenFacts>>,
    names: Cache<Address, Option<tokens::TokenName>>,
    fees: Cache<(), FeeBudget>,
    clock: Cache<(), (i64, tokio::time::Instant)>,
}

impl Wallet {
    /// The wallet of the running bot. `SOLANA_NETWORK` defaults to the public mainnet RPC,
    /// which is also the outside witness when all configured RPCs belong to one provider.
    pub fn from_config(config: &Config, http: Http) -> anyhow::Result<Self> {
        let public = &config.hosts.public_solana;
        let endpoints = parse_rpc_endpoint_list(Some(config.solana_endpoints.as_deref().unwrap_or(public)));
        let rpc = endpoints.and_then(|endpoints| RpcPool::new(&endpoints)).map_err(anyhow::Error::msg)?;
        let rpc = Arc::new(rpc.with_mainnet_fallback(public));
        Ok(Self::new(rpc, http, Mnemonic::load()?, WalletSettings::from_env(&config.hosts.jupiter)))
    }

    pub fn new(rpc: Arc<RpcPool>, http: Http, mnemonic: Mnemonic, settings: WalletSettings) -> Self {
        Self {
            rpc,
            http,
            settings,
            keys: Keys::new(mnemonic),
            operators: OperatorKeys::default(),
            pace: Pace::default(),
            blockhash: Cache::new(1),
            signatures: Cache::new(CACHED_SIGNATURES),
            sol: Cache::new(CACHED_WALLETS),
            holdings: Cache::new(CACHED_WALLETS),
            versions: Cache::new(CACHED_WALLETS),
            forgotten: AtomicU64::new(0),
            tokens: Cache::new(CACHED_MINTS),
            names: Cache::new(CACHED_MINTS),
            fees: Cache::new(1),
            clock: Cache::new(1),
        }
    }

    /// The Solana RPC, for reads that are not about wallets.
    pub fn rpc(&self) -> &Arc<RpcPool> {
        &self.rpc
    }

    /// The cluster of the first configured RPC, for links and for features of one cluster.
    pub fn network(&self) -> Network {
        self.rpc.endpoints().first().map_or(Network::Mainnet, |endpoint| Network::of_endpoint(endpoint))
    }

    // -- keys -----------------------------------------------------------------

    /// The Solana key of a user. Refuses ID 0, which is what a lost ID looks like.
    pub fn signer(&self, telegram_id: u64) -> Result<Arc<Keypair>, WalletError> {
        self.keys.solana(telegram_id)
    }

    /// The Solana address of a user.
    pub fn address(&self, telegram_id: u64) -> Result<Address, WalletError> {
        Ok(self.signer(telegram_id)?.address())
    }

    /// The EVM key of a user, from the same mnemonic and on the standard path.
    pub fn evm_signer(&self, telegram_id: u64) -> Result<EvmSigner, WalletError> {
        self.keys.evm(telegram_id)
    }

    /// The bot's own key, which sponsors fees. The file is read when it is first needed.
    pub fn operator(&self) -> Result<Arc<Keypair>, WalletError> {
        self.operators.operator()
    }

    /// The operator that the oracle contract accepts. The same key as [`operator`](Self::operator)
    /// unless `ORACLE_OPERATOR_KEYPAIR_PATH` names another file.
    pub fn oracle_operator(&self) -> Result<Arc<Keypair>, WalletError> {
        self.operators.oracle_operator()
    }

    /// Uses this operator key instead of the one in the file.
    #[cfg(test)]
    pub fn set_operator(&self, keypair: Keypair) {
        self.operators.set(keypair);
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::testing::{in_child, write_secret, FakeChain, PHRASE};
    use super::*;
    use crate::testing::test_config;

    #[test]
    fn the_network_is_the_one_of_the_first_rpc() {
        let network = |endpoints: &[&str]| FakeChain::default().wallet_on(endpoints).network();
        assert_eq!(network(&["https://rpc.example"]), Network::Mainnet);
        assert_eq!(network(&["https://api.devnet.solana.com", "https://rpc.example"]), Network::Devnet);
    }

    #[test]
    fn every_user_has_a_key_on_both_chains() {
        // User 1 in `fixtures/wallet/addresses.json`.
        let wallet = FakeChain::default().wallet();
        assert_eq!(wallet.address(1).unwrap().to_base58(), "5KBcj279Jy7VqjeMm25FN6j3hSJhjB4P49od2WcYY59H");
        let evm = wallet.evm_signer(1).unwrap().address();
        assert_eq!(evm.to_string(), "0x885E9714160298B40C60E8a22e429ecf73a35C6A");
        assert_eq!(wallet.address(0), Err(WalletError::MissingTelegramId));
        assert!(matches!(wallet.evm_signer(0), Err(WalletError::InvalidIdentity)));
    }

    #[test]
    fn settings_come_from_the_environment() {
        let dir = tempfile::tempdir().unwrap();
        let test = "wallet::tests::settings_come_from_the_environment";
        let phrase = dir.path().join("phrase");
        write_secret(&phrase, PHRASE);
        let variables = [
            ("MNEMONIC_FILE", phrase.to_str().unwrap()),
            ("JUPITER_API_KEY", " key "),
            ("WALLET_RPC_CACHE_TTL_MS", "1500"),
            ("SOLANA_NETWORK", "ignored"),
            ("OPERATOR_KEYPAIR_PATH", "operator.json"),
            ("ORACLE_OPERATOR_KEYPAIR_PATH", "oracle.json"),
        ];
        if in_child(test, dir.path(), &variables) {
            let mut config = test_config(".".into());
            config.solana_endpoints = Some("https://api.devnet.solana.com, https://rpc.example".into());
            config.hosts.jupiter = "https://jupiter.example".into();
            let load = |config: &Config| Wallet::from_config(config, Arc::new(crate::testing::FakeHttp::default()));
            let wallet = load(&config).unwrap();
            assert_eq!(wallet.rpc().endpoints(), ["https://api.devnet.solana.com", "https://rpc.example"]);
            assert_eq!(wallet.settings.jupiter, "https://jupiter.example");
            assert_eq!(wallet.settings.jupiter_key.as_deref(), Some("key"));
            assert_eq!(wallet.settings.balance_life, Duration::from_millis(1_500));
            assert_eq!(
                wallet.address(7).unwrap(),
                FakeChain::default().wallet().address(7).unwrap(),
                "the key of the phrase in the file"
            );
            let write_key = |path: &str| {
                let keypair = Keypair::generate();
                write_secret(Path::new(path), &serde_json::to_string(&keypair.to_bytes().to_vec()).unwrap());
                keypair.address()
            };
            let (operator, oracle) = (write_key("operator.json"), write_key("oracle.json"));
            assert_eq!(wallet.operator().unwrap().address(), operator);
            assert_eq!(wallet.oracle_operator().unwrap().address(), oracle);
            config.solana_endpoints = None;
            assert_eq!(load(&config).unwrap().rpc().endpoints(), ["https://api.mainnet-beta.solana.com"]);
            config.solana_endpoints = Some("[]".into());
            assert!(load(&config).is_err());
            for (text, life) in [("0", 20_000), ("-5", 20_000), ("soon", 20_000), ("1", 1)] {
                std::env::set_var("WALLET_RPC_CACHE_TTL_MS", text);
                assert_eq!(WalletSettings::from_env("x").balance_life, Duration::from_millis(life), "{text}");
            }
            std::env::set_var("MNEMONIC_FILE", "missing");
            assert!(load(&config).is_err());
        }
    }
}
