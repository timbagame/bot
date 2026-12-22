//! Settings from the environment, read once at startup.
//!
//! The wallet reads its own keys and fee settings, see `crate::wallet`.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use timba_protocol::contracts::ContractVersion;
use timba_runtime::env::js_trim;
use timba_runtime::secrets::read_protected_secret;
use timba_runtime::warn;

use crate::telegram::api::OFFICIAL_API_ROOT;
use crate::wrapped::TELEGRAM_KEY;

/// Who runs the bot. `BOT_ADMIN_TELEGRAM_IDS` adds more admins, but only these see the finances.
pub const FINANCE_ADMINS: &[u64] = &[5_162_530];

const TIMBA_MINT: &str = "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump";

/// Hosts the bot calls. Only tests change the ones without an environment setting.
#[derive(Debug, Clone)]
pub struct Hosts {
    pub jupiter: String,
    pub gecko_terminal: String,
    pub dexscreener: String,
    pub fixedfloat: String,
    pub public_solana: String,
}

impl Default for Hosts {
    fn default() -> Self {
        Self {
            jupiter: "https://api.jup.ag".into(),
            gecko_terminal: "https://api.geckoterminal.com".into(),
            dexscreener: "https://api.dexscreener.com".into(),
            fixedfloat: "https://ff.io".into(),
            public_solana: "https://api.mainnet-beta.solana.com".into(),
        }
    }
}

/// All settings. It holds secrets, so it has no `Debug`.
pub struct Config {
    pub telegram_root: String,
    pub telegram_token: String,
    /// Older messages and presses are ignored.
    pub max_message_age: Duration,
    pub max_callback_age: Duration,
    /// Admins of the bot, who can use the admin commands.
    pub admins: BTreeSet<u64>,

    /// `SOLANA_NETWORK`: one URL, several with commas, or a JSON list.
    pub solana_endpoints: Option<String>,
    pub solana_websocket: Option<String>,
    /// `RPC_URL`, which only decides the network that links to Solscan name.
    pub explorer_endpoint: Option<String>,
    pub contract_version: ContractVersion,
    pub default_token: DefaultToken,

    pub oracle_url: String,
    pub oracle_token: Option<String>,
    pub jupiter_key: Option<String>,
    pub price_url: String,
    pub prices_enabled: bool,

    /// Directory of the SQLite files.
    pub database_dir: PathBuf,
    pub internal_port: u16,
    pub evm_file: Option<PathBuf>,
    pub lightning: Option<Lightning>,
    /// Database of the Lightning deposits, a path for [`Config::database`].
    pub lightning_database: String,
    pub wrapped: Wrapped,
    pub fee_sweep: FeeSweep,
    pub limits: Limits,
    /// Log every step of game message updates.
    pub debug: bool,
    pub hosts: Hosts,
}

/// The token of games and swaps that name none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefaultToken {
    pub mint: String,
    pub ticker: String,
}

/// Lightning deposits through FixedFloat.
#[derive(Clone, PartialEq, Eq)]
pub struct Lightning {
    pub key: String,
    /// It also signs the amounts of stored orders, so a new one makes old orders unreadable.
    pub secret: String,
    pub refcode: String,
}

/// The Timba Wrapped mini app, whose server shares a key with the bot.
#[derive(Clone, PartialEq, Eq)]
pub struct Wrapped {
    /// Without a key, every request of the mini app is refused.
    pub share_key: Option<String>,
    pub origin: Option<String>,
    /// Checks who opened the mini app. Only tests use another key than Telegram's.
    pub telegram_key: [u8; 32],
}

