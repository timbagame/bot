//! Everything the handlers share.
//!
//! The runtime has one thread, so nothing else runs between two `await` points. State that
//! must stay consistent across an `await` needs its own lock or marker. Never hold a
//! `std::sync::Mutex` guard across an `await`: clippy refuses it.

use std::sync::Arc;

use timba_protocol::Address;
use timba_runtime::solana::Network;
use timba_runtime::Shutdown;

use crate::config::Config;
use crate::games::Games;
use crate::handlers::{evm, games, services, swaps, wallet};
use crate::http::{self, Http};
use crate::prices::{PriceSettings, Prices};
use crate::prompts::Prompts;
use crate::store::Stores;
use crate::tasks::Tasks;
use crate::telegram::api::HttpBotTransport;
use crate::telegram::order::Sequencer;
use crate::telegram::{BusyChats, Telegram, LINE_LIMIT};
use crate::tokens::{Source, TokenSettings, Tokens};
use crate::wallet::Wallet;
use crate::wrapped::launch;

pub struct App {
    pub config: Config,
    pub tg: Telegram,
    pub http: Http,
    /// Payments and other work that must not stop halfway run here.
    pub tasks: Tasks,
    /// Starts when the process has to end. Work that can go on after the next start ends then.
    pub shutdown: Shutdown,
    /// The order of the updates of each user.
    pub order: Sequencer,
    pub busy_chats: BusyChats,
    pub prompts: Prompts,
    /// Keys, balances and payments.
    pub wallet: Arc<Wallet>,
    pub stores: Stores,
    pub tokens: Tokens,
    pub prices: Prices,
    pub games: Games,
    pub states: States,
}

/// What each part of the bot remembers. Only the part itself reads its state.
#[derive(Default)]
pub struct States {
    pub wallet: wallet::State,
    pub games: games::State,
    pub swaps: swaps::State,
    pub services: services::State,
    pub evm: evm::State,
    pub wrapped: launch::State,
}

impl App {
    pub fn new(config: Config) -> anyhow::Result<Self> {
        let telegram = HttpBotTransport::new(&config.telegram_root, &config.telegram_token)?;
        let http: Http = Arc::new(http::Network::new()?);
        let wallet = Wallet::from_config(&config, http.clone())?;
        Self::with_transports(config, Telegram::new(Arc::new(telegram)), http, wallet)
    }

