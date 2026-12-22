//! Ordered RPC endpoints with failover, and the typed RPC methods.
//!
//! A read has 5 seconds and moves to the next endpoint after 1.5. A transaction goes to the
//! next endpoint only when the one before did not answer in 3 seconds or could not take it, and
//! the result says whether it can still land.

use std::collections::HashSet;
use std::net::IpAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use crate::{info, warn};
use base64::Engine;
use serde_json::{json, Value};
use timba_protocol::Address;
use tokio::sync::broadcast;
use tokio::time::Instant;

use super::budget::Budget;
use super::lookup_table::LookupTable;
use super::rpc::{
    AccountInfo, ChainPosition, HttpTransport, LatestBlockhash, OwnedTokenAccount, RpcError, RpcTransport,
    SignatureInfo, SignatureStatus, SignaturesForAddressOptions, Simulation, TransactionInfo,
    NEWEST_TRANSACTION_VERSION,
};
use super::token::TokenProgram;

/// A cluster keeps its genesis hash for its whole life.
pub const MAINNET_GENESIS_HASH: &str = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

const READ_LIMIT: Duration = Duration::from_secs(5);
const READ_ATTEMPT_LIMIT: Duration = Duration::from_millis(1_500);
/// How long an endpoint may take for a transaction, which it simulates first. A healthy one needs
/// less than a second. A blockhash can be good for only half a minute, and the next endpoint must
/// get the bytes well before its end.
const SEND_LIMIT: Duration = Duration::from_secs(3);
const FALLBACK_CHECK_LIMIT: Duration = Duration::from_secs(1);
/// For one request of a slow search or of an old transaction.
const SEARCH_LIMIT: Duration = Duration::from_secs(8);
const FALLBACK_RETRY: Duration = Duration::from_secs(5);
/// Waits before the same endpoint gets a request again that it refused for its rate limit.
const RATE_LIMIT_WAITS_MS: [u64; 4] = [500, 1_000, 2_000, 4_000];
/// Nodes refuse longer lists.
const MAX_ACCOUNTS_PER_REQUEST: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveEndpointChange {
    pub endpoint: String,
    pub index: usize,
    pub previous_endpoint: String,
    pub previous_index: usize,
}

fn unique_endpoints(endpoints: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    endpoints
        .into_iter()
        .map(|endpoint| endpoint.trim().to_string())
        .filter(|endpoint| !endpoint.is_empty() && seen.insert(endpoint.clone()))
        .collect()
}

/// The endpoints of `SOLANA_NETWORK`: a JSON array or a comma-separated list, in order and
/// without repeats.
pub fn parse_rpc_endpoint_list(value: Option<&str>) -> Result<Vec<String>, String> {
    let trimmed = match value.map(str::trim) {
        Some(v) if !v.is_empty() => v,
        _ => return Err("SOLANA_NETWORK is required".into()),
    };
    let endpoints: Vec<String> = if trimmed.starts_with('[') && trimmed.ends_with(']') {
        let items: Vec<Value> = serde_json::from_str(trimmed)
            .map_err(|e| format!("Failed to parse SOLANA_NETWORK JSON array: SyntaxError: {e}"))?;
        items
            .into_iter()
            .map(|item| match item {
                Value::String(s) => s,
                Value::Null => String::new(),
                other => other.to_string(),
            })
            .collect()
    } else {
        trimmed.split(',').map(String::from).collect()
    };
    let unique = unique_endpoints(endpoints);
    if unique.is_empty() {
        return Err("SOLANA_NETWORK resolved to an empty list".into());
    }
    Ok(unique)
}

/// The host of an RPC URL. Endpoints can carry API keys in their path or query,
/// so logs name an endpoint by its host only.
pub fn endpoint_host(endpoint: &str) -> String {
    url::Url::parse(endpoint)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_else(|| "an invalid URL".into())
}

/// Second-level labels under a country code, as in `example.co.uk`.
const SECOND_LEVEL_LABELS: &[&str] = &["ac", "co", "com", "edu", "gov", "net", "org"];

/// The provider that serves an endpoint: its registrable domain. Two URLs of one provider
/// share one backend and its history, so they are one witness. An IP address stays whole.
pub fn rpc_provider(endpoint: &str) -> String {
    let host = endpoint_host(endpoint);
    let host = host.strip_suffix('.').unwrap_or(&host);
    if host.parse::<IpAddr>().is_ok() || host.starts_with('[') {
        return host.to_string();
    }
    let labels: Vec<&str> = host.split('.').collect();
    let second_level = labels.len().checked_sub(2).and_then(|index| labels.get(index));
    let kept = if second_level.is_some_and(|label| SECOND_LEVEL_LABELS.contains(label)) { 3 } else { 2 };
    labels.get(labels.len().saturating_sub(kept)..).unwrap_or(&labels).join(".")
}

/// `getBlockTime` for a slot whose block the node has not stored yet. Callers
/// fall back to another clock, so it is not worth an error log.
const BLOCK_NOT_AVAILABLE: i64 = -32004;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Commitment {
    Confirmed,
    Finalized,
}

impl Commitment {
    fn config(self) -> Value {
        json!({ "commitment": match self { Self::Confirmed => "confirmed", Self::Finalized => "finalized" } })
    }
}

/// How a node handles a transaction it receives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Submission {
    /// Simulates it first and refuses one that fails. The node sends it up to 3 more times.
    Checked,
    /// Forwards it at once and once, for bytes that were already sent.
    Repeated,
}

impl Submission {
    fn config(self) -> Value {
        match self {
            Self::Checked => json!({
                "encoding": "base64", "maxRetries": 3, "preflightCommitment": "confirmed", "skipPreflight": false
            }),
            Self::Repeated => json!({ "encoding": "base64", "maxRetries": 0, "skipPreflight": true }),
        }
    }
}

/// A transaction that the RPC did not accept.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SendError {
    /// No node forwarded it: its simulation failed, or every endpoint limited the rate.
    #[error("{0}")]
    Refused(RpcError),
    /// A node may have forwarded it. Only the chain can tell whether it lands.
    #[error("{0}")]
    Unclear(RpcError),
}

/// The status of a signature, and the slot of the node that answered.
#[derive(Debug, Clone, PartialEq)]
pub struct StatusRead {
    pub status: Option<SignatureStatus>,
    pub slot: Option<u64>,
}

impl StatusRead {
    fn from_value(result: &Value) -> Result<Self, RpcError> {
        // A reply without the status is not an answer, so it must not read as "not found".
        let [status]: [Option<SignatureStatus>; 1] =
            serde_json::from_value(result.get("value").cloned().unwrap_or(Value::Null))
                .map_err(|e| RpcError::decode(format!("Invalid signature status: {e}")))?;
        Ok(Self { status, slot: result["context"]["slot"].as_u64() })
    }
}

/// Whether the public fallback endpoint serves the cluster of the configured ones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FallbackCheck {
    Pending,
    SameCluster,
    OtherCluster,
    Failed { retry_at: Instant },
}

/// The endpoints that can search for a transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchEndpoints {
    /// The active one.
    pub own: String,
    pub others: Vec<String>,
    /// False when the public fallback may be the only outside witness and could not be
    /// checked. The others alone cannot prove that a transaction is absent.
    pub complete: bool,
}

pub struct RpcPool {
    endpoints: Vec<String>,
    active: AtomicUsize,
    transport: Arc<dyn RpcTransport>,
    changes: broadcast::Sender<ActiveEndpointChange>,
    budget: Budget,
    fallback: Option<String>,
    fallback_check: Mutex<FallbackCheck>,
}

fn encode_base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

impl RpcPool {
    pub fn new(endpoints: &[String]) -> Result<Self, String> {
        Self::with_transport(endpoints, Arc::new(HttpTransport::from_env()))
    }

    pub fn with_transport(endpoints: &[String], transport: Arc<dyn RpcTransport>) -> Result<Self, String> {
        let endpoints = unique_endpoints(endpoints.iter().cloned());
        if endpoints.is_empty() {
            return Err("At least one RPC endpoint is required".into());
        }
        let (changes, _) = broadcast::channel(16);
        Ok(Self {
            endpoints,
            active: AtomicUsize::new(0),
            transport,
            changes,
            budget: Budget::default(),
            fallback: None,
            fallback_check: Mutex::new(FallbackCheck::Pending),
        })
    }

    /// A public mainnet endpoint for reads and searches when the configured ones fail. It is
    /// used only after the configured ones prove that they serve mainnet too.
    pub fn with_mainnet_fallback(mut self, endpoint: impl Into<String>) -> Self {
        self.fallback = Some(endpoint.into());
        self
    }

    pub fn active_endpoint(&self) -> &str {
        // Only `promote` writes the index, and only with the index of one of the endpoints.
        self.endpoint_at(self.active.load(Ordering::SeqCst))
    }

    fn endpoint_at(&self, index: usize) -> &str {
        self.endpoints.get(index).map_or("", String::as_str)
    }

    pub fn endpoints(&self) -> &[String] {
        &self.endpoints
    }

    pub fn subscribe_endpoint_changes(&self) -> broadcast::Receiver<ActiveEndpointChange> {
        self.changes.subscribe()
    }

