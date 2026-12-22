//! The state that all fakes share during one scenario.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use anyhow::{Context, Result};
use indexmap::IndexMap;
use timba_protocol::contracts::{find_game_vault_pda, PROGRAM_ID};
use timba_protocol::{Address, ContractVersion};
use tokio::sync::watch;

use crate::bot;
use crate::cast::{address_of, made_up_key, wallet_key, Cast, Group, User};
use crate::chain::ledger::Ledger;
use crate::chain::token::MintSpec;
use crate::clock::Clock;
use crate::evm::Evm;
use crate::fakes;
use crate::fakes::fixedfloat::FixedFloat;
use crate::fakes::market::{Listing, Market};
use crate::fakes::oracle::{Oracle, TokenPolicy};
use crate::fakes::solana::Chain;
use crate::fakes::telegram::Telegram;
use crate::faults::Faults;
use crate::record::Recorder;
use crate::scenario::{units, Scenario, Token};

const REFERRAL_ACCOUNT: &str = "GPBNTRmo26MRoaLSvRXwhWaQZhYjwVWgEkgwRZVU6x9U";
const BUILD_FEE_ACCOUNT: &str = "3Zakc3mEdWa6v4Sd5ywDJgUrcz5VK7FrdnHnV4DT1hbQ";
const TREASURY_LAMPORTS: u64 = 1_000_000_000_000_000;

pub struct World {
    pub clock: Clock,
    pub recorder: Recorder,
    pub faults: Faults,
    pub telegram: Mutex<Telegram>,
    pub chain: Mutex<Chain>,
    pub market: Mutex<Market>,
    pub oracle: Mutex<Oracle>,
    pub fixedfloat: Mutex<FixedFloat>,
    pub evm: Option<Mutex<Evm>>,
    /// Readable names of addresses.
    pub names: IndexMap<String, String>,
    container: String,
    wake: watch::Sender<u64>,
    polled: AtomicBool,
    /// The value of `wake` for which a request for updates waits.
    waits: AtomicU64,
    ids: AtomicU64,
}

fn usual_tokens() -> IndexMap<String, Token> {
    let token = |mint: &str, name: &str, decimals, price, minimum: &str| Token {
        mint: Some(mint.into()),
        name: Some(name.into()),
        decimals,
        price: Some(price),
        playable: true,
        minimum: Some(minimum.into()),
        verified: true,
        ..Token::default()
    };
    // These mints are in the registry of the bot. The oracle takes no games with the last two.
    let other =
        |mint: &str, name: &str, decimals, price| Token { playable: false, ..token(mint, name, decimals, price, "1") };
    [
        ("SOL", token("So11111111111111111111111111111111111111112", "Wrapped SOL", 9, 150.0, "0.001")),
        ("USDC", token("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USD Coin", 6, 1.0, "0.1")),
        ("TIMBA", token("F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump", "Timba", 6, 0.002, "100")),
        ("USDT", other("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDT", 6, 1.0)),
        ("MAGAIBA", other("A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4", "Magaiba", 8, 0.05)),
    ]
    .into_iter()
    .map(|(ticker, token)| (ticker.to_owned(), token))
    .collect()
}

/// The people of most scenarios. A scenario changes only what it needs.
fn usual_cast() -> Cast {
    let user = |key: &str, id, first_name: &str, username: Option<&str>, sol: &str, tokens: &[(&str, &str)]| {
        let user = User {
            key: key.into(),
            id,
            first_name: first_name.into(),
            username: username.map(str::to_owned),
            sol: Some(sol.into()),
            tokens: tokens.iter().map(|(ticker, amount)| ((*ticker).to_owned(), (*amount).to_owned())).collect(),
            blocked: false,
        };
        (key.to_owned(), user)
    };
    let users = IndexMap::from([
        user("ana", 700_000_001, "Ana", Some("ana_parity"), "2", &[("USDC", "50"), ("TIMBA", "10000")]),
        user("beto", 700_000_002, "Beto", Some("beto_parity"), "2", &[("USDC", "50")]),
        // Has no username, so the bot has to mention this person by id.
        user("caro", 700_000_003, "Caro", None, "2", &[]),
        // Never used the bot and has no money.
        user("dino", 700_000_004, "Dino", Some("dino_parity"), "0", &[]),
        user("root", 700_000_009, "Root", Some("root_parity"), "1", &[]),
    ]);
    let club = Group {
        key: "club".into(),
        id: -1_007_000_000_001,
        title: "Parity Club".into(),
        username: None,
        owner: "ana".into(),
        admins: vec!["ana".into()],
        members: ["beto", "caro", "dino", "root"].map(str::to_owned).to_vec(),
        left: false,
    };
    Cast { users, groups: IndexMap::from([("club".to_owned(), club)]) }
}

