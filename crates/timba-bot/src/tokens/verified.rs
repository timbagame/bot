//! The tokens that Jupiter has verified.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;
use timba_protocol::Address;
use timba_runtime::env::js_trim;
use timba_runtime::{time, warn};
use tokio::time::Instant;

use super::registry::USDC_MINT;
use crate::http::{Http, Request};

/// The file next to the databases that keeps the list over a restart.
pub const SNAPSHOT: &str = "verified-tokens.json";
/// The list is about 5 MB.
const LIMIT: Duration = Duration::from_secs(3);
const REFRESH: Duration = Duration::from_secs(6 * 60 * 60);
const RETRY: Duration = Duration::from_secs(10 * 60);
/// While there is no list, commands wait for it.
const FIRST_RETRY: Duration = Duration::from_secs(60);

type ByTicker = BTreeMap<String, Vec<Address>>;

#[derive(Default, Deserialize)]
struct List {
    #[serde(default)]
    mints: HashSet<Address>,
    /// By [`key`]. Files of older versions do not have it.
    #[serde(default, rename = "mintsByTicker")]
    by_ticker: Option<ByTicker>,
}

#[derive(Deserialize)]
struct Entry {
    id: Address,
    /// Can be empty: then no ticker finds the token.
    symbol: String,
}

/// Where the list comes from.
pub struct Source {
    pub http: Http,
    /// Host of the Jupiter API.
    pub jupiter: String,
    /// Jupiter also answers without a key.
    pub key: Option<String>,
}

pub struct Verified {
    source: Source,
    path: PathBuf,
    list: Mutex<List>,
    /// When to ask Jupiter again. Whoever asks holds the lock, and the others wait for the answer.
    next: tokio::sync::Mutex<Option<Instant>>,
}

/// A ticker as people type it, in upper case and without the dollar sign of `$WIF`.
pub fn key(ticker: &str) -> String {
    js_trim(ticker).to_uppercase().trim_start_matches('$').into()
}

fn load(path: &Path) -> anyhow::Result<List> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

/// Replaces the file in one step, so that a stop halfway leaves the old list.
fn save(path: &Path, mints: &HashSet<Address>, by_ticker: &ByTicker) -> std::io::Result<()> {
    let mut mints: Vec<String> = mints.iter().map(Address::to_base58).collect();
    mints.sort();
    let snapshot = json!({ "savedAt": time::now_ms(), "mints": mints, "mintsByTicker": by_ticker }).to_string();
    let temporary = path.with_extension("json.tmp");
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&temporary)?;
    file.write_all(snapshot.as_bytes())?;
    std::fs::rename(temporary, path)
}

impl Verified {
    /// Starts with the list that the last run saved.
    pub fn new(source: Source, path: PathBuf) -> Self {
        let list = load(&path).unwrap_or_else(|error| {
            warn!("No saved list of verified tokens: {error}");
            List::default()
        });
        Self { source, path, list: Mutex::new(list), next: tokio::sync::Mutex::new(None) }
    }

    fn list(&self) -> MutexGuard<'_, List> {
        self.list.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn contains(&self, mint: &Address) -> bool {
        self.list().mints.contains(mint)
    }

    fn known(&self, key: &str) -> Option<Vec<Address>> {
        self.list().by_ticker.as_ref().map(|by_ticker| by_ticker.get(key).cloned().unwrap_or_default())
    }

    /// The tokens with this [`key`], or `None` without a list. Waits for the first list.
    pub async fn with_ticker(&self, key: &str) -> Option<Vec<Address>> {
        if let Some(mints) = self.known(key) {
            return Some(mints);
        }
        self.refresh().await;
        self.known(key)
    }

    /// Reads the list when it is time to, and returns the next time.
    pub async fn refresh(&self) -> Instant {
        let mut next = self.next.lock().await;
        if let Some(next) = next.filter(|next| Instant::now() < *next) {
            return next;
        }
        let pause = match self.read().await {
            Ok(()) => REFRESH,
            Err(reason) => {
                warn!("No list of verified tokens from Jupiter: {reason:.200}");
                if self.list().by_ticker.is_some() {
                    RETRY
                } else {
                    FIRST_RETRY
                }
            }
        };
        *next.insert(Instant::now() + pause)
    }

    /// Takes only a complete list, because only that one says which token has a ticker. After an
    /// error the old list stays.
    async fn read(&self) -> Result<(), String> {
        let mut request = Request::get(format!("{}/tokens/v2/tag?query=verified", self.source.jupiter), LIMIT);
        if let Some(key) = &self.source.key {
            request = request.header("x-api-key", key);
        }
        let response = self.source.http.send(request).await.map_err(|error| error.to_string())?;
        if !response.is_success() {
            return Err(format!("status {}", response.status));
        }
        let entries: Vec<Entry> = response.json().map_err(|error| error.to_string())?;
        if !entries.iter().any(|entry| entry.id == USDC_MINT && key(&entry.symbol) == "USDC") {
            return Err("the list has no USDC".into());
        }
        let symbols: HashMap<Address, String> = entries.into_iter().map(|entry| (entry.id, entry.symbol)).collect();
        let mints = symbols.keys().copied().collect();
        let mut by_ticker = ByTicker::new();
        for (mint, symbol) in symbols {
            by_ticker.entry(key(&symbol)).or_default().push(mint);
        }
        by_ticker.remove("");
        if let Err(error) = save(&self.path, &mints, &by_ticker) {
            warn!("The list of verified tokens was not saved: {error}");
        }
        *self.list() = List { mints, by_ticker: Some(by_ticker) };
        Ok(())
    }
}