    fn promote(&self, index: usize) {
        let previous = self.active.swap(index, Ordering::SeqCst);
        if previous == index {
            return;
        }
        let endpoint = self.endpoint_at(index).to_string();
        info!("Switched to Solana RPC {} (commitment=confirmed)", self.endpoint_label(&endpoint));
        // Fails only without subscribers.
        let _ = self.changes.send(ActiveEndpointChange {
            endpoint,
            index,
            previous_endpoint: self.endpoint_at(previous).to_string(),
            previous_index: previous,
        });
    }

    /// `endpoint N (host)`, which tells apart endpoints on the same host without
    /// logging their keys.
    pub fn endpoint_label(&self, endpoint: &str) -> String {
        let position = self.endpoints.iter().position(|candidate| candidate == endpoint);
        let host = endpoint_host(endpoint);
        match position {
            Some(index) => format!("endpoint {} ({host})", index + 1),
            None => host,
        }
    }

    /// The endpoints with their position, the active one first.
    fn endpoints_in_order(&self) -> impl Iterator<Item = (usize, &str)> {
        self.endpoints_from(self.active.load(Ordering::SeqCst))
    }

    fn endpoints_from(&self, start: usize) -> impl Iterator<Item = (usize, &str)> {
        let total = self.endpoints.len();
        (0..total).map(move |offset| (start + offset) % total).map(|index| (index, self.endpoint_at(index)))
    }

    async fn send_once(&self, endpoint: &str, method: &str, params: Value, limit: Duration) -> Result<Value, RpcError> {
        let sent = tokio::time::timeout(limit, self.transport.send(endpoint, method, params)).await;
        sent.unwrap_or_else(|_| Err(RpcError::timed_out()))
    }

    /// One request to one endpoint, which gets it again after its rate limit refused it. The limit
    /// is for each try, without the waits.
    async fn send_to(&self, endpoint: &str, method: &str, params: &Value, limit: Duration) -> Result<Value, RpcError> {
        for wait in RATE_LIMIT_WAITS_MS {
            match self.send_once(endpoint, method, params.clone(), limit).await {
                Err(error) if error.status == Some(429) => tokio::time::sleep(Duration::from_millis(wait)).await,
                result => return result,
            }
        }
        self.send_once(endpoint, method, params.clone(), limit).await
    }

    async fn read_from(
        &self,
        endpoint: &str,
        method: &str,
        params: &Value,
        limit: Duration,
    ) -> Result<Value, RpcError> {
        match tokio::time::timeout(limit, self.send_to(endpoint, method, params, limit)).await {
            Ok(result) => result,
            Err(_) => Err(RpcError::timed_out()),
        }
    }