pub fn cast(scenario: &Scenario) -> Cast {
    let mut cast = usual_cast();
    for (key, patch) in &scenario.users {
        let next = 700_000_100 + i64::try_from(cast.users.len()).unwrap_or(0);
        let user = cast.users.entry(key.clone()).or_insert_with(|| User {
            key: key.clone(),
            id: next,
            first_name: key.clone(),
            ..User::default()
        });
        patch.apply(user);
    }
    for (key, group) in &scenario.groups {
        let next = -1_007_000_000_100 - i64::try_from(cast.groups.len()).unwrap_or(0);
        let mut group = group.clone();
        group.key.clone_from(key);
        if group.id == 0 {
            group.id = next;
        }
        if group.title.is_empty() {
            group.title.clone_from(key);
        }
        cast.groups.insert(key.clone(), group);
    }
    cast
}

fn listings(scenario: &Scenario) -> Result<IndexMap<String, (Token, Listing)>> {
    let mut tokens = usual_tokens();
    tokens.extend(scenario.tokens.clone());
    tokens
        .into_iter()
        .map(|(ticker, token)| {
            let mint = match &token.mint {
                Some(mint) => Address::parse(mint).with_context(|| format!("mint of {ticker}"))?,
                None => address_of(&made_up_key(&format!("mint {ticker}"))),
            };
            let listing = Listing {
                ticker: ticker.clone(),
                name: token.name.clone().unwrap_or_else(|| format!("{ticker} Coin")),
                mint,
                decimals: token.decimals,
                price: token.price,
                verified: token.verified,
                listed: !token.unlisted,
            };
            Ok((ticker, (token, listing)))
        })
        .collect()
}