/// Turning the operator's fee tokens into SOL.
#[derive(Debug, Clone, PartialEq)]
pub struct FeeSweep {
    pub enabled: bool,
    pub interval: Duration,
    /// Sweep when the operator has less SOL than this many dollars.
    pub threshold_usd: f64,
    pub price_max_age: Duration,
    /// Prices that differ by a larger part than this are not trusted.
    pub price_max_drift: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Limits {
    pub username_cache: Duration,
    /// The time between two searches for new tokens in one wallet.
    pub token_discovery: Duration,
    /// The time between two logs about the same missing mint.
    pub missing_mint_log: Duration,
    /// Wallet refreshes of one user: this many calls in this time.
    pub wallet_calls: usize,
    pub wallet_window: Duration,
    pub active_games: usize,
    /// New games of one user: this many in this time.
    pub new_games: usize,
    pub new_games_window: Duration,
    /// Joins within this time become one update of the game message.
    pub game_message_delay: Duration,
    pub price_cache: Duration,
    pub price_timeout: Duration,
    /// Lamports a wallet needs before Jupiter may build a swap that pays its own fee.
    pub swap_min_lamports: u64,
    /// Jupiter pays the fee of swaps from this many dollars.
    pub gasless_min_usd: f64,
    /// Lamports that "Max" leaves in the wallet at most.
    pub sol_max_buffer: u64,
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        Self::read(|key| std::env::var(key).ok())
    }

    fn read(variable: impl Fn(&str) -> Option<String>) -> anyhow::Result<Self> {
        let env = Env(&variable);
        let either = |name: &str| env.duration("MAX_UPDATE_AGE_SEC").or_else(|| env.duration(name));
        let whole = |key: &str, default: u64| env.at_least_one(key, default as f64) as u64;
        let millis = |key: &str, default: u64| Duration::from_secs_f64(env.positive(key, default as f64) / 1000.0);
        Ok(Self {
            telegram_root: env.text("TELEGRAM_API_ROOT").unwrap_or_else(|| OFFICIAL_API_ROOT.into()),
            telegram_token: env.text("TELEGRAM_TOKEN").ok_or_else(|| anyhow::anyhow!("TELEGRAM_TOKEN is required"))?,
            max_message_age: either("MAX_MESSAGE_AGE_SEC").unwrap_or(Duration::from_secs(60)),
            max_callback_age: either("MAX_CALLBACK_AGE_SEC").unwrap_or(Duration::from_secs(24 * 60 * 60)),
            admins: env.admins(),
            solana_endpoints: env.text("SOLANA_NETWORK"),
            solana_websocket: env.text("SOLANA_WS_ENDPOINT"),
            explorer_endpoint: env.text("RPC_URL"),
            contract_version: ContractVersion::parse_env(env.text("CONTRACT_VERSION").as_deref(), "CONTRACT_VERSION")
                .map_err(anyhow::Error::msg)?,
            default_token: env.default_token(),
            oracle_url: env.text("ORACLE_API_URL").unwrap_or_else(|| "http://localhost:3001".into()),
            oracle_token: env.secret("ORACLE_API_TOKEN", "Oracle API token file")?,
            jupiter_key: env.text("JUPITER_API_KEY"),
            price_url: env.text("JUPITER_PRICE_URL").unwrap_or_else(|| "https://api.jup.ag/price/v3".into()),
            prices_enabled: !env.is("PRICES_ENABLED", "false"),
            database_dir: env.text("BOT_DB_DIR").map_or_else(|| PathBuf::from("."), PathBuf::from),
            internal_port: env.port()?,
            evm_file: env.text("EVM_BOT_CONFIG_FILE").map(PathBuf::from),
            lightning: env.lightning()?,
            lightning_database: env.text("FIXEDFLOAT_DATABASE_FILE").unwrap_or_else(|| "lightning.sqlite".into()),
            wrapped: env.wrapped(),
            fee_sweep: FeeSweep {
                enabled: variable("ENABLE_FEE_SWEEPER").is_none()
                    || env.is("ENABLE_FEE_SWEEPER", "true")
                    || env.is("ENABLE_FEE_SWEEPER", "1"),
                interval: millis("FEE_SWEEP_INTERVAL_MS", 60 * 60_000),
                threshold_usd: env.positive("FEE_SWEEP_SOL_USD_THRESHOLD", 15.0),
                price_max_age: millis("FEE_SWEEP_SOL_PRICE_MAX_AGE_MS", 60_000),
                price_max_drift: env.not_negative("FEE_SWEEP_SOL_PRICE_MAX_DRIFT_RATIO", 0.2),
            },
            limits: Limits {
                username_cache: millis("TELEGRAM_USERNAME_CACHE_TTL_MS", 5 * 60_000),
                token_discovery: millis("TOKEN_DISCOVERY_COOLDOWN_MS", 2 * 60_000),
                missing_mint_log: millis("TOKEN_MINT_NOT_FOUND_LOG_COOLDOWN_MS", 5 * 60_000),
                wallet_calls: whole("USER_WALLET_RPC_MAX_CALLS", 6) as usize,
                wallet_window: millis("USER_WALLET_RPC_WINDOW_MS", 30_000),
                active_games: whole("MAX_ACTIVE_GAMES_PER_CREATOR", 20) as usize,
                new_games: whole("MAX_GAMES_PER_CREATOR_WINDOW", 10) as usize,
                new_games_window: millis("GAME_CREATION_RATE_LIMIT_WINDOW_MS", 60_000),
                game_message_delay: millis("GAME_MESSAGE_UPDATE_DEBOUNCE_MS", 5_000),
                price_cache: millis("PRICES_CACHE_TTL_MS", 60_000),
                price_timeout: millis("PRICES_TIMEOUT_MS", 3_000),
                swap_min_lamports: whole("JUPITER_MIN_SOL_BALANCE_LAMPORTS", 10_000_000),
                gasless_min_usd: env.positive("JUPITER_GASLESS_MIN_TRADE_USD", 10.0),
                sol_max_buffer: whole("USER_SOL_MAX_BUFFER_LAMPORTS", 500_000),
            },
            debug: env.is("TIMBA_DEBUG", "true"),
            hosts: Hosts::default(),
        })
    }