    /// Reads with failover. Never use it for a transaction: it gives up on a slow answer.
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        let _foreground = self.budget.foreground();
        let deadline = Instant::now() + READ_LIMIT;
        let left = || deadline.saturating_duration_since(Instant::now());
        let started_at = self.active_endpoint().to_string();
        let total = self.endpoints.len();
        let mut last_error = RpcError::timed_out();
        for (attempt, (index, endpoint)) in self.endpoints_in_order().enumerate() {
            if left().is_zero() {
                break;
            }
            match self.read_from(endpoint, method, &params, left().min(READ_ATTEMPT_LIMIT)).await {
                Ok(value) => {
                    self.promote(index);
                    return Ok(value);
                }
                Err(error) if !error.is_retryable() => {
                    if error.code != Some(BLOCK_NOT_AVAILABLE) {
                        warn!("RPC call {method} rejected by {}: {error}", self.endpoint_label(endpoint));
                    }
                    return Err(error);
                }
                Err(error) => {
                    warn!(
                        "RPC call {method} failed on {} ({}/{total}): {error}",
                        self.endpoint_label(endpoint),
                        attempt + 1
                    );
                    last_error = error;
                }
            }
        }
        if !left().is_zero() {
            if let Some(fallback) = self.verified_fallback(&started_at, left().min(FALLBACK_CHECK_LIMIT)).await {
                match self.read_from(fallback, method, &params, left()).await {
                    Err(error) if error.is_retryable() => last_error = error,
                    result => return result,
                }
            }
        }
        // One endpoint that dropped a single connection gets another try.
        if !left().is_zero() {
            return self.read_from(&started_at, method, &params, left()).await;
        }
        Err(last_error)
    }

    /// Sends signed bytes, to the next endpoint when one does not take them.
    pub async fn send_transaction(&self, wire_base64: &str, submission: Submission) -> Result<String, SendError> {
        let _foreground = self.budget.foreground();
        let params = json!([wire_base64, submission.config()]);
        let total = self.endpoints.len();
        let mut maybe_forwarded = false;
        let mut last_error = RpcError::timed_out();
        for (attempt, (index, endpoint)) in self.endpoints_in_order().enumerate() {
            let error = match self.send_to(endpoint, "sendTransaction", &params, SEND_LIMIT).await {
                Ok(result) => {
                    if let Some(signature) = result.as_str() {
                        self.promote(index);
                        return Ok(signature.to_string());
                    }
                    RpcError::decode("sendTransaction returned no signature")
                }
                Err(error) => error,
            };
            let label = self.endpoint_label(endpoint);
            if error.is_preflight_failure() {
                warn!("{label} refused the transaction: {error}");
                // The network already has these bytes, or an endpoint before this one may
                // have forwarded them.
                let already_there = error.transaction_failure().is_some_and(|failure| failure.is("AlreadyProcessed"));
                return Err(if maybe_forwarded || already_there {
                    SendError::Unclear(error)
                } else {
                    SendError::Refused(error)
                });
            }
            // A provider that limits the rate did not pass the request on. A silent one may have.
            maybe_forwarded |= error.status != Some(429);
            let retryable = error.is_retryable();
            warn!("RPC call sendTransaction failed on {label} ({}/{total}): {error}", attempt + 1);
            last_error = error;
            if !retryable {
                break;
            }
        }
        Err(if maybe_forwarded { SendError::Unclear(last_error) } else { SendError::Refused(last_error) })
    }

    /// Sends an already sent transaction to every endpoint at once. Nodes drop transactions
    /// under load, so this only raises the odds that a leader sees it; failures are logged.
    pub async fn broadcast_transaction(&self, wire_base64: &str) {
        let params = json!([wire_base64, Submission::Repeated.config()]);
        let sends = self
            .endpoints
            .iter()
            .map(|endpoint| self.request_on(endpoint, "sendTransaction", params.clone(), READ_ATTEMPT_LIMIT));
        for (endpoint, result) in self.endpoints.iter().zip(futures::future::join_all(sends).await) {
            if let Err(error) = result {
                warn!("⚠️ Rebroadcast failed on {}: {error}", self.endpoint_label(endpoint));
            }
        }
    }

    /// Sends signed bytes at once to every endpoint that could search for them, and returns
    /// the first signature. An error does not mean that no node has them.
    pub async fn send_everywhere(&self, wire_base64: &str) -> Result<String, RpcError> {
        let SearchEndpoints { own, others, .. } = self.search_endpoints().await;
        let params = json!([wire_base64, Submission::Checked.config()]);
        let sends = std::iter::once(&own).chain(&others).map(|endpoint| {
            Box::pin(async {
                let sent = self.request_on(endpoint, "sendTransaction", params.clone(), SEARCH_LIMIT).await?;
                let signature = sent.as_str().map(str::to_string);
                signature.ok_or_else(|| RpcError::decode("sendTransaction returned no signature"))
            })
        });
        let (signature, _slower) = futures::future::select_ok(sends).await?;
        Ok(signature)
    }

    // -- one endpoint ---------------------------------------------------------

    /// One request to one endpoint, without failover. A rate limit pauses the host.
    pub async fn request_on(
        &self,
        endpoint: &str,
        method: &str,
        params: Value,
        limit: Duration,
    ) -> Result<Value, RpcError> {
        let _foreground = self.budget.foreground();
        self.send_noting_limits(endpoint, method, params, limit).await
    }

    /// Like [`request_on`](Self::request_on), for scans: it waits for user requests, keeps
    /// 500 ms between requests to one host, and fails while the host asks to wait.
    pub async fn background_request_on(
        &self,
        endpoint: &str,
        method: &str,
        params: Value,
        limit: Duration,
    ) -> Result<Value, RpcError> {
        let _turn = self.budget.background(endpoint).await?;
        self.send_noting_limits(endpoint, method, params, limit).await
    }

    async fn send_noting_limits(
        &self,
        endpoint: &str,
        method: &str,
        params: Value,
        limit: Duration,
    ) -> Result<Value, RpcError> {
        let result = self.send_once(endpoint, method, params, limit).await;
        if let Err(error) = &result {
            if error.is_rate_limit() {
                self.budget.note_rate_limit(endpoint, error.retry_after_ms);
            }
        }
        result
    }

    /// How long the host of an endpoint still asks callers to wait after a rate limit.
    pub fn cooldown(&self, endpoint: &str) -> Option<Duration> {
        self.budget.cooldown(endpoint)
    }

    /// The fallback endpoint, once a configured endpoint proved that it serves mainnet.
    async fn verified_fallback(&self, primary: &str, limit: Duration) -> Option<&str> {
        let fallback = self.fallback.as_deref().filter(|fallback| !self.endpoints.iter().any(|own| own == fallback))?;
        match self.check_fallback(primary, limit).await {
            FallbackCheck::SameCluster => Some(fallback),
            _ => None,
        }
    }

    async fn check_fallback(&self, primary: &str, limit: Duration) -> FallbackCheck {
        let known = *self.fallback_check.lock().unwrap_or_else(PoisonError::into_inner);
        match known {
            FallbackCheck::SameCluster | FallbackCheck::OtherCluster => return known,
            FallbackCheck::Failed { retry_at } if retry_at > Instant::now() => return known,
            FallbackCheck::Failed { .. } | FallbackCheck::Pending => {}
        }
        let failed = FallbackCheck::Failed { retry_at: Instant::now() + FALLBACK_RETRY };
        let check = if self.cooldown(primary).is_some() {
            failed
        } else {
            match self.request_on(primary, "getGenesisHash", json!([]), limit).await {
                Ok(Value::String(hash)) if hash == MAINNET_GENESIS_HASH => FallbackCheck::SameCluster,
                Ok(Value::String(_)) => FallbackCheck::OtherCluster,
                Ok(_) | Err(_) => failed,
            }
        };
        *self.fallback_check.lock().unwrap_or_else(PoisonError::into_inner) = check;
        check
    }

    /// The endpoints that can search for a transaction. Adds the public fallback when all
    /// configured endpoints belong to one provider. Endpoints of another cluster are never
    /// added, so a devnet transaction does not go to mainnet.
    pub async fn search_endpoints(&self) -> SearchEndpoints {
        let active = self.active.load(Ordering::SeqCst);
        let own = self.endpoint_at(active).to_string();
        let mut others: Vec<String> =
            self.endpoints_from(active).skip(1).map(|(_, endpoint)| endpoint.to_string()).collect();
        let provider = rpc_provider(&own);
        let alone = others.iter().all(|endpoint| rpc_provider(endpoint) == provider);
        let fallback = self.fallback.as_deref().filter(|fallback| alone && rpc_provider(fallback) != provider);
        let Some(fallback) = fallback else { return SearchEndpoints { own, others, complete: true } };
        let check = self.check_fallback(&own, READ_LIMIT).await;
        if check == FallbackCheck::SameCluster {
            others.push(fallback.to_string());
        }
        SearchEndpoints { own, others, complete: !matches!(check, FallbackCheck::Failed { .. }) }
    }

    /// The status of a signature from one endpoint, with its whole history.
    pub async fn signature_status_on(
        &self,
        endpoint: &str,
        signature: &str,
        limit: Duration,
    ) -> Result<StatusRead, RpcError> {
        let params = json!([[signature], { "searchTransactionHistory": true }]);
        StatusRead::from_value(&self.request_on(endpoint, "getSignatureStatuses", params, limit).await?)
    }

    // -- typed methods --------------------------------------------------------

    pub async fn get_account_info(&self, address: &Address) -> Result<Option<AccountInfo>, RpcError> {
        let result = self
            .request(
                "getAccountInfo",
                json!([address.to_base58(), { "commitment": "confirmed", "encoding": "base64" }]),
            )
            .await?;
        AccountInfo::from_value(result.get("value").unwrap_or(&Value::Null))
    }

    /// The accounts in the order of `addresses`, in requests of up to 100.
    pub async fn get_multiple_accounts(&self, addresses: &[Address]) -> Result<Vec<Option<AccountInfo>>, RpcError> {
        self.read_accounts(addresses, json!({ "commitment": "confirmed", "encoding": "base64" })).await
    }

    /// The same with only the first `bytes` of the data, for accounts that can be large.
    pub async fn get_account_starts(
        &self,
        addresses: &[Address],
        bytes: usize,
    ) -> Result<Vec<Option<AccountInfo>>, RpcError> {
        let slice = json!({ "offset": 0, "length": bytes });
        self.read_accounts(addresses, json!({ "commitment": "confirmed", "encoding": "base64", "dataSlice": slice }))
            .await
    }

    async fn read_accounts(&self, addresses: &[Address], config: Value) -> Result<Vec<Option<AccountInfo>>, RpcError> {
        let mut accounts = Vec::with_capacity(addresses.len());
        for chunk in addresses.chunks(MAX_ACCOUNTS_PER_REQUEST) {
            let keys: Vec<String> = chunk.iter().map(Address::to_base58).collect();
            let result = self.request("getMultipleAccounts", json!([keys, config])).await?;
            let values = result.get("value").and_then(Value::as_array).filter(|values| values.len() == chunk.len());
            let values = values.ok_or_else(|| RpcError::decode("getMultipleAccounts returned an incomplete batch"))?;
            for value in values {
                accounts.push(AccountInfo::from_value(value)?);
            }
        }
        Ok(accounts)
    }

    pub async fn get_balance(&self, address: &Address) -> Result<u64, RpcError> {
        let result = self.request("getBalance", json!([address.to_base58(), { "commitment": "confirmed" }])).await?;
        result["value"].as_u64().ok_or_else(|| RpcError::decode("getBalance returned no balance"))
    }

    pub async fn get_lookup_table(&self, address: &Address) -> Result<Option<LookupTable>, RpcError> {
        let Some(account) = self.get_account_info(address).await? else { return Ok(None) };
        LookupTable::decode(*address, &account).map(Some).map_err(|error| RpcError::decode(error.to_string()))
    }

    /// The accounts of a program whose data starts with `discriminator`.
    pub async fn get_program_accounts(
        &self,
        program: &Address,
        discriminator: &[u8],
    ) -> Result<Vec<(Address, AccountInfo)>, RpcError> {
        let filter = json!({ "memcmp": { "offset": 0, "bytes": bs58::encode(discriminator).into_string() } });
        let config = json!({
            "commitment": "confirmed", "encoding": "base64", "filters": [filter], "withContext": false
        });
        let result = self.request("getProgramAccounts", json!([program.to_base58(), config])).await?;
        let accounts = result.as_array().ok_or_else(|| RpcError::decode("getProgramAccounts returned no list"))?;
        accounts
            .iter()
            .map(|entry| {
                let address = entry["pubkey"].as_str().and_then(|address| Address::parse(address).ok());
                Ok(address.zip(AccountInfo::from_value(&entry["account"])?))
            })
            .map(|entry| entry?.ok_or_else(|| RpcError::decode("getProgramAccounts returned an invalid account")))
            .collect()
    }

    /// The token accounts of a wallet in one of the token programs.
    pub async fn get_token_accounts_by_owner(
        &self,
        owner: &Address,
        program: TokenProgram,
    ) -> Result<Vec<OwnedTokenAccount>, RpcError> {
        let config = json!({ "commitment": "confirmed", "encoding": "jsonParsed" });
        let params = json!([owner.to_base58(), { "programId": program.id().to_base58() }, config]);
        let result = self.request("getTokenAccountsByOwner", params).await?;
        let accounts = result["value"].as_array();
        let accounts = accounts.ok_or_else(|| RpcError::decode("getTokenAccountsByOwner returned no list"))?;
        Ok(accounts.iter().filter_map(OwnedTokenAccount::from_value).collect())
    }

    pub async fn get_latest_blockhash(&self) -> Result<LatestBlockhash, RpcError> {
        let result = self.request("getLatestBlockhash", json!([{ "commitment": "confirmed" }])).await?;
        let value = &result["value"];
        let blockhash = value["blockhash"]
            .as_str()
            .and_then(|b| Address::parse(b).ok())
            .ok_or_else(|| RpcError::decode("Invalid blockhash"))?;
        let last_valid_block_height =
            value["lastValidBlockHeight"].as_u64().ok_or_else(|| RpcError::decode("Invalid lastValidBlockHeight"))?;
        Ok(LatestBlockhash { blockhash, last_valid_block_height })
    }

    /// The fee in lamports of a message, or `None` when its blockhash is no longer valid.
    pub async fn get_fee_for_message(&self, message: &[u8]) -> Result<Option<u64>, RpcError> {
        let params = json!([encode_base64(message), { "commitment": "confirmed" }]);
        Ok(self.request("getFeeForMessage", params).await?["value"].as_u64())
    }

    pub async fn get_minimum_balance_for_rent_exemption(&self, bytes: usize) -> Result<u64, RpcError> {
        let result = self.request("getMinimumBalanceForRentExemption", json!([bytes])).await?;
        result.as_u64().ok_or_else(|| RpcError::decode("Invalid rent reserve"))
    }

    /// Runs a transaction without sending it. Signatures and the blockhash do not matter.
    pub async fn simulate_transaction(&self, wire_base64: &str) -> Result<Simulation, RpcError> {
        let config = json!({
            "commitment": "confirmed", "encoding": "base64", "replaceRecentBlockhash": true, "sigVerify": false
        });
        let result = self.request("simulateTransaction", json!([wire_base64, config])).await?;
        Simulation::from_value(&result["value"])
    }

    /// Like [`simulate_transaction`](Self::simulate_transaction), and returns these accounts as
    /// the transaction leaves them. Without accounts when the transaction fails.
    pub async fn simulate_accounts(
        &self,
        wire_base64: &str,
        addresses: &[Address],
    ) -> Result<(Simulation, Vec<Option<AccountInfo>>), RpcError> {
        let keys: Vec<String> = addresses.iter().map(Address::to_base58).collect();
        let config = json!({
            "commitment": "confirmed", "encoding": "base64", "replaceRecentBlockhash": true, "sigVerify": false,
            "accounts": { "encoding": "base64", "addresses": keys },
        });
        let result = self.request("simulateTransaction", json!([wire_base64, config])).await?;
        let value = &result["value"];
        let simulation = Simulation::from_value(value)?;
        if simulation.err.is_some() {
            return Ok((simulation, Vec::new()));
        }
        let accounts = value["accounts"].as_array().filter(|accounts| accounts.len() == addresses.len());
        let accounts = accounts.ok_or_else(|| RpcError::decode("simulateTransaction returned other accounts"))?;
        Ok((simulation, accounts.iter().map(AccountInfo::from_value).collect::<Result<_, _>>()?))
    }

    /// Helius `getPriorityFeeEstimate` at the "High" level, in micro-lamports per compute
    /// unit, for a transaction writing `accounts`. Other providers do not have it.
    pub async fn get_priority_fee_estimate(&self, accounts: &[Address], limit: Duration) -> Result<u64, RpcError> {
        let keys: Vec<String> = accounts.iter().map(Address::to_base58).collect();
        let params = json!([{ "accountKeys": keys, "options": { "priorityLevel": "High" } }]);
        let endpoint = self.active_endpoint().to_string();
        let result = self.request_on(&endpoint, "getPriorityFeeEstimate", params, limit).await?;
        result["priorityFeeEstimate"]
            .as_f64()
            .filter(|fee| *fee >= 0.0)
            .map(|fee| fee.ceil() as u64)
            .ok_or_else(|| RpcError::decode("getPriorityFeeEstimate returned no estimate"))
    }

    /// The priority fees, in micro-lamports per compute unit, that recent blocks accepted.
    pub async fn get_recent_prioritization_fees(&self) -> Result<Vec<u64>, RpcError> {
        let result = self.request("getRecentPrioritizationFees", json!([])).await?;
        let fees = result.as_array().ok_or_else(|| RpcError::decode("getRecentPrioritizationFees returned no list"))?;
        Ok(fees.iter().filter_map(|entry| entry["prioritizationFee"].as_u64()).collect())
    }

    /// The status of one signature. Nodes keep recent ones in memory; `history` also
    /// searches the blocks on disk, which is slower.
    pub async fn get_signature_status(&self, signature: &str, history: bool) -> Result<StatusRead, RpcError> {
        let mut params = vec![json!([signature])];
        if history {
            params.push(json!({ "searchTransactionHistory": true }));
        }
        StatusRead::from_value(&self.request("getSignatureStatuses", Value::Array(params)).await?)
    }

    pub async fn get_chain_position(&self) -> Result<ChainPosition, RpcError> {
        let result = self.request("getEpochInfo", json!([Commitment::Confirmed.config()])).await?;
        let position = result["absoluteSlot"].as_u64().zip(result["blockHeight"].as_u64());
        let (slot, block_height) = position.ok_or_else(|| RpcError::decode("Invalid epoch info"))?;
        Ok(ChainPosition { slot, block_height })
    }

    pub async fn get_block_height(&self, commitment: Commitment) -> Result<u64, RpcError> {
        let result = self.request("getBlockHeight", json!([commitment.config()])).await?;
        result.as_u64().ok_or_else(|| RpcError::decode("Invalid block height"))
    }

    pub async fn get_slot(&self) -> Result<u64, RpcError> {
        let result = self.request("getSlot", json!([Commitment::Confirmed.config()])).await?;
        result.as_u64().ok_or_else(|| RpcError::decode("Invalid slot"))
    }

    pub async fn get_block_time(&self, slot: u64) -> Result<Option<i64>, RpcError> {
        let result = self.request("getBlockTime", json!([slot])).await?;
        Ok(result.as_i64())
    }

    pub async fn get_signatures_for_address(
        &self,
        address: &Address,
        options: &SignaturesForAddressOptions,
    ) -> Result<Vec<SignatureInfo>, RpcError> {
        let mut config = serde_json::Map::new();
        if let Some(before) = &options.before {
            config.insert("before".into(), json!(before));
        }
        config.insert("commitment".into(), json!("confirmed"));
        if let Some(limit) = options.limit {
            config.insert("limit".into(), json!(limit));
        }
        if let Some(until) = &options.until {
            config.insert("until".into(), json!(until));
        }
        let result = self.request("getSignaturesForAddress", json!([address.to_base58(), config])).await?;
        serde_json::from_value(result).map_err(|e| RpcError::decode(format!("Invalid signatures response: {e}")))
    }

    pub async fn get_transaction(&self, signature: &str) -> Result<Option<TransactionInfo>, RpcError> {
        self.get_transaction_as(signature, "json").await
    }

    /// The transaction with the instructions of known programs decoded by the node.
    pub async fn get_parsed_transaction(&self, signature: &str) -> Result<Option<TransactionInfo>, RpcError> {
        self.get_transaction_as(signature, "jsonParsed").await
    }

    async fn get_transaction_as(&self, signature: &str, encoding: &str) -> Result<Option<TransactionInfo>, RpcError> {
        let config = json!({
            "commitment": "confirmed", "encoding": encoding,
            "maxSupportedTransactionVersion": NEWEST_TRANSACTION_VERSION,
        });
        Ok(TransactionInfo::from_value(self.request("getTransaction", json!([signature, config])).await?))
    }
}

