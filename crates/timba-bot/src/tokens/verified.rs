//! The mints that Jupiter has verified.

use std::collections::HashSet;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;
use timba_protocol::Address;
use timba_runtime::{time, warn};

use crate::http::{Http, Request};

/// The file next to the databases that keeps the list over a restart.
pub const SNAPSHOT: &str = "verified-tokens.json";
/// The list is about 5 MB.
const LIMIT: Duration = Duration::from_secs(3);

#[derive(Deserialize)]
struct Snapshot {
    mints: Vec<Address>,
}

#[derive(Deserialize)]
struct Entry {
    id: Address,
}

/// Where the list comes from.
pub struct Source {
    pub http: Http,
    /// Host of the Jupiter API.
    pub jupiter: String,
    /// Without a key, only the snapshot is used.
    pub key: Option<String>,
}

pub struct Verified {
    source: Source,
    path: PathBuf,
    mints: Mutex<HashSet<Address>>,
}

fn load(path: &Path) -> anyhow::Result<HashSet<Address>> {
    let snapshot: Snapshot = serde_json::from_slice(&std::fs::read(path)?)?;
    Ok(snapshot.mints.into_iter().collect())
}

/// Replaces the file in one step, so that a stop halfway leaves the old list.
fn save(path: &Path, mints: &HashSet<Address>) -> std::io::Result<()> {
    let mut mints: Vec<String> = mints.iter().map(Address::to_base58).collect();
    mints.sort();
    let snapshot = json!({ "savedAt": time::now_ms(), "mints": mints }).to_string();
    let temporary = path.with_extension("json.tmp");
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&temporary)?;
    file.write_all(snapshot.as_bytes())?;
    std::fs::rename(temporary, path)
}

impl Verified {
    /// Starts with the list that the last run saved.
    pub fn new(source: Source, path: PathBuf) -> Self {
        let mints = load(&path).unwrap_or_else(|error| {
            warn!("No saved list of verified tokens: {error}");
            HashSet::new()
        });
        Self { source, path, mints: Mutex::new(mints) }
    }

    fn mints(&self) -> MutexGuard<'_, HashSet<Address>> {
        self.mints.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn contains(&self, mint: &Address) -> bool {
        self.mints().contains(mint)
    }

    /// Reads the list again. After an error the old list stays.
    pub async fn refresh(&self) -> Result<(), String> {
        let Some(key) = &self.source.key else { return Ok(()) };
        let url = format!("{}/tokens/v2/tag?query=verified", self.source.jupiter);
        let request = Request::get(url, LIMIT).header("x-api-key", key);
        let response = self.source.http.send(request).await.map_err(|error| error.to_string())?;
        if !response.is_success() {
            return Err(format!("status {}", response.status));
        }
        let entries: Vec<Entry> = response.json().map_err(|error| error.to_string())?;
        let mints: HashSet<Address> = entries.into_iter().map(|entry| entry.id).collect();
        if mints.is_empty() {
            return Err("the list is empty".into());
        }
        if let Err(error) = save(&self.path, &mints) {
            warn!("The list of verified tokens was not saved: {error}");
        }
        *self.mints() = mints;
        Ok(())
    }
}