    /// Path of one database, in `BOT_DB_DIR` unless it is absolute.
    pub fn database(&self, name: &str) -> PathBuf {
        self.database_dir.join(Path::new(name))
    }

    /// The settings without any environment, for tests.
    #[cfg(test)]
    pub fn for_tests() -> Self {
        let token = |key: &str| (key == "TELEGRAM_TOKEN").then(|| "1:test".to_string());
        Self::read(token).expect("the defaults are valid")
    }
}

/// The port of the internal API, for the health probe, which needs no other setting.
pub fn internal_port() -> anyhow::Result<u16> {
    Env(&|key: &str| std::env::var(key).ok()).port()
}

/// A secret from the file named by `<key>_FILE`, or from `<key>` for development.
pub fn secret(key: &str, label: &str) -> anyhow::Result<Option<String>> {
    Env(&|key: &str| std::env::var(key).ok()).secret(key, label)
}

struct Env<'a>(&'a dyn Fn(&str) -> Option<String>);

impl Env<'_> {
    /// A trimmed setting. An empty one counts as missing.
    fn text(&self, key: &str) -> Option<String> {
        (self.0)(key).map(|value| js_trim(&value).to_string()).filter(|value| !value.is_empty())
    }

    /// Whether a setting has this value, in any case.
    fn is(&self, key: &str, value: &str) -> bool {
        self.text(key).is_some_and(|text| text.eq_ignore_ascii_case(value))
    }

    /// A number above 0, or the default with a warning.
    fn positive(&self, key: &str, default: f64) -> f64 {
        let Some(number) = self.number(key, default) else { return default };
        if number <= 0.0 {
            warn!("[Config] {key} must be > 0. Received {number}, using {default}.");
            return default;
        }
        number
    }

    /// A whole number of at least 1. Decimals are cut off.
    fn at_least_one(&self, key: &str, default: f64) -> f64 {
        let number = self.positive(key, default).floor();
        if number < 1.0 {
            warn!("[Config] {key} must be at least 1, using {default}.");
            return default;
        }
        number
    }

    fn not_negative(&self, key: &str, default: f64) -> f64 {
        let Some(number) = self.number(key, default) else { return default };
        if number < 0.0 {
            warn!("[Config] {key} must be >= 0. Received {number}, using 0.");
        }
        number.max(0.0)
    }

    fn number(&self, key: &str, default: f64) -> Option<f64> {
        let text = (self.0)(key)?;
        let number = js_number(&text);
        if number.is_none() {
            warn!("[Config] {key} must be a number. Received '{text}', using {default}.");
        }
        number
    }

    /// Seconds above 0. Anything else counts as missing, without a warning.
    fn duration(&self, key: &str) -> Option<Duration> {
        let seconds = js_number(&self.text(key)?).filter(|seconds| *seconds > 0.0)?;
        Duration::try_from_secs_f64(seconds).ok()
    }

    fn port(&self) -> anyhow::Result<u16> {
        self.text("BOT_INTERNAL_PORT").map_or(Ok(3002), |value| {
            value.parse().map_err(|_| anyhow::anyhow!("BOT_INTERNAL_PORT must be a port number, not {value}"))
        })
    }

    fn secret(&self, key: &str, label: &str) -> anyhow::Result<Option<String>> {
        match self.text(&format!("{key}_FILE")) {
            Some(file) => read_protected_secret(&file, label).map(Some).map_err(anyhow::Error::msg),
            None => Ok(self.text(key)),
        }
    }

    fn admins(&self) -> BTreeSet<u64> {
        let configured = self.text("BOT_ADMIN_TELEGRAM_IDS").unwrap_or_default();
        let configured = configured.split(',').filter_map(|id| {
            let id = js_trim(id);
            id.bytes().all(|byte| byte.is_ascii_digit()).then(|| id.parse().ok())?
        });
        FINANCE_ADMINS.iter().copied().chain(configured).collect()
    }

    fn default_token(&self) -> DefaultToken {
        match self.text("DEFAULT_TOKEN_MINT") {
            Some(mint) => {
                DefaultToken { mint, ticker: self.text("DEFAULT_TOKEN_TICKER").unwrap_or_else(|| "TOKEN".into()) }
            }
            None => DefaultToken { mint: TIMBA_MINT.into(), ticker: "TIMBA".into() },
        }
    }

    fn lightning(&self) -> anyhow::Result<Option<Lightning>> {
        if self.text("FIXEDFLOAT_ENABLED").as_deref() != Some("true") {
            return Ok(None);
        }
        let required = |key: &str| {
            let secret = self.secret(key, key)?;
            secret.ok_or_else(|| anyhow::anyhow!("FixedFloat credentials are required when enabled"))
        };
        let (key, secret) = (required("FIXEDFLOAT_API_KEY")?, required("FIXEDFLOAT_API_SECRET")?);
        let refcode = self.text("FIXEDFLOAT_REFCODE").filter(|code| {
            code.len() <= 64 && code.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        });
        let refcode = refcode
            .ok_or_else(|| anyhow::anyhow!("FIXEDFLOAT_REFCODE is required when Lightning deposits are enabled"))?;
        Ok(Some(Lightning { key, secret, refcode }))
    }

    /// A broken setting turns the mini app off, but the bot still starts.
    fn wrapped(&self) -> Wrapped {
        let share_key = self.secret("WRAPPED_SHARE_KEY", "Wrapped share key file").unwrap_or_else(|error| {
            warn!("[Config] Timba Wrapped is off: {error}");
            None
        });
        let is_key =
            |key: &String| key.len() == 64 && key.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
        let is_origin = |origin: &String| {
            origin.strip_prefix("https://").is_some_and(|host| {
                !host.is_empty() && host.bytes().all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(&byte))
            })
        };
        Wrapped {
            share_key: share_key.filter(is_key),
            origin: self.text("WRAPPED_ORIGIN").filter(is_origin),
            telegram_key: TELEGRAM_KEY,
        }
    }
}