#[cfg(any(test, feature = "testing"))]
pub mod testing {
    //! Scriptable in-memory transport for unit tests.

    use super::super::rpc::BoxFuture;
    use super::*;
    use std::collections::{HashMap, VecDeque};

    pub type Handler = Box<dyn Fn(&str, &str, &Value) -> Option<Result<Value, RpcError>> + Send + Sync>;

    #[derive(Default)]
    pub struct FakeTransport {
        pub calls: Mutex<Vec<(String, String, Value)>>,
        queued: Mutex<VecDeque<(String, Result<Value, RpcError>)>>,
        handlers: Mutex<Vec<Handler>>,
        delays: Mutex<HashMap<String, Duration>>,
    }

    impl FakeTransport {
        pub fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }

        /// Queues a one-shot response for the next call of `method`.
        pub fn push(&self, method: &str, response: Result<Value, RpcError>) {
            self.queued.lock().unwrap().push_back((method.to_string(), response));
        }

        /// Answers calls when nothing is queued. The newest handler goes first.
        pub fn on(
            &self,
            handler: impl Fn(&str, &str, &Value) -> Option<Result<Value, RpcError>> + Send + Sync + 'static,
        ) {
            self.handlers.lock().unwrap().insert(0, Box::new(handler));
        }

        /// Makes every answer of an endpoint take this long.
        pub fn delay(&self, endpoint: &str, time: Duration) {
            self.delays.lock().unwrap().insert(endpoint.into(), time);
        }