impl World {
    pub fn create(scenario: &Scenario, directory: &Path, container: &str) -> Result<Self> {
        let clock = Clock::create(&directory.join("mount/clock"))?;
        let version = ContractVersion::parse_env(Some(&scenario.contract), "contract")
            .map_err(|error| anyhow::anyhow!("{error}"))?;
        let operator = made_up_key("operator");
        let mut oracle = Oracle::new(operator.clone(), version);
        let mut ledger = Ledger::new(version, clock.now_ms())?;
        let mut market = Market::default();
        let mut names = IndexMap::new();
        let mut name = |address: &Address, text: String| {
            names.insert(address.to_base58(), text);
        };
        let operator = address_of(&operator);
        ledger.put_oracle(&oracle.settings);
        ledger.put_wallet(operator, units(&scenario.operator.sol, 9)?);
        ledger.put_wallet(address_of(&made_up_key("exchange treasury")), TREASURY_LAMPORTS);
        name(&operator, "operator".into());
        // Fixed in the code of the bot.
        for (address, text) in [(REFERRAL_ACCOUNT, "jupiter referral"), (BUILD_FEE_ACCOUNT, "swap fee account")] {
            name(&Address::parse(address).with_context(|| format!("address of {text}"))?, text.into());
        }
        name(&PROGRAM_ID, "timba program".into());
        name(&address_of(&made_up_key("outside wallet")), "outside wallet".into());

        for (ticker, (token, listing)) in listings(scenario)? {
            let spec = MintSpec {
                decimals: token.decimals,
                token_2022: token.token_2022,
                transfer_fee_bps: token.transfer_fee_bps,
                non_transferable: token.non_transferable,
                permanent_delegate: token.permanent_delegate,
                transfer_hook: token.transfer_hook,
                metadata: (token.token_2022 && !token.nameless).then(|| (listing.name.clone(), ticker.clone())),
            };
            ledger.put_mint(listing.mint, &spec);
            if !token.token_2022 && !token.nameless {
                ledger.put_metadata(&listing.mint, &listing.name, &ticker)?;
            }
            if token.playable {
                let minimum = token.minimum.as_deref().map_or(Ok(1), |text| units(text, token.decimals))?;
                ledger.put_game_token(&listing.mint, minimum, true)?;
                oracle.set_policy(TokenPolicy { mint: listing.mint, enabled: true, minimum });
            }
            name(&listing.mint, format!("{ticker} mint"));
            let vault = find_game_vault_pda(&listing.mint, &PROGRAM_ID);
            name(&vault, format!("{ticker} vault"));
            market.listings.insert(ticker, listing);
        }
        let cast = cast(scenario);
        let mut holdings = vec![(operator, &scenario.operator.tokens)];
        for user in cast.users.values() {
            let wallet = address_of(&wallet_key(user.id)?);
            name(&wallet, format!("{}'s wallet", user.key));
            let lamports = user.sol.as_deref().map_or(Ok(0), |sol| units(sol, 9))?;
            if lamports > 0 {
                ledger.put_wallet(wallet, lamports);
            }
            holdings.push((wallet, &user.tokens));
        }
        for (wallet, tokens) in holdings {
            for (ticker, amount) in tokens {
                let listing = market.listings.get(ticker).with_context(|| format!("unknown token {ticker}"))?;
                ledger.put_tokens(&wallet, &listing.mint, units(amount, listing.decimals)?)?;
            }
        }
        // Token accounts get the name of their owner.
        let owners: Vec<(Address, String)> =
            names.iter().filter_map(|(text, name)| Some((Address::parse(text).ok()?, name.clone()))).collect();
        for listing in market.listings.values() {
            let program = ledger.accounts.get(&listing.mint).map(|account| account.owner).context("mint")?;
            for (owner, owner_name) in &owners {
                let account = timba_protocol::address::find_associated_token_address(owner, &listing.mint, &program);
                let owner_name = owner_name.trim_end_matches(" wallet");
                names.insert(account.to_base58(), format!("{owner_name} {} account", listing.ticker));
            }
        }
        let evm =
            scenario.evm.as_ref().map(|settings| fakes::evm::chain(settings, &cast, clock.now_secs())).transpose()?;
        if let Some(evm) = &evm {
            names.extend(fakes::evm::names(evm, &cast)?);
        }
        Ok(Self {
            recorder: Recorder::create(&directory.join("events.jsonl"))?,
            clock,
            faults: Faults::default(),
            telegram: Mutex::new(Telegram::new(cast)),
            chain: Mutex::new(Chain::new(ledger)),
            market: Mutex::new(market),
            oracle: Mutex::new(oracle),
            fixedfloat: Mutex::default(),
            evm: evm.map(Mutex::new),
            names,
            container: container.to_owned(),
            wake: watch::Sender::new(0),
            polled: AtomicBool::new(false),
            waits: AtomicU64::new(u64::MAX),
            ids: AtomicU64::new(1),
        })
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.wake.subscribe()
    }

    /// Makes the bot look at its queue and its timers.
    pub fn wake(&self) {
        self.wake.send_modify(|count| *count += 1);
    }

    /// True once: for the first request for updates.
    pub fn first_poll(&self) -> bool {
        !self.polled.swap(true, Ordering::SeqCst)
    }

    /// A request for updates that saw this value of `wake` waits now.
    pub fn poll_waits(&self, seen: u64) {
        self.waits.store(seen, Ordering::SeqCst);
    }

    /// Whether the bot asked for updates again after the last `wake`.
    pub fn is_polled(&self) -> bool {
        self.waits.load(Ordering::SeqCst) == *self.wake.borrow()
    }

    pub fn was_polled(&self) -> bool {
        self.polled.load(Ordering::SeqCst)
    }

    pub fn expect_new_poll(&self) {
        self.polled.store(false, Ordering::SeqCst);
    }

    pub fn next_id(&self, prefix: &str) -> String {
        format!("{prefix}-{}", self.ids.fetch_add(1, Ordering::SeqCst))
    }

    pub async fn kill_bot(&self) -> Result<()> {
        bot::kill(&self.container).await
    }
}