/// `Number(text)` in JavaScript, when that is a finite number.
fn js_number(text: &str) -> Option<f64> {
    let text = js_trim(text);
    let radix = |prefixes: [&str; 2], radix| {
        let digits = prefixes.iter().find_map(|prefix| text.strip_prefix(prefix))?;
        // A sign after the prefix is not a number.
        digits.bytes().all(|byte| byte.is_ascii_alphanumeric()).then(|| u64::from_str_radix(digits, radix).ok())?
    };
    if text.is_empty() {
        return Some(0.0);
    }
    if let Some(number) = radix(["0x", "0X"], 16).or_else(|| radix(["0b", "0B"], 2)).or_else(|| radix(["0o", "0O"], 8))
    {
        return Some(number as f64);
    }
    // Rust also reads names such as `inf`, which JavaScript does not.
    text.parse().ok().filter(|number: &f64| number.is_finite())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn read(settings: &[(&str, &str)]) -> anyhow::Result<Config> {
        let settings: Vec<_> = settings.iter().map(|(key, value)| (key.to_string(), value.to_string())).collect();
        Config::read(move |key| {
            let mut settings = settings.iter().filter(|(name, _)| name == key).map(|(_, value)| value.clone());
            settings.next().or_else(|| (key == "TELEGRAM_TOKEN").then(|| "1:test".to_string()))
        })
    }

    fn error(settings: &[(&str, &str)]) -> String {
        read(settings).err().map(|error| error.to_string()).unwrap_or_default()
    }

    #[test]
    fn everything_but_the_token_has_a_default() {
        let config = read(&[]).unwrap();
        assert_eq!(config.telegram_root, "https://api.telegram.org");
        assert_eq!((config.max_message_age.as_secs(), config.max_callback_age.as_secs()), (60, 86_400));
        assert_eq!(config.admins, BTreeSet::from([5_162_530]));
        assert_eq!((config.solana_endpoints, config.solana_websocket, config.explorer_endpoint), (None, None, None));
        assert_eq!(config.contract_version, ContractVersion::V0_2_0);
        assert_eq!(config.default_token, DefaultToken { mint: TIMBA_MINT.into(), ticker: "TIMBA".into() });
        assert_eq!((config.oracle_url.as_str(), config.oracle_token), ("http://localhost:3001", None));
        assert_eq!((config.price_url.as_str(), config.jupiter_key), ("https://api.jup.ag/price/v3", None));
        assert!(config.prices_enabled && !config.debug);
        assert_eq!((config.database_dir, config.internal_port), (PathBuf::from("."), 3002));
        assert!(config.evm_file.is_none() && config.lightning.is_none() && config.wrapped.share_key.is_none());
        assert_eq!(config.lightning_database, "lightning.sqlite");
        let sweep = FeeSweep {
            enabled: true,
            interval: Duration::from_secs(3600),
            threshold_usd: 15.0,
            price_max_age: Duration::from_secs(60),
            price_max_drift: 0.2,
        };
        assert_eq!(config.fee_sweep, sweep);
        let limits = Limits {
            username_cache: Duration::from_secs(300),
            token_discovery: Duration::from_secs(120),
            missing_mint_log: Duration::from_secs(300),
            wallet_calls: 6,
            wallet_window: Duration::from_secs(30),
            active_games: 20,
            new_games: 10,
            new_games_window: Duration::from_secs(60),
            game_message_delay: Duration::from_secs(5),
            price_cache: Duration::from_secs(60),
            price_timeout: Duration::from_secs(3),
            swap_min_lamports: 10_000_000,
            gasless_min_usd: 10.0,
            sol_max_buffer: 500_000,
        };
        assert_eq!(config.limits, limits);
        assert_eq!(error(&[("TELEGRAM_TOKEN", " ")]), "TELEGRAM_TOKEN is required");
    }

    #[test]
    fn settings_replace_the_defaults() {
        let config = read(&[
            ("TELEGRAM_TOKEN", " 2:x\n"),
            ("TELEGRAM_API_ROOT", "http://telegram:8081"),
            ("BOT_ADMIN_TELEGRAM_IDS", " 7, x,, -1,+2, 8 ,99999999999999999999999"),
            ("SOLANA_NETWORK", "https://a,https://b"),
            ("CONTRACT_VERSION", "0.3.0"),
            ("DEFAULT_TOKEN_MINT", "mint"),
            ("BOT_DB_DIR", "/data"),
            ("PRICES_ENABLED", "FALSE"),
            ("TIMBA_DEBUG", "True"),
            ("EVM_BOT_CONFIG_FILE", "/evm.json"),
            ("GAME_MESSAGE_UPDATE_DEBOUNCE_MS", "250.5"),
            ("USER_WALLET_RPC_MAX_CALLS", "2.9"),
            ("JUPITER_GASLESS_MIN_TRADE_USD", "0.5"),
        ])
        .unwrap();
        assert_eq!((config.telegram_token.as_str(), config.telegram_root.as_str()), ("2:x", "http://telegram:8081"));
        assert_eq!(config.admins, BTreeSet::from([7, 8, 5_162_530]));
        assert_eq!(config.solana_endpoints.as_deref(), Some("https://a,https://b"));
        assert_eq!(config.contract_version, ContractVersion::V0_3_0);
        assert_eq!(config.default_token, DefaultToken { mint: "mint".into(), ticker: "TOKEN".into() });
        assert_eq!(config.database("games.sqlite"), PathBuf::from("/data/games.sqlite"));
        assert_eq!(config.database("/app/x.sqlite"), PathBuf::from("/app/x.sqlite"));
        assert!(!config.prices_enabled && config.debug);
        assert_eq!(config.evm_file, Some(PathBuf::from("/evm.json")));
        assert_eq!(config.limits.game_message_delay, Duration::from_micros(250_500));
        assert_eq!((config.limits.wallet_calls, config.limits.gasless_min_usd), (2, 0.5));
        let ticker =
            read(&[("DEFAULT_TOKEN_MINT", "mint"), ("DEFAULT_TOKEN_TICKER", "ABC")]).unwrap().default_token.ticker;
        assert_eq!(ticker, "ABC");
        assert!(error(&[("CONTRACT_VERSION", "9")]).contains("CONTRACT_VERSION must be one of"));
    }

    #[test]
    fn bad_numbers_fall_back() {
        let sweep = |key: &str, value: &str| read(&[(key, value)]).unwrap().fee_sweep;
        for bad in ["", "0", "-5", "ten", "1_000", "Infinity", "NaN"] {
            assert_eq!(sweep("FEE_SWEEP_SOL_USD_THRESHOLD", bad).threshold_usd, 15.0, "{bad:?}");
            assert_eq!(sweep("FEE_SWEEP_INTERVAL_MS", bad).interval, Duration::from_secs(3600), "{bad:?}");
            assert_eq!(read(&[("MAX_ACTIVE_GAMES_PER_CREATOR", bad)]).unwrap().limits.active_games, 20, "{bad:?}");
        }
        assert_eq!(read(&[("MAX_ACTIVE_GAMES_PER_CREATOR", "0.5")]).unwrap().limits.active_games, 20);
        assert_eq!(read(&[("MAX_ACTIVE_GAMES_PER_CREATOR", "1")]).unwrap().limits.active_games, 1);
        for (value, drift) in [("0", 0.0), ("-1", 0.0), ("x", 0.2), ("0.5", 0.5), ("", 0.0)] {
            assert_eq!(sweep("FEE_SWEEP_SOL_PRICE_MAX_DRIFT_RATIO", value).price_max_drift, drift, "{value:?}");
        }
        for (value, enabled) in
            [("true", true), (" TRUE ", true), ("1", true), ("false", false), ("yes", false), ("", false)]
        {
            assert_eq!(sweep("ENABLE_FEE_SWEEPER", value).enabled, enabled, "{value:?}");
        }
    }

    #[test]
    fn numbers_read_as_in_javascript() {
        for (text, number) in [
            (" 5 ", Some(5.0)),
            ("+5", Some(5.0)),
            ("5.", Some(5.0)),
            (".5", Some(0.5)),
            ("1e3", Some(1000.0)),
            ("0x1F", Some(31.0)),
            ("0b11", Some(3.0)),
            ("0O17", Some(15.0)),
            ("0x-1", None),
            ("0x+1", None),
            ("0x", None),
            ("0b2", None),
            ("", Some(0.0)),
            ("inf", None),
            ("1e999", None),
            ("5 5", None),
        ] {
            assert_eq!(js_number(text), number, "{text:?}");
        }
    }

    #[test]
    fn ages_have_one_common_override() {
        let ages = |settings: &[(&str, &str)]| {
            let config = read(settings).unwrap();
            (config.max_message_age.as_millis(), config.max_callback_age.as_millis())
        };
        assert_eq!(ages(&[("MAX_MESSAGE_AGE_SEC", "0.5")]), (500, 86_400_000));
        assert_eq!(ages(&[("MAX_CALLBACK_AGE_SEC", "5")]), (60_000, 5_000));
        assert_eq!(ages(&[("MAX_UPDATE_AGE_SEC", "9"), ("MAX_MESSAGE_AGE_SEC", "5")]), (9_000, 9_000));
        assert_eq!(ages(&[("MAX_UPDATE_AGE_SEC", "0"), ("MAX_MESSAGE_AGE_SEC", "5")]), (5_000, 86_400_000));
        assert_eq!(ages(&[("MAX_UPDATE_AGE_SEC", "1e300"), ("MAX_MESSAGE_AGE_SEC", "-5")]), (60_000, 86_400_000));
    }

    #[test]
    fn the_port_must_be_valid() {
        assert_eq!(read(&[("BOT_INTERNAL_PORT", "8080")]).unwrap().internal_port, 8080);
        for bad in ["0x10", "70000", "-1", "port"] {
            assert!(error(&[("BOT_INTERNAL_PORT", bad)]).contains(bad));
        }
        assert_eq!(internal_port().unwrap(), 3002, "tests run without this setting");
    }

    #[test]
    fn lightning_needs_all_of_its_settings() {
        let all = [
            ("FIXEDFLOAT_ENABLED", "true"),
            ("FIXEDFLOAT_API_KEY", " key "),
            ("FIXEDFLOAT_API_SECRET", "secret"),
            ("FIXEDFLOAT_REFCODE", "a_B-9"),
        ];
        let lightning = read(&all).unwrap().lightning.unwrap();
        assert!(lightning == Lightning { key: "key".into(), secret: "secret".into(), refcode: "a_B-9".into() });
        assert!(read(&all[1..]).unwrap().lightning.is_none());
        assert!(read(&[("FIXEDFLOAT_ENABLED", "TRUE")]).unwrap().lightning.is_none());
        assert_eq!(error(&all[..2]), "FixedFloat credentials are required when enabled");
        for refcode in ["", "a b", &"x".repeat(65)] {
            let settings = [all[0], all[1], all[2], ("FIXEDFLOAT_REFCODE", refcode)];
            assert_eq!(error(&settings), "FIXEDFLOAT_REFCODE is required when Lightning deposits are enabled");
        }
    }

    #[test]
    fn a_secret_file_wins_and_must_be_private() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("token");
        std::fs::write(&file, "from file\n").unwrap();
        let path = file.to_str().unwrap();
        let settings = [("ORACLE_API_TOKEN_FILE", path), ("ORACLE_API_TOKEN", "from variable")];
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(error(&settings).contains("insecure permissions"));
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(read(&settings).unwrap().oracle_token.as_deref(), Some("from file"));
        assert_eq!(read(&settings[1..]).unwrap().oracle_token.as_deref(), Some("from variable"));
        assert_eq!(secret("TIMBA_NO_SUCH_SECRET", "label").unwrap(), None);
    }

    #[test]
    fn a_broken_wrapped_setting_does_not_stop_the_bot() {
        let key = "0123456789abcdef".repeat(4);
        let wrapped = |settings: &[(&str, &str)]| read(settings).unwrap().wrapped;
        assert_eq!(wrapped(&[("WRAPPED_SHARE_KEY", &key)]).share_key, Some(key.clone()));
        for bad in [&key[1..], &key.to_uppercase(), &format!("{key}0")] {
            assert_eq!(wrapped(&[("WRAPPED_SHARE_KEY", bad)]).share_key, None);
        }
        assert_eq!(
            wrapped(&[("WRAPPED_SHARE_KEY_FILE", "/no/such/file"), ("WRAPPED_SHARE_KEY", &key)]).share_key,
            None
        );
        let origin = |origin: &str| wrapped(&[("WRAPPED_ORIGIN", origin)]).origin;
        assert_eq!(origin("https://Wrapped-1.timba.cc").as_deref(), Some("https://Wrapped-1.timba.cc"));
        for bad in ["http://timba.cc", "https://", "https://timba.cc/", "https://timba.cc:80", "timba.cc"] {
            assert_eq!(origin(bad), None, "{bad}");
        }
    }
}