    /// These items until a stop starts, so that a job begins nothing new after that.
    pub fn while_running<I: IntoIterator>(&self, items: I) -> impl Iterator<Item = I::Item> + use<'_, I> {
        items.into_iter().take_while(|_| !self.shutdown.is_triggered())
    }

    /// How long the work of a command can still start, in milliseconds: its update can come again
    /// until it is too old, and then it waits in line.
    pub fn command_life(&self) -> anyhow::Result<i64> {
        Ok(i64::try_from(self.config.max_message_age.saturating_add(LINE_LIMIT).as_millis())?)
    }

    /// An app on other transports, for tests.
    pub fn with_transports(config: Config, tg: Telegram, http: Http, wallet: Wallet) -> anyhow::Result<Self> {
        let (wallet, shutdown) = (Arc::new(wallet), Shutdown::new());
        let (stores, known) = Stores::open(&config)?;
        let verified =
            Source { http: http.clone(), jupiter: config.hosts.jupiter.clone(), key: config.jupiter_key.clone() };
        let settings = TokenSettings {
            default_mint: Address::parse(&config.default_token.mint)
                .map_err(|error| anyhow::anyhow!("DEFAULT_TOKEN_MINT is not an address: {error}"))?,
            default_ticker: config.default_token.ticker.clone(),
            contract_decides: config.contract_version.capabilities().oracle_token_policy,
        };
        let prices = PriceSettings {
            url: config.price_url.clone(),
            key: config.jupiter_key.clone(),
            enabled: config.prices_enabled,
            life: config.limits.price_cache,
            timeout: config.limits.price_timeout,
        };
        Ok(Self {
            tokens: Tokens::new(known, wallet.clone(), verified, &config.database_dir, settings),
            prices: Prices::new(http.clone(), prices),
            games: Games::new(
                &wallet,
                http.clone(),
                config.contract_version,
                &config.oracle_url,
                config.oracle_token.clone(),
            ),
            stores,
            wallet,
            config,
            tg: tg.until(shutdown.clone()),
            http,
            tasks: Tasks::default(),
            shutdown,
            order: Sequencer::default(),
            busy_chats: BusyChats::default(),
            prompts: Prompts::default(),
            states: States::default(),
        })
    }

    /// The cluster that links to Solscan name.
    pub fn explorer(&self) -> Network {
        let named = self.config.explorer_endpoint.as_deref().and_then(Network::parse);
        named.unwrap_or_else(|| self.wallet.network())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use timba_protocol::contracts::ContractVersion;
    use timba_runtime::solana::token::TOKEN_PROGRAM_ID;

    use crate::config::{DefaultToken, Lightning};
    use crate::testing::{test_app, test_app_with, test_config, FakeHttp, FakeTelegram};
    use crate::tokens::Purpose;
    use crate::wallet::testing::{mint_data, FakeChain};

    const OTHER: Address = Address([3; 32]);
    const UNLISTED: Address = Address([4; 32]);

    fn failure(change: impl FnOnce(&mut Config)) -> String {
        let directory = tempfile::tempdir().unwrap();
        let mut config = test_config(directory.path().into());
        change(&mut config);
        let telegram = Telegram::new(Arc::new(FakeTelegram::default()));
        let app = App::with_transports(config, telegram, Arc::new(FakeHttp::default()), FakeChain::default().wallet());
        format!("{:#}", app.err().expect("the app does not start"))
    }

    #[tokio::test]
    async fn opens_the_databases_of_the_enabled_parts() {
        let test = test_app();
        assert!(test.app.stores.lightning.is_none());
        assert!(!test.dir.path().join("lightning.sqlite").exists());
        assert_eq!(test.app.tokens.find("TIMBA").await.unwrap().decimals, 6);
        let lightning = Lightning { key: "key".into(), secret: "secret".into(), refcode: String::new() };
        let test = test_app_with(|config| config.lightning = Some(lightning));
        assert!(test.app.stores.lightning.is_some());
        for name in
            ["games", "faucets", "chat-settings", "transaction-history", "hold-marks", "tokens", "swaps", "lightning"]
        {
            assert!(test.dir.path().join(format!("{name}.sqlite")).exists(), "{name}");
        }
    }

    #[tokio::test]
    async fn an_app_that_cannot_work_does_not_start() {
        let error = failure(|config| config.default_token.mint = "TIMBA".into());
        assert!(error.starts_with("DEFAULT_TOKEN_MINT is not an address: "), "{error}");
        let error = failure(|config| {
            std::fs::create_dir(config.database("faucets.sqlite")).unwrap();
        });
        assert!(error.starts_with("Could not open the database faucets.sqlite: "), "{error}");
    }

    #[tokio::test]
    async fn links_name_the_cluster_of_the_explorer_setting() {
        let explorer = |endpoint: Option<&str>| {
            test_app_with(|config| config.explorer_endpoint = endpoint.map(String::from)).app.explorer()
        };
        assert_eq!(explorer(None), Network::Mainnet);
        assert_eq!(explorer(Some("https://api.devnet.solana.com")), Network::Devnet);
        assert_eq!(explorer(Some("no network")), Network::Mainnet);
    }

    #[tokio::test]
    async fn the_settings_reach_every_part() {
        let test = test_app_with(|config| {
            config.contract_version = ContractVersion::V0_3_0;
            config.default_token = DefaultToken { mint: OTHER.to_base58(), ticker: "Own".into() };
            config.jupiter_key = Some("jupiter key".into());
            config.price_url = "https://prices.example/v3".into();
        });
        test.http.json("/tokens/v2/search", 200, json!([]));
        test.chain.set_account(&OTHER, &TOKEN_PROGRAM_ID, 1, &mint_data(4));
        let own = test.app.tokens.choose(Purpose::Game, None, None).await.unwrap();
        assert_eq!((own.mint, own.ticker.as_str(), own.decimals), (OTHER, "Own", 4));
        test.chain.set_account(&UNLISTED, &TOKEN_PROGRAM_ID, 1, &mint_data(2));
        let unlisted = UNLISTED.to_base58();
        assert_eq!(test.app.tokens.choose(Purpose::Game, None, Some(&unlisted)).await.unwrap().mint, UNLISTED);

        test.http.json("https://prices.example/v3", 200, json!({ OTHER.to_base58(): { "usdPrice": 2.5 } }));
        assert_eq!(test.app.prices.quote(&OTHER).await.unwrap().usd, 2.5);
        let request = test.http.requests.lock().unwrap().last().unwrap().clone();
        assert_eq!(request.timeout, test.app.config.limits.price_timeout);
        assert!(request.headers.contains(&("x-api-key".into(), "jupiter key".into())));
        let off = test_app_with(|config| config.prices_enabled = false);
        assert_eq!(off.app.prices.quote(&OTHER).await, None);
    }
}
