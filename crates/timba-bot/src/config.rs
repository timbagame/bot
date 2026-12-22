//! Settings from the environment, read once at startup.

use std::path::{Path, PathBuf};
use std::time::Duration;

use timba_runtime::env::{js_trim, read_env};
use timba_runtime::secrets::read_protected_secret;

use crate::telegram::api::OFFICIAL_API_ROOT;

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

pub struct Config {
    pub telegram_root: String,
    pub telegram_token: String,
    pub solana_endpoints: Option<String>,
    /// Directory of the SQLite files.
    pub database_dir: PathBuf,
    pub internal_port: u16,
    /// Older messages and presses are ignored.
    pub max_message_age: Duration,
    pub max_callback_age: Duration,
    pub hosts: Hosts,
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        let telegram_token = read_env("TELEGRAM_TOKEN").ok_or_else(|| anyhow::anyhow!("TELEGRAM_TOKEN is required"))?;
        Ok(Self {
            telegram_root: read_env("TELEGRAM_API_ROOT").unwrap_or_else(|| OFFICIAL_API_ROOT.into()),
            telegram_token,
            solana_endpoints: read_env("SOLANA_NETWORK"),
            database_dir: read_env("BOT_DB_DIR").map_or_else(|| PathBuf::from("."), PathBuf::from),
            internal_port: parse_port(read_env("BOT_INTERNAL_PORT").as_deref())?,
            max_message_age: Duration::from_secs(60),
            max_callback_age: Duration::from_secs(86_400),
            hosts: Hosts::default(),
        })
    }

    /// Path of one database, in `BOT_DB_DIR` unless it is absolute.
    pub fn database(&self, name: &str) -> PathBuf {
        self.database_dir.join(Path::new(name))
    }
}

fn parse_port(value: Option<&str>) -> anyhow::Result<u16> {
    value.map_or(Ok(3002), |value| {
        value.parse().map_err(|_| anyhow::anyhow!("BOT_INTERNAL_PORT must be a port number, not {value}"))
    })
}

/// A secret from the file named by `<key>_FILE`, or from `<key>` for development.
pub fn secret(key: &str, label: &str) -> anyhow::Result<Option<String>> {
    match read_env(&format!("{key}_FILE")) {
        Some(file) => read_protected_secret(&file, label).map(Some).map_err(anyhow::Error::msg),
        None => Ok(std::env::var(key).ok().map(|value| js_trim(&value).to_string()).filter(|value| !value.is_empty())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn port_has_a_default_and_must_be_valid() {
        assert_eq!(parse_port(None).unwrap(), 3002);
        assert_eq!(parse_port(Some("8080")).unwrap(), 8080);
        for bad in ["0x10", "70000", "-1", "port"] {
            assert!(parse_port(Some(bad)).unwrap_err().to_string().contains(bad));
        }
    }
}