        pub fn calls_for(&self, method: &str) -> Vec<(String, Value)> {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, m, _)| m == method)
                .map(|(e, _, p)| (e.clone(), p.clone()))
                .collect()
        }
    }

    impl RpcTransport for FakeTransport {
        fn send<'a>(
            &'a self,
            endpoint: &'a str,
            method: &'a str,
            params: Value,
        ) -> BoxFuture<'a, Result<Value, RpcError>> {
            self.calls.lock().unwrap().push((endpoint.to_string(), method.to_string(), params.clone()));
            let queued = {
                let mut queue = self.queued.lock().unwrap();
                queue.iter().position(|(m, _)| m == method).and_then(|i| queue.remove(i)).map(|(_, r)| r)
            };
            let response =
                queued.or_else(|| self.handlers.lock().unwrap().iter().find_map(|h| h(endpoint, method, &params)));
            let delay = self.delays.lock().unwrap().get(endpoint).copied();
            Box::pin(async move {
                if let Some(delay) = delay {
                    tokio::time::sleep(delay).await;
                }
                response.unwrap_or_else(|| Err(RpcError::decode(format!("unexpected RPC call {method}"))))
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::FakeTransport;
    use super::*;

    const A: &str = "https://a.example";
    const B: &str = "https://b.example";
    const PUBLIC: &str = "https://public.example";
    const KEY: Address = Address([1; 32]);

    fn pool(endpoints: &[&str], transport: &Arc<FakeTransport>) -> RpcPool {
        let endpoints: Vec<String> = endpoints.iter().map(|endpoint| endpoint.to_string()).collect();
        RpcPool::with_transport(&endpoints, transport.clone()).unwrap()
    }

    fn rate_limited() -> RpcError {
        RpcError::http(429, "Too Many Requests", None)
    }

    fn down() -> RpcError {
        RpcError::http(503, "Service Unavailable", None)
    }

    fn preflight(err: Value) -> RpcError {
        RpcError::json_rpc(-32002, "Transaction simulation failed").with_data(json!({ "err": err, "logs": ["log"] }))
    }

    fn endpoints_of(transport: &FakeTransport, method: &str) -> Vec<String> {
        transport.calls_for(method).into_iter().map(|(endpoint, _)| endpoint).collect()
    }

    // -- endpoints ------------------------------------------------------------

    #[test]
    fn endpoints_are_logged_by_host_and_position_only() {
        // Fake keys: the point is that neither shows up.
        let transport = FakeTransport::new();
        let pool = pool(&["https://rpc.example/?api-key=fake-key-a", "https://rpc.example/fake-key-b"], &transport);
        assert_eq!(pool.endpoint_label("https://rpc.example/?api-key=fake-key-a"), "endpoint 1 (rpc.example)");
        assert_eq!(pool.endpoint_label("https://rpc.example/fake-key-b"), "endpoint 2 (rpc.example)");
        assert_eq!(pool.endpoint_label("wss://other.example/fake-key-c"), "other.example");
        assert_eq!(endpoint_host("not a url"), "an invalid URL");
        assert_eq!(endpoint_host("unix:/fake-key-d"), "an invalid URL");
    }

    #[test]
    fn parses_endpoint_lists() {
        for (value, expected) in [
            (" https://a/, https://b ,https://a/ ", vec!["https://a/", "https://b"]),
            (r#"["https://x", "", " https://y "]"#, vec!["https://x", "https://y"]),
            // Non-string items are kept as their JSON text; nulls are dropped.
            (r#"["https://x", null, 8899, {"a": 1}]"#, vec!["https://x", "8899", r#"{"a":1}"#]),
            // Only a value in brackets on both ends is JSON.
            ("https://x/]", vec!["https://x/]"]),
            ("[https://x", vec!["[https://x"]),
        ] {
            assert_eq!(parse_rpc_endpoint_list(Some(value)).unwrap(), expected, "{value}");
        }
        assert!(parse_rpc_endpoint_list(None).unwrap_err().contains("required"));
        assert!(parse_rpc_endpoint_list(Some("  ")).unwrap_err().contains("required"));
        assert!(parse_rpc_endpoint_list(Some("[nope]")).unwrap_err().contains("JSON array"));
        assert!(parse_rpc_endpoint_list(Some(" , ")).unwrap_err().contains("empty list"));
    }

    #[test]
    fn needs_at_least_one_usable_endpoint() {
        let transport = FakeTransport::new();
        for endpoints in [vec![], vec![" ".to_string()]] {
            let error = RpcPool::with_transport(&endpoints, transport.clone()).err().unwrap();
            assert_eq!(error, "At least one RPC endpoint is required");
        }
        assert_eq!(pool(&[A, B, A], &transport).endpoints(), [A, B]);
        assert!(RpcPool::new(&[A.into()]).is_ok());
    }

    #[test]
    fn one_provider_is_one_witness() {
        for (endpoint, provider) in [
            ("https://mainnet.helius-rpc.com/?api-key=x", "helius-rpc.com"),
            ("https://helius-rpc.com.", "helius-rpc.com"),
            ("https://rpc.example.co.uk", "example.co.uk"),
            ("https://co.uk", "co.uk"),
            ("http://localhost:8899", "localhost"),
            ("http://127.0.0.1:8899", "127.0.0.1"),
            ("http://[::1]:8899", "[::1]"),
        ] {
            assert_eq!(rpc_provider(endpoint), provider, "{endpoint}");
        }
    }

    // -- reads ----------------------------------------------------------------

    #[tokio::test(start_paused = true)]
    async fn fails_over_and_promotes() {
        let transport = FakeTransport::new();
        transport.on(|endpoint, _, _| Some(if endpoint == A { Err(down()) } else { Ok(json!(42)) }));
        let pool = pool(&[A, B], &transport);
        let mut changes = pool.subscribe_endpoint_changes();
        assert_eq!(pool.get_slot().await.unwrap(), 42);
        assert_eq!(pool.active_endpoint(), B);
        let change = changes.try_recv().unwrap();
        assert_eq!((change.index, change.previous_index), (1, 0));
        assert_eq!((change.endpoint.as_str(), change.previous_endpoint.as_str()), (B, A));
        // The next call starts at the promoted endpoint, which is no change.
        pool.get_slot().await.unwrap();
        assert_eq!(endpoints_of(&transport, "getSlot"), [A, B, B]);
        assert!(changes.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn refused_requests_stay_on_their_endpoint() {
        let transport = FakeTransport::new();
        transport.on(|_, _, _| Some(Err(RpcError::json_rpc(-32602, "Invalid params"))));
        let pool = pool(&[A, B], &transport);
        assert_eq!(pool.get_slot().await.unwrap_err().code, Some(-32602));
        assert_eq!(endpoints_of(&transport, "getSlot"), [A], "another node would refuse it too");
    }

    #[tokio::test(start_paused = true)]
    async fn a_rate_limited_endpoint_gets_the_request_again() {
        let transport = FakeTransport::new();
        transport.push("getSlot", Err(rate_limited()));
        transport.push("getSlot", Ok(json!(7)));
        let pool = pool(&[A, B], &transport);
        let start = Instant::now();
        assert_eq!(pool.get_slot().await.unwrap(), 7);
        assert_eq!(start.elapsed(), Duration::from_millis(500));
        assert_eq!(endpoints_of(&transport, "getSlot"), [A, A]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_endpoint_does_not_hold_a_read() {
        let transport = FakeTransport::new();
        transport.delay(A, Duration::from_secs(60));
        transport.on(|_, _, _| Some(Ok(json!(9))));
        let pool = pool(&[A, B], &transport);
        let start = Instant::now();
        assert_eq!(pool.get_slot().await.unwrap(), 9);
        assert_eq!((start.elapsed(), pool.active_endpoint()), (READ_ATTEMPT_LIMIT, B));
    }

    #[tokio::test(start_paused = true)]
    async fn a_read_ends_after_five_seconds() {
        let transport = FakeTransport::new();
        transport.on(|_, _, _| Some(Ok(json!(9))));
        let endpoints = [A, B, "https://c.example", "https://d.example", "https://e.example"];
        for endpoint in endpoints {
            transport.delay(endpoint, Duration::from_secs(60));
        }
        let start = Instant::now();
        let error = pool(&endpoints, &transport).get_slot().await.unwrap_err();
        assert_eq!((error.to_string().as_str(), start.elapsed()), ("RPC request timed out", READ_LIMIT));
        assert_eq!(endpoints_of(&transport, "getSlot"), endpoints[..4]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_single_endpoint_gets_another_try() {
        let transport = FakeTransport::new();
        transport.push("getSlot", Err(RpcError::transport("connection reset")));
        transport.push("getSlot", Ok(json!(3)));
        assert_eq!(pool(&[A], &transport).get_slot().await.unwrap(), 3);
    }

    // -- the public fallback --------------------------------------------------

    #[tokio::test(start_paused = true)]
    async fn the_public_fallback_answers_reads_of_the_same_cluster() {
        let transport = FakeTransport::new();
        transport.on(|endpoint, method, _| {
            Some(match (endpoint, method) {
                (_, "getGenesisHash") => Ok(json!(MAINNET_GENESIS_HASH)),
                (PUBLIC, _) => Ok(json!(5)),
                _ => Err(down()),
            })
        });
        let pool = pool(&[A], &transport).with_mainnet_fallback(PUBLIC);
        assert_eq!(pool.get_slot().await.unwrap(), 5);
        assert_eq!(pool.get_slot().await.unwrap(), 5);
        assert_eq!(endpoints_of(&transport, "getGenesisHash"), [A], "a cluster never changes");
        assert_eq!(pool.active_endpoint(), A, "the fallback is never promoted");
    }

    #[tokio::test(start_paused = true)]
    async fn the_own_rpc_gets_another_try_when_the_public_fallback_fails() {
        for (failure, asked) in
            [(down(), vec![A, PUBLIC, A]), (RpcError::json_rpc(-32602, "Invalid params"), vec![A, PUBLIC])]
        {
            let transport = FakeTransport::new();
            let answer = failure.clone();
            transport.on(move |endpoint, method, _| {
                Some(match (endpoint, method) {
                    (_, "getGenesisHash") => Ok(json!(MAINNET_GENESIS_HASH)),
                    (PUBLIC, _) => Err(answer.clone()),
                    _ => Err(down()),
                })
            });
            let error = pool(&[A], &transport).with_mainnet_fallback(PUBLIC).get_slot().await.unwrap_err();
            assert_eq!(
                (error, endpoints_of(&transport, "getSlot")),
                (failure, asked.into_iter().map(String::from).collect())
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_public_fallback_ends_with_the_read() {
        let transport = FakeTransport::new();
        transport.on(|endpoint, method, _| {
            Some(match (endpoint, method) {
                (_, "getGenesisHash") => Ok(json!(MAINNET_GENESIS_HASH)),
                (PUBLIC, _) => Ok(json!(5)),
                _ => Err(down()),
            })
        });
        transport.delay(PUBLIC, Duration::from_secs(60));
        let start = Instant::now();
        let error = pool(&[A], &transport).with_mainnet_fallback(PUBLIC).get_slot().await.unwrap_err();
        assert_eq!((error, start.elapsed()), (RpcError::timed_out(), READ_LIMIT));
        assert_eq!(endpoints_of(&transport, "getSlot"), [A, PUBLIC]);
    }

    #[tokio::test(start_paused = true)]
    async fn another_cluster_never_reaches_the_public_fallback() {
        let transport = FakeTransport::new();
        transport.on(|_, method, _| Some(if method == "getGenesisHash" { Ok(json!("devnet")) } else { Err(down()) }));
        let pool = pool(&[A], &transport).with_mainnet_fallback(PUBLIC);
        assert!(pool.get_slot().await.is_err());
        let search = pool.search_endpoints().await;
        assert_eq!(search, SearchEndpoints { own: A.into(), others: vec![], complete: true });
        assert!(transport.calls.lock().unwrap().iter().all(|(endpoint, _, _)| endpoint == A));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_fallback_check_is_repeated_later() {
        let transport = FakeTransport::new();
        transport.push("getGenesisHash", Err(down()));
        transport.push("getGenesisHash", Ok(json!(MAINNET_GENESIS_HASH)));
        let pool = pool(&[A], &transport).with_mainnet_fallback(PUBLIC);
        for _ in 0..2 {
            let search = pool.search_endpoints().await;
            assert_eq!(search, SearchEndpoints { own: A.into(), others: vec![], complete: false });
        }
        assert_eq!(transport.calls_for("getGenesisHash").len(), 1);
        tokio::time::advance(FALLBACK_RETRY).await;
        let search = pool.search_endpoints().await;
        assert_eq!(search, SearchEndpoints { own: A.into(), others: vec![PUBLIC.into()], complete: true });
    }

    #[tokio::test(start_paused = true)]
    async fn a_host_in_a_cooldown_is_not_asked_for_its_cluster() {
        let transport = FakeTransport::new();
        transport.push("getHealth", Err(rate_limited()));
        let pool = pool(&[A], &transport).with_mainnet_fallback(PUBLIC);
        assert!(pool.request_on(A, "getHealth", json!([]), READ_LIMIT).await.is_err());
        assert!(!pool.search_endpoints().await.complete);
        assert!(transport.calls_for("getGenesisHash").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_second_provider_makes_the_public_fallback_unnecessary() {
        let transport = FakeTransport::new();
        transport.push("getSlot", Err(down()));
        transport.push("getSlot", Ok(json!(1)));
        let two = pool(&[A, "https://b.other"], &transport).with_mainnet_fallback(PUBLIC);
        two.get_slot().await.unwrap();
        let search = two.search_endpoints().await;
        assert_eq!((search.own.as_str(), search.others), ("https://b.other", vec![A.to_string()]));
        assert!(search.complete && transport.calls_for("getGenesisHash").is_empty());
        let same = pool(&["https://one.public.example"], &transport).with_mainnet_fallback("https://public.example");
        // Both end in `public.example`, so the fallback is no outside witness.
        assert!(same.search_endpoints().await.others.is_empty());
    }

    // -- sending --------------------------------------------------------------

    #[tokio::test(start_paused = true)]
    async fn sends_with_a_simulation_and_promotes_the_endpoint_that_took_it() {
        let transport = FakeTransport::new();
        transport.push("sendTransaction", Err(down()));
        transport.push("sendTransaction", Ok(json!("sig")));
        let pool = pool(&[A, B], &transport);
        assert_eq!(pool.send_transaction("wire", Submission::Checked).await.unwrap(), "sig");
        assert_eq!(
            (endpoints_of(&transport, "sendTransaction"), pool.active_endpoint()),
            (vec![A.into(), B.into()], B)
        );
        let config = json!({
            "encoding": "base64", "maxRetries": 3, "preflightCommitment": "confirmed", "skipPreflight": false
        });
        assert_eq!(transport.calls_for("sendTransaction")[0].1, json!(["wire", config]));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_simulation_means_that_nothing_was_sent() {
        let transport = FakeTransport::new();
        transport.push("sendTransaction", Err(preflight(json!({ "InstructionError": [0, { "Custom": 1 }] }))));
        let pool = pool(&[A, B], &transport);
        let Err(SendError::Refused(error)) = pool.send_transaction("wire", Submission::Checked).await else {
            panic!("not refused")
        };
        assert_eq!(error.transaction_failure().unwrap().custom_program_error(), Some(1));
        assert_eq!(endpoints_of(&transport, "sendTransaction"), [A], "another node would refuse it too");
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_simulation_after_an_unclear_answer_stays_unclear() {
        // The first node may have forwarded the transaction, and then the second one refuses it
        // because it landed. Reporting that as refused would make the user pay twice.
        for first in [RpcError::timed_out(), RpcError::http(502, "Bad Gateway", None)] {
            let transport = FakeTransport::new();
            transport.push("sendTransaction", Err(first));
            transport.push("sendTransaction", Err(preflight(json!({ "InstructionError": [0, { "Custom": 1 }] }))));
            let result = pool(&[A, B], &transport).send_transaction("wire", Submission::Checked).await;
            assert!(matches!(result, Err(SendError::Unclear(_))), "{result:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_already_processed_transaction_is_not_refused() {
        let transport = FakeTransport::new();
        transport.push("sendTransaction", Err(preflight(json!("AlreadyProcessed"))));
        let result = pool(&[A], &transport).send_transaction("wire", Submission::Checked).await;
        assert!(matches!(result, Err(SendError::Unclear(_))), "{result:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_rate_limited_endpoint_did_not_forward_the_transaction() {
        let transport = FakeTransport::new();
        transport.on(|endpoint, _, _| {
            Some(Err(if endpoint == A { rate_limited() } else { preflight(json!("AccountNotFound")) }))
        });
        let result = pool(&[A, B], &transport).send_transaction("wire", Submission::Checked).await;
        assert!(matches!(result, Err(SendError::Refused(_))), "{result:?}");
        assert_eq!(endpoints_of(&transport, "sendTransaction"), [A, A, A, A, A, B]);

        // When no endpoint takes it, nothing was sent, and the user can try again.
        let transport = FakeTransport::new();
        transport.on(|_, _, _| Some(Err(rate_limited())));
        let result = pool(&[A, B], &transport).send_transaction("wire", Submission::Checked).await;
        assert_eq!(result, Err(SendError::Refused(rate_limited())));
    }

    #[tokio::test(start_paused = true)]
    async fn other_send_errors_are_unclear() {
        let transport = FakeTransport::new();
        transport.push("sendTransaction", Err(RpcError::json_rpc(-32602, "Invalid params")));
        let pool = pool(&[A, B], &transport);
        let error = pool.send_transaction("wire", Submission::Checked).await.unwrap_err();
        assert_eq!(error.to_string(), "JSON-RPC error -32602: Invalid params");
        assert!(matches!(error, SendError::Unclear(_)));
        transport.push("sendTransaction", Ok(json!(null)));
        let error = pool.send_transaction("wire", Submission::Checked).await.unwrap_err();
        assert_eq!(error, SendError::Unclear(RpcError::decode("sendTransaction returned no signature")));
        assert_eq!(endpoints_of(&transport, "sendTransaction"), [A, A], "neither is worth another node");
    }

    #[tokio::test(start_paused = true)]
    async fn a_read_does_not_wait_out_a_rate_limit() {
        let transport = FakeTransport::new();
        transport.on(|endpoint, _, _| Some(if endpoint == A { Err(rate_limited()) } else { Ok(json!(5)) }));
        let start = Instant::now();
        assert_eq!(pool(&[A, B], &transport).request("getSlot", json!([])).await, Ok(json!(5)));
        assert_eq!(start.elapsed(), READ_ATTEMPT_LIMIT);
        assert_eq!(endpoints_of(&transport, "getSlot"), [A, A, A, B]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_endpoint_holds_a_send_for_three_seconds() {
        let timed_out = Err(SendError::Unclear(RpcError::timed_out()));
        for (endpoints, slow, millis, expected, seconds) in [
            (&[A][..], &[A][..], 2_999, Ok("sig".to_string()), 2),
            (&[A], &[A], 3_001, timed_out.clone(), 3),
            (&[A, B], &[A], 3_001, Ok("sig".to_string()), 3),
            (&[A, B], &[A, B], 3_001, timed_out, 6),
        ] {
            let transport = FakeTransport::new();
            slow.iter().for_each(|endpoint| transport.delay(endpoint, Duration::from_millis(millis)));
            transport.on(|_, _, _| Some(Ok(json!("sig"))));
            let start = Instant::now();
            let result = pool(endpoints, &transport).send_transaction("wire", Submission::Checked).await;
            assert_eq!((result, start.elapsed().as_secs()), (expected, seconds), "{endpoints:?} {slow:?} {millis}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn broadcasts_reach_every_endpoint() {
        let transport = FakeTransport::new();
        transport.on(|endpoint, _, _| Some(if endpoint == A { Err(down()) } else { Ok(json!("sig")) }));
        pool(&[A, B], &transport).broadcast_transaction("wire").await;
        let params = json!(["wire", { "encoding": "base64", "maxRetries": 0, "skipPreflight": true }]);
        assert_eq!(transport.calls_for("sendTransaction"), [(A.into(), params.clone()), (B.into(), params)]);
    }

    #[tokio::test(start_paused = true)]
    async fn one_endpoint_is_enough_to_send_everywhere() {
        let transport = FakeTransport::new();
        transport.on(|endpoint, _, _| Some(if endpoint == A { Err(down()) } else { Ok(json!("sig")) }));
        let sent = pool(&[A, B], &transport);
        assert_eq!(sent.send_everywhere("wire").await.unwrap(), "sig");
        assert_eq!(transport.calls_for("sendTransaction")[1].1[1]["skipPreflight"], false);
        let transport = FakeTransport::new();
        transport.on(|endpoint, _, _| Some(if endpoint == A { Err(down()) } else { Ok(json!(1)) }));
        assert!(pool(&[A, B], &transport).send_everywhere("wire").await.is_err());
    }

    // -- one endpoint ---------------------------------------------------------

    #[tokio::test(start_paused = true)]
    async fn a_rate_limit_pauses_background_requests_to_the_host() {
        let transport = FakeTransport::new();
        transport.push("getSlot", Err(RpcError::http(429, "", Some(7_000))));
        transport.on(|_, _, _| Some(Ok(json!(1))));
        let pool = pool(&[A], &transport);
        assert!(pool.background_request_on(A, "getSlot", json!([]), READ_LIMIT).await.is_err());
        assert_eq!(pool.cooldown(A), Some(Duration::from_secs(7)));
        let error = pool.background_request_on(A, "getSlot", json!([]), READ_LIMIT).await.unwrap_err();
        assert!(error.is_rate_limit() && transport.calls_for("getSlot").len() == 1);
        tokio::time::advance(Duration::from_secs(7)).await;
        assert!(pool.background_request_on(A, "getSlot", json!([]), READ_LIMIT).await.is_ok());
        transport.delay(A, Duration::from_secs(60));
        let error = pool.request_on(A, "getSlot", json!([]), Duration::from_secs(1)).await.unwrap_err();
        assert_eq!((error, pool.cooldown(A)), (RpcError::timed_out(), None));
    }

    #[tokio::test(start_paused = true)]
    async fn a_status_comes_with_the_slot_of_its_node() {
        let transport = FakeTransport::new();
        transport.push("getSignatureStatuses", Ok(json!({ "context": { "slot": 8 }, "value": [null] })));
        let pool = pool(&[A, B], &transport);
        let read = pool.signature_status_on(B, "sig", READ_LIMIT).await.unwrap();
        assert_eq!(read, StatusRead { status: None, slot: Some(8) });
        let params = json!([["sig"], { "searchTransactionHistory": true }]);
        assert_eq!(transport.calls_for("getSignatureStatuses"), [(B.to_string(), params)]);
        for reply in [json!({}), json!({ "value": [] }), json!({ "value": [null, null] }), json!({ "value": "no" })] {
            transport.push("getSignatureStatuses", Ok(reply.clone()));
            let error = pool.signature_status_on(B, "sig", READ_LIMIT).await.unwrap_err();
            assert!(error.to_string().starts_with("Invalid signature status"), "{reply} is not an answer");
        }
    }

    // -- typed methods --------------------------------------------------------

    #[tokio::test(start_paused = true)]
    async fn typed_methods_send_the_parameters_that_nodes_expect() {
        let transport = FakeTransport::new();
        let pool = pool(&[A], &transport);
        let key = KEY.to_base58();
        let owner = Address([2; 32]).to_base58();
        let sent = |method: &str| transport.calls_for(method).last().unwrap().1.clone();
        let answer = |method: &str, value: Value| transport.push(method, Ok(value));
        let account = json!({ "data": ["AQI=", "base64"], "owner": owner, "lamports": 5, "executable": false });

        answer("getAccountInfo", json!({ "value": account }));
        assert_eq!(pool.get_account_info(&KEY).await.unwrap().unwrap().lamports, 5);
        assert_eq!(sent("getAccountInfo"), json!([key, { "commitment": "confirmed", "encoding": "base64" }]));

        answer("getBalance", json!({ "value": 12 }));
        assert_eq!(pool.get_balance(&KEY).await.unwrap(), 12);
        assert_eq!(sent("getBalance"), json!([key, { "commitment": "confirmed" }]));

        answer("getProgramAccounts", json!([{ "pubkey": owner, "account": account }]));
        let accounts = pool.get_program_accounts(&KEY, &[1, 2, 3]).await.unwrap();
        assert_eq!((accounts[0].0, accounts[0].1.data.clone()), (Address([2; 32]), vec![1, 2]));
        let config = json!({
            "commitment": "confirmed", "encoding": "base64", "withContext": false,
            "filters": [{ "memcmp": { "offset": 0, "bytes": "Ldp" } }],
        });
        assert_eq!(sent("getProgramAccounts"), json!([key, config]));

        let info = json!({ "mint": key, "tokenAmount": { "amount": "77", "decimals": 6 } });
        let parsed = json!({ "pubkey": owner, "account": { "data": { "parsed": { "info": info } } } });
        answer("getTokenAccountsByOwner", json!({ "value": [parsed, { "pubkey": owner }] }));
        let accounts = pool.get_token_accounts_by_owner(&KEY, TokenProgram::Token2022).await.unwrap();
        let expected =
            OwnedTokenAccount { address: Address([2; 32]), mint: KEY, amount: 77, decimals: 6, is_frozen: false };
        assert_eq!(accounts, [expected], "an account that the node cannot parse is left out");
        let program = json!({ "programId": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" });
        let config = json!({ "commitment": "confirmed", "encoding": "jsonParsed" });
        assert_eq!(sent("getTokenAccountsByOwner"), json!([key, program, config]));

        answer("getLatestBlockhash", json!({ "value": { "blockhash": key, "lastValidBlockHeight": 9 } }));
        let latest = pool.get_latest_blockhash().await.unwrap();
        assert_eq!(latest, LatestBlockhash { blockhash: KEY, last_valid_block_height: 9 });
        assert_eq!(sent("getLatestBlockhash"), json!([{ "commitment": "confirmed" }]));

        answer("getFeeForMessage", json!({ "value": 5000 }));
        answer("getFeeForMessage", json!({ "value": null }));
        assert_eq!(pool.get_fee_for_message(&[1, 2]).await.unwrap(), Some(5000));
        assert_eq!(pool.get_fee_for_message(&[1, 2]).await.unwrap(), None);
        assert_eq!(sent("getFeeForMessage"), json!(["AQI=", { "commitment": "confirmed" }]));

        answer("getMinimumBalanceForRentExemption", json!(2_039_280));
        assert_eq!(pool.get_minimum_balance_for_rent_exemption(165).await.unwrap(), 2_039_280);
        assert_eq!(sent("getMinimumBalanceForRentExemption"), json!([165]));

        let simulated = json!({ "err": null, "logs": ["a"], "unitsConsumed": 150 });
        answer("simulateTransaction", json!({ "value": simulated }));
        let simulation = pool.simulate_transaction("wire").await.unwrap();
        let expected = Simulation { err: None, logs: vec!["a".into()], units_consumed: Some(150) };
        assert_eq!(simulation, expected);
        let config = json!({
            "commitment": "confirmed", "encoding": "base64", "replaceRecentBlockhash": true, "sigVerify": false
        });
        assert_eq!(sent("simulateTransaction"), json!(["wire", config]));

        answer("getRecentPrioritizationFees", json!([{ "slot": 1, "prioritizationFee": 3 }, { "slot": 2 }]));
        assert_eq!(pool.get_recent_prioritization_fees().await.unwrap(), [3]);

        answer("getSignatureStatuses", json!({ "value": [null] }));
        pool.get_signature_status("sig", false).await.unwrap();
        assert_eq!(sent("getSignatureStatuses"), json!([["sig"]]));
        answer("getSignatureStatuses", json!({ "value": [{ "slot": 4, "confirmationStatus": "finalized" }] }));
        let read = pool.get_signature_status("sig", true).await.unwrap();
        assert!(read.status.unwrap().is_confirmed());
        assert_eq!(sent("getSignatureStatuses"), json!([["sig"], { "searchTransactionHistory": true }]));

        answer("getEpochInfo", json!({ "absoluteSlot": 20, "blockHeight": 18 }));
        assert_eq!(pool.get_chain_position().await.unwrap(), ChainPosition { slot: 20, block_height: 18 });
        answer("getBlockHeight", json!(18));
        assert_eq!(pool.get_block_height(Commitment::Finalized).await.unwrap(), 18);
        assert_eq!(sent("getBlockHeight"), json!([{ "commitment": "finalized" }]));
        answer("getBlockTime", json!(1_700_000_000));
        assert_eq!(pool.get_block_time(20).await.unwrap(), Some(1_700_000_000));

        answer("getTransaction", json!({ "slot": 3, "meta": { "err": null, "fee": 5000 } }));
        assert_eq!(pool.get_transaction("sig").await.unwrap().unwrap().fee, Some(5000));
        let config = json!({ "commitment": "confirmed", "encoding": "json", "maxSupportedTransactionVersion": 1 });
        assert_eq!(sent("getTransaction"), json!(["sig", config]));
        answer("getTransaction", Value::Null);
        assert_eq!(pool.get_parsed_transaction("sig").await.unwrap(), None);
        assert_eq!(sent("getTransaction")[1]["encoding"], "jsonParsed");
    }

    #[tokio::test(start_paused = true)]
    async fn malformed_responses_are_errors() {
        let transport = FakeTransport::new();
        let pool = pool(&[A], &transport);
        transport.on(|_, _, _| Some(Ok(json!({ "context": {}, "value": { "blockhash": "not base58!" } }))));
        assert_eq!(pool.get_latest_blockhash().await.unwrap_err().to_string(), "Invalid blockhash");
        transport.push("getLatestBlockhash", Ok(json!({ "value": { "blockhash": KEY.to_base58() } })));
        assert_eq!(pool.get_latest_blockhash().await.unwrap_err().to_string(), "Invalid lastValidBlockHeight");
        let error = |result: Result<(), RpcError>| result.unwrap_err().to_string();
        for (message, result) in [
            ("getBalance returned no balance", pool.get_balance(&KEY).await.map(drop)),
            ("getMultipleAccounts returned an incomplete batch", pool.get_multiple_accounts(&[KEY]).await.map(drop)),
            ("getProgramAccounts returned no list", pool.get_program_accounts(&KEY, &[1]).await.map(drop)),
            (
                "getTokenAccountsByOwner returned no list",
                pool.get_token_accounts_by_owner(&KEY, TokenProgram::Token).await.map(drop),
            ),
            ("Invalid rent reserve", pool.get_minimum_balance_for_rent_exemption(1).await.map(drop)),
            ("getRecentPrioritizationFees returned no list", pool.get_recent_prioritization_fees().await.map(drop)),
            ("Invalid epoch info", pool.get_chain_position().await.map(drop)),
            ("Invalid block height", pool.get_block_height(Commitment::Confirmed).await.map(drop)),
            ("Invalid slot", pool.get_slot().await.map(drop)),
        ] {
            assert_eq!(error(result), message);
        }
        transport.push("getProgramAccounts", Ok(json!([{ "account": null }])));
        let error = pool.get_program_accounts(&KEY, &[1]).await.unwrap_err();
        assert_eq!(error.to_string(), "getProgramAccounts returned an invalid account");
        transport.push("simulateTransaction", Ok(json!({ "value": null })));
        assert!(pool.simulate_transaction("wire").await.is_err());
        let options = SignaturesForAddressOptions::default();
        assert!(pool.get_signatures_for_address(&KEY, &options).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn many_accounts_are_read_in_batches_of_100() {
        let transport = FakeTransport::new();
        transport.on(|_, _, params| {
            let count = params[0].as_array().unwrap().len();
            Some(Ok(json!({ "value": vec![Value::Null; count] })))
        });
        let pool = pool(&[A], &transport);
        assert!(pool.get_multiple_accounts(&[]).await.unwrap().is_empty());
        assert!(transport.calls_for("getMultipleAccounts").is_empty());
        assert_eq!(pool.get_multiple_accounts(&[KEY; 101]).await.unwrap(), vec![None; 101]);
        assert_eq!(transport.calls_for("getMultipleAccounts").len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_start_of_large_accounts_is_read() {
        let transport = FakeTransport::new();
        let pool = pool(&[A], &transport);
        let account = json!({ "data": ["AAE=", "base64"], "owner": KEY.to_base58(), "lamports": 5 });
        transport.push("getMultipleAccounts", Ok(json!({ "value": [account] })));
        let accounts = pool.get_account_starts(&[KEY], 2).await.unwrap();
        assert_eq!(accounts[0].as_ref().unwrap().data, [0, 1]);
        let config = json!({
            "commitment": "confirmed", "encoding": "base64", "dataSlice": { "offset": 0, "length": 2 }
        });
        assert_eq!(transport.calls_for("getMultipleAccounts")[0].1, json!([[KEY.to_base58()], config]));
    }

    #[tokio::test(start_paused = true)]
    async fn a_simulation_shows_the_accounts_it_leaves() {
        let transport = FakeTransport::new();
        let pool = pool(&[A], &transport);
        let account = json!({ "data": ["", "base64"], "owner": KEY.to_base58(), "lamports": 5 });
        let answer = |failure: Value, accounts: Value| {
            let value = json!({ "err": failure, "logs": [], "unitsConsumed": 7, "accounts": accounts });
            transport.push("simulateTransaction", Ok(json!({ "value": value })));
        };
        answer(Value::Null, json!([account, null]));
        let (simulation, accounts) = pool.simulate_accounts("wire", &[KEY, KEY]).await.unwrap();
        assert_eq!((simulation.err, simulation.units_consumed), (None, Some(7)));
        assert_eq!(
            accounts.iter().map(|account| account.as_ref().map(|a| a.lamports)).collect::<Vec<_>>(),
            [Some(5), None]
        );
        let config = json!({
            "commitment": "confirmed", "encoding": "base64", "replaceRecentBlockhash": true, "sigVerify": false,
            "accounts": { "encoding": "base64", "addresses": [KEY.to_base58(), KEY.to_base58()] },
        });
        assert_eq!(transport.calls_for("simulateTransaction")[0].1, json!(["wire", config]));

        answer(json!("AccountNotFound"), Value::Null);
        let (simulation, accounts) = pool.simulate_accounts("wire", &[KEY]).await.unwrap();
        assert!(simulation.err.unwrap().is("AccountNotFound") && accounts.is_empty());
        for accounts in [Value::Null, json!([]), json!([{ "data": 5 }])] {
            answer(Value::Null, accounts);
            assert!(pool.simulate_accounts("wire", &[KEY]).await.is_err());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn lookup_tables_are_decoded() {
        let transport = FakeTransport::new();
        let pool = pool(&[A], &transport);
        transport.push("getAccountInfo", Ok(json!({ "value": null })));
        assert_eq!(pool.get_lookup_table(&KEY).await.unwrap(), None);
        let account = json!({ "data": ["", "base64"], "owner": KEY.to_base58() });
        transport.push("getAccountInfo", Ok(json!({ "value": account })));
        let error = pool.get_lookup_table(&KEY).await.unwrap_err();
        assert_eq!(error.to_string(), format!("{KEY} is not a lookup table"));
    }

    #[tokio::test(start_paused = true)]
    async fn signature_queries_send_only_the_given_options() {
        let transport = FakeTransport::new();
        transport.on(|_, _, _| Some(Ok(json!([]))));
        let pool = pool(&[A], &transport);
        let until = SignaturesForAddressOptions { until: Some("u".into()), ..Default::default() };
        let page = SignaturesForAddressOptions { before: Some("b".into()), limit: Some(5), until: None };
        for (options, config) in [
            (until, json!({ "commitment": "confirmed", "until": "u" })),
            (page, json!({ "before": "b", "commitment": "confirmed", "limit": 5 })),
        ] {
            assert!(pool.get_signatures_for_address(&KEY, &options).await.unwrap().is_empty());
            let params = transport.calls_for("getSignaturesForAddress").pop().unwrap().1;
            assert_eq!(params, json!([KEY.to_base58(), config]));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn priority_fee_estimates_round_up_and_reject_garbage() {
        let transport = FakeTransport::new();
        transport.push("getPriorityFeeEstimate", Ok(json!({ "priorityFeeEstimate": 24380.2 })));
        transport.push("getPriorityFeeEstimate", Ok(json!({ "priorityFeeEstimate": -1.0 })));
        transport.push("getPriorityFeeEstimate", Ok(json!({ "priorityFeeLevels": {} })));
        let pool = pool(&[A], &transport);
        let accounts = [KEY];
        assert_eq!(pool.get_priority_fee_estimate(&accounts, READ_LIMIT).await.unwrap(), 24381);
        let params = json!([{ "accountKeys": [KEY.to_base58()], "options": { "priorityLevel": "High" } }]);
        assert_eq!(transport.calls_for("getPriorityFeeEstimate"), [(A.to_string(), params)]);
        for _ in 0..2 {
            let error = pool.get_priority_fee_estimate(&accounts, READ_LIMIT).await.unwrap_err();
            assert_eq!(error.to_string(), "getPriorityFeeEstimate returned no estimate");
        }
    }

    #[test]
    fn rejected_reads_are_logged_except_missing_blocks() {
        // Runs again in a child process to read the log.
        if std::env::var_os("TIMBA_CHILD").is_none() {
            let output =
                crate::log::tests::run_child("solana::pool::tests::rejected_reads_are_logged_except_missing_blocks");
            let logs =
                format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            assert!(output.status.success(), "{output:?}");
            assert!(logs.contains("RPC call getSlot rejected by endpoint 1 (a.example)"), "{logs}");
            assert!(!logs.contains("getBlockTime"), "{logs}");
            return;
        }
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let transport = FakeTransport::new();
            transport.push("getSlot", Err(RpcError::json_rpc(-32602, "Invalid params")));
            // The code a Solana node sends, not the constant: the test must notice if the constant changes.
            transport.push("getBlockTime", Err(RpcError::json_rpc(-32004, "Block not available")));
            let pool = pool(&[A], &transport);
            assert!(pool.get_slot().await.is_err());
            assert_eq!(pool.get_block_time(9).await.unwrap_err().code, Some(-32004));
        });
    }
}
