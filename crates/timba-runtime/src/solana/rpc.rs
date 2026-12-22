//! Minimal Solana JSON-RPC transport and response types.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use timba_protocol::Address;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RpcErrorKind {
    /// Connection, TLS, DNS or timeout failures before a response arrived.
    Transport,
    /// Non-2xx HTTP status.
    Http,
    /// JSON-RPC error object returned by the node.
    JsonRpc,
    /// Unexpected response shape.
    Decode,
}

/// Why an RPC request failed. The text never holds an endpoint, because its URL can carry a key.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct RpcError {
    pub kind: RpcErrorKind,
    pub message: String,
    pub status: Option<u16>,
    pub code: Option<i64>,
    /// The `data` of a JSON-RPC error. For a refused transaction it holds the simulation.
    pub data: Option<Box<Value>>,
    pub retry_after_ms: Option<u64>,
}

/// The node simulated the transaction, it failed, and the node did not forward it.
const PREFLIGHT_FAILURE: i64 = -32002;

impl RpcError {
    fn new(kind: RpcErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), status: None, code: None, data: None, retry_after_ms: None }
    }

    pub fn transport(message: impl Into<String>) -> Self {
        Self::new(RpcErrorKind::Transport, message)
    }

    pub fn timed_out() -> Self {
        Self::transport("RPC request timed out")
    }

    pub fn http(status: u16, reason: &str, retry_after_ms: Option<u64>) -> Self {
        Self {
            status: Some(status),
            retry_after_ms,
            ..Self::new(RpcErrorKind::Http, format!("HTTP error ({status}): {reason}"))
        }
    }

    /// A request that was not sent, because its host asked callers to wait.
    pub fn cooling_down(left: Duration) -> Self {
        let retry_after_ms = u64::try_from(left.as_millis()).ok();
        Self { message: "The RPC is cooling down".into(), ..Self::http(429, "", retry_after_ms) }
    }

    /// True when the node refused to forward a transaction because its simulation failed.
    pub fn is_preflight_failure(&self) -> bool {
        self.code == Some(PREFLIGHT_FAILURE)
    }

    /// Why the simulation of a refused transaction failed.
    pub fn transaction_failure(&self) -> Option<TransactionFailure> {
        TransactionFailure::from_value(self.data.as_deref()?.get("err"))
    }

    /// The program logs of a refused transaction.
    pub fn logs(&self) -> Vec<&str> {
        let logs = self.data.as_deref().and_then(|data| data.get("logs")).and_then(Value::as_array);
        logs.map(|logs| logs.iter().filter_map(Value::as_str).collect()).unwrap_or_default()
    }

    /// Formats node errors the way `@solana/errors` does: protocol-level codes
    /// (-32700..=-32600) read `JSON-RPC error: ...`, while server errors such as a
    /// failed preflight (-32002) carry only the node's own text. Completion retry
    /// classification matches on these words, so a failed simulation must not
    /// mention "RPC" or it would be retried forever as a transient failure.
    pub fn json_rpc(code: i64, message: &str) -> Self {
        let message = if (-32700..=-32600).contains(&code) {
            format!("JSON-RPC error {code}: {message}")
        } else {
            format!("{message} (code {code})")
        };
        Self { code: Some(code), ..Self::new(RpcErrorKind::JsonRpc, message) }
    }

    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(Box::new(data));
        self
    }

    pub fn decode(message: impl Into<String>) -> Self {
        Self::new(RpcErrorKind::Decode, message)
    }

    pub fn is_rate_limit(&self) -> bool {
        // Some providers report a rate limit only in the text of a JSON-RPC error.
        let text = self.message.to_lowercase();
        let named = ["rate limit", "rate-limit", "too many requests"].iter().any(|token| text.contains(token));
        self.status == Some(429) || named || text.split(|c: char| !c.is_ascii_alphanumeric()).any(|word| word == "429")
    }

    /// True when another try or another node may answer: rate limits, transport failures,
    /// 5xx and messages with transient tokens. A failed simulation is an answer, and its text
    /// can hold any number.
    pub fn is_retryable(&self) -> bool {
        const TOKENS: &[&str] = &[
            "429",
            "502",
            "503",
            "504",
            "bad gateway",
            "gateway timeout",
            "timeout",
            "timed out",
            "network request failed",
            "failed to fetch",
            "unable to connect",
            "socket hang up",
            "connection refused",
            "connection reset",
            "econnreset",
            "econnrefused",
            "temporarily unavailable",
            "tls",
        ];
        if self.is_preflight_failure() {
            return false;
        }
        if self.is_rate_limit() || self.kind == RpcErrorKind::Transport {
            return true;
        }
        if self.status.is_some_and(|s| s >= 500) {
            return true;
        }
        let normalized = self.message.to_lowercase();
        TOKENS.iter().any(|t| normalized.contains(t))
    }
}

/// Sends one JSON-RPC request to one endpoint. Implemented over HTTP in
/// production and by in-memory fakes in tests.
pub trait RpcTransport: Send + Sync {
    fn send<'a>(&'a self, endpoint: &'a str, method: &'a str, params: Value) -> BoxFuture<'a, Result<Value, RpcError>>;
}

/// The wait that a `Retry-After` header asks for, in milliseconds.
pub fn parse_retry_after(value: Option<&str>) -> Option<u64> {
    let trimmed = value?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        // Digits beyond u64 still mean "a very long time"; the pool caps the wait.
        return Some(trimmed.parse::<u64>().unwrap_or(u64::MAX).saturating_mul(1000));
    }
    let date = chrono::DateTime::parse_from_rfc2822(trimmed).ok()?;
    Some((date.timestamp_millis() - crate::time::now_ms()).max(0) as u64)
}

/// Appends `rebate-address` to Helius submission URLs (`sendTransaction` only).
pub fn submission_url(endpoint: &str, rebate: Option<&str>) -> String {
    let Some(rebate) = rebate.map(str::trim).filter(|r| !r.is_empty()) else { return endpoint.to_string() };
    let Ok(mut url) = url::Url::parse(endpoint) else { return endpoint.to_string() };
    let host = format!(".{}", url.host_str().unwrap_or_default());
    if !host.ends_with(".helius-rpc.com") {
        return endpoint.to_string();
    }
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(k, _)| k != "rebate-address")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    url.query_pairs_mut().clear().extend_pairs(pairs).append_pair("rebate-address", rebate);
    url.to_string()
}

/// The URL for one request: only `sendTransaction` carries the rebate address.
fn request_url(endpoint: &str, method: &str, rebate: Option<&str>) -> String {
    if method == "sendTransaction" {
        submission_url(endpoint, rebate)
    } else {
        endpoint.to_string()
    }
}

pub struct HttpTransport {
    client: reqwest::Client,
    rebate_address: Option<String>,
    next_id: AtomicU64,
}

impl HttpTransport {
    pub fn new(rebate_address: Option<String>) -> Self {
        let client = crate::http_client::client_builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(60))
            .build()
            .expect("HTTP client");
        Self { client, rebate_address, next_id: AtomicU64::new(1) }
    }

    pub fn from_env() -> Self {
        Self::new(crate::env::read_env("HELIUS_REBATE_ADDRESS"))
    }
}

impl RpcTransport for HttpTransport {
    fn send<'a>(&'a self, endpoint: &'a str, method: &'a str, params: Value) -> BoxFuture<'a, Result<Value, RpcError>> {
        Box::pin(async move {
            let url = request_url(endpoint, method, self.rebate_address.as_deref());
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            let body = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
            let response = self.client.post(&url).json(&body).send().await.map_err(transport_error)?;
            let status = response.status();
            if !status.is_success() {
                let retry_after =
                    parse_retry_after(response.headers().get("retry-after").and_then(|v| v.to_str().ok()));
                return Err(RpcError::http(status.as_u16(), status.canonical_reason().unwrap_or(""), retry_after));
            }
            // A timeout or reset while reading the body is a transport failure (worth
            // failing over); only a complete body that isn't JSON is a decode error.
            let bytes = response.bytes().await.map_err(transport_error)?;
            let payload: Value = serde_json::from_slice(&bytes)
                .map_err(|e| RpcError::decode(format!("Invalid JSON-RPC response: {e}")))?;
            unwrap_response(payload)
        })
    }
}

/// Describes a reqwest failure with its whole source chain (where the "timed out"
/// or "connection reset" detail lives) but without the URL, which can carry an
/// RPC provider API key.
fn transport_error(error: reqwest::Error) -> RpcError {
    let error = error.without_url();
    let mut message = format!("RPC request failed: {error}");
    let mut source = std::error::Error::source(&error);
    while let Some(inner) = source {
        message.push_str(": ");
        message.push_str(&inner.to_string());
        source = inner.source();
    }
    RpcError::transport(message)
}

pub fn unwrap_response(payload: Value) -> Result<Value, RpcError> {
    if let Some(error) = payload.get("error").filter(|e| !e.is_null()) {
        let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
        let message = error.get("message").and_then(Value::as_str).unwrap_or("Unknown JSON-RPC error");
        let refused = RpcError::json_rpc(code, message);
        return Err(match error.get("data").filter(|data| !data.is_null()) {
            Some(data) => refused.with_data(data.clone()),
            None => refused,
        });
    }
    payload.get("result").cloned().ok_or_else(|| RpcError::decode("JSON-RPC response has no result"))
}

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------

/// Why the network refused a transaction, as nodes report it: a name such as
/// `"BlockhashNotFound"`, or an object such as `{"InstructionError": [0, {"Custom": 1}]}`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(transparent)]
pub struct TransactionFailure(pub Value);

impl TransactionFailure {
    fn from_value(value: Option<&Value>) -> Option<Self> {
        value.filter(|value| !value.is_null()).map(|value| Self(value.clone()))
    }

    /// The error number of the program that failed.
    pub fn custom_program_error(&self) -> Option<u32> {
        self.0.get("InstructionError")?.get(1)?.get("Custom")?.as_u64()?.try_into().ok()
    }

    /// The number of the account that would keep less SOL than the network asks for.
    pub fn account_below_rent(&self) -> Option<u64> {
        self.0.get("InsufficientFundsForRent")?.get("account_index")?.as_u64()
    }

    /// True for a failure of this name, with or without details.
    pub fn is(&self, name: &str) -> bool {
        self.0.as_str() == Some(name) || self.0.get(name).is_some()
    }
}

impl std::fmt::Display for TransactionFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountInfo {
    pub lamports: u64,
    pub owner: Address,
    pub data: Vec<u8>,
    pub executable: bool,
}

impl AccountInfo {
    pub fn from_value(value: &Value) -> Result<Option<Self>, RpcError> {
        if value.is_null() {
            return Ok(None);
        }
        let encoded = value
            .get("data")
            .and_then(|d| d.get(0))
            .and_then(Value::as_str)
            .ok_or_else(|| RpcError::decode("Account data is not base64 encoded"))?;
        let data = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| RpcError::decode("Account data is not valid base64"))?;
        let owner = value
            .get("owner")
            .and_then(Value::as_str)
            .and_then(|o| Address::parse(o).ok())
            .ok_or_else(|| RpcError::decode("Account owner is invalid"))?;
        Ok(Some(Self {
            lamports: value.get("lamports").and_then(Value::as_u64).unwrap_or(0),
            owner,
            data,
            executable: value.get("executable").and_then(Value::as_bool).unwrap_or(false),
        }))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LatestBlockhash {
    pub blockhash: Address,
    pub last_valid_block_height: u64,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureStatus {
    #[serde(default)]
    pub slot: u64,
    #[serde(default)]
    pub err: Option<TransactionFailure>,
    #[serde(default)]
    pub confirmation_status: Option<String>,
}

impl SignatureStatus {
    pub fn is_confirmed(&self) -> bool {
        matches!(self.confirmation_status.as_deref(), Some("confirmed" | "finalized"))
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureInfo {
    pub signature: String,
    pub slot: u64,
    #[serde(default)]
    pub err: Option<TransactionFailure>,
    #[serde(default)]
    pub block_time: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct SignaturesForAddressOptions {
    pub before: Option<String>,
    pub until: Option<String>,
    pub limit: Option<u32>,
}

/// The newest transaction version that the bot reads. A node refuses to return newer ones, and
/// most swaps on mainnet use version 1.
pub const NEWEST_TRANSACTION_VERSION: u8 = 1;

/// `getTransaction` result. `raw` keeps the full payload for callers that inspect the
/// message or the balances.
#[derive(Debug, Clone, PartialEq)]
pub struct TransactionInfo {
    pub slot: u64,
    pub block_time: Option<i64>,
    pub err: Option<TransactionFailure>,
    /// Lamports that the fee payer paid.
    pub fee: Option<u64>,
    pub log_messages: Vec<String>,
    pub raw: Value,
}

impl TransactionInfo {
    pub fn from_value(value: Value) -> Option<Self> {
        if value.is_null() {
            return None;
        }
        let meta = value.get("meta").cloned().unwrap_or(Value::Null);
        Some(Self {
            slot: value.get("slot").and_then(Value::as_u64).unwrap_or(0),
            block_time: value.get("blockTime").and_then(Value::as_i64),
            err: TransactionFailure::from_value(meta.get("err")),
            fee: meta.get("fee").and_then(Value::as_u64),
            log_messages: meta
                .get("logMessages")
                .and_then(Value::as_array)
                .map(|logs| logs.iter().filter_map(|l| l.as_str().map(String::from)).collect())
                .unwrap_or_default(),
            raw: value,
        })
    }

    /// Static account keys followed by loaded writable and readonly addresses.
    pub fn account_keys(&self) -> Vec<String> {
        let message = &self.raw["transaction"]["message"];
        // A parsed transaction describes each key, and lists the loaded ones here too.
        let key = |key: &Value| key.as_str().or_else(|| key["pubkey"].as_str()).map(String::from);
        let mut keys: Vec<String> =
            message["accountKeys"].as_array().map(|keys| keys.iter().filter_map(key).collect()).unwrap_or_default();
        for field in ["writable", "readonly"] {
            if let Some(list) = self.raw["meta"]["loadedAddresses"][field].as_array() {
                keys.extend(list.iter().filter_map(|k| k.as_str().map(String::from)));
            }
        }
        keys
    }

    /// How many base units a token account got, or lost when negative. `None` when the transaction
    /// did not change its tokens.
    pub fn token_change(&self, account: &Address) -> Option<i128> {
        let index = self.account_keys().iter().position(|key| *key == account.to_base58())?;
        let amount = |list: &str| {
            let balances = self.raw["meta"][list].as_array()?;
            let balance = balances.iter().find(|balance| balance["accountIndex"] == index)?;
            balance["uiTokenAmount"]["amount"].as_str()?.parse::<i128>().ok()
        };
        // An account that the transaction creates or closes is in one list only.
        let change = amount("postTokenBalances").unwrap_or(0) - amount("preTokenBalances").unwrap_or(0);
        (change != 0).then_some(change)
    }
}

/// `simulateTransaction` result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Simulation {
    pub err: Option<TransactionFailure>,
    pub logs: Vec<String>,
    pub units_consumed: Option<u64>,
}

impl Simulation {
    pub fn from_value(value: &Value) -> Result<Self, RpcError> {
        if !value.is_object() {
            return Err(RpcError::decode("simulateTransaction returned no value"));
        }
        let logs = value.get("logs").and_then(Value::as_array);
        Ok(Self {
            err: TransactionFailure::from_value(value.get("err")),
            logs: logs
                .map(|logs| logs.iter().filter_map(|log| log.as_str().map(String::from)).collect())
                .unwrap_or_default(),
            units_consumed: value.get("unitsConsumed").and_then(Value::as_u64),
        })
    }
}

/// One token account of a wallet, as the node parsed it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnedTokenAccount {
    pub address: Address,
    pub mint: Address,
    pub amount: u64,
    pub decimals: u8,
    /// Nobody can move its tokens until the issuer allows it.
    pub is_frozen: bool,
}

impl OwnedTokenAccount {
    /// `None` for an account that the node could not parse.
    pub fn from_value(value: &Value) -> Option<Self> {
        let address = |value: &Value| Address::parse(value.as_str()?).ok();
        let info = &value["account"]["data"]["parsed"]["info"];
        let amount = &info["tokenAmount"];
        Some(Self {
            address: address(&value["pubkey"])?,
            mint: address(&info["mint"])?,
            amount: amount["amount"].as_str()?.parse().ok()?,
            decimals: amount["decimals"].as_u64()?.try_into().ok()?,
            is_frozen: info["state"] == "frozen",
        })
    }
}

/// The chain position of the node that answered, both numbers from one moment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChainPosition {
    pub slot: u64,
    pub block_height: u64,
}

#[cfg(test)]
pub(super) mod testing {
    use super::*;

    /// The real accounts of one kind in `fixtures/solana/mainnet.json`: the sample, the
    /// account, and what TypeScript read in it.
    pub fn mainnet(kind: &'static str) -> impl Iterator<Item = (Value, AccountInfo, Value)> {
        let samples: Value = serde_json::from_str(include_str!("../../fixtures/solana/mainnet.json")).unwrap();
        let expected: Value =
            serde_json::from_str(include_str!("../../fixtures/solana/mainnet-expected.json")).unwrap();
        let samples = samples["accounts"].as_array().unwrap().clone();
        samples.into_iter().enumerate().filter(move |(_, sample)| sample["kind"] == kind).map(move |(index, sample)| {
            let account = json!({ "owner": sample["owner"], "data": [sample["data"], "base64"] });
            let expected = &expected["accounts"][index];
            assert_eq!(expected["name"], sample["name"]);
            (sample, AccountInfo::from_value(&account).unwrap().unwrap(), expected["expected"].clone())
        })
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    #[test]
    fn decodes_accounts_and_rejects_malformed_ones() {
        let owner = Address([4; 32]).to_base58();
        let account = AccountInfo::from_value(&json!({ "data": ["AQI=", "base64"], "owner": owner })).unwrap().unwrap();
        assert_eq!((account.data, account.lamports, account.executable), (vec![1, 2], 0, false));
        assert_eq!(AccountInfo::from_value(&Value::Null).unwrap(), None);
        for (value, message) in [
            (json!({ "data": "AQI=", "owner": owner }), "Account data is not base64 encoded"),
            (json!({ "data": ["not base64!", "base64"], "owner": owner }), "Account data is not valid base64"),
            (json!({ "data": ["AQI=", "base64"], "owner": "not base58!" }), "Account owner is invalid"),
        ] {
            assert_eq!(AccountInfo::from_value(&value).unwrap_err().to_string(), message);
        }
    }

    #[test]
    fn retryable_classification() {
        assert!(RpcError::http(429, "Too Many Requests", None).is_rate_limit());
        // Some providers report a rate limit only in the message.
        assert!(RpcError::json_rpc(-32005, "upstream answered 429").is_rate_limit());
        assert!(RpcError::json_rpc(-32005, "Too many requests").is_rate_limit());
        assert!(!RpcError::json_rpc(-32005, "request 4290 failed").is_rate_limit());
        assert!(RpcError::http(503, "Service Unavailable", None).is_retryable());
        assert!(!RpcError::http(400, "Bad Request", None).is_retryable());
        assert!(RpcError::transport("error sending request").is_retryable());
        assert!(!RpcError::json_rpc(-32602, "Invalid params").is_retryable());
        assert!(RpcError::json_rpc(-32603, "upstream timed out").is_retryable());
    }

    #[test]
    fn rebates_apply_only_to_submissions() {
        let helius = "https://mainnet.helius-rpc.com/?api-key=x";
        assert_eq!(request_url(helius, "sendTransaction", Some("R")), submission_url(helius, Some("R")));
        assert_eq!(request_url(helius, "getSlot", Some("R")), helius);
    }

    #[test]
    fn only_confirmed_and_finalized_statuses_count() {
        let status =
            |level: Option<&str>| SignatureStatus { slot: 1, err: None, confirmation_status: level.map(String::from) };
        assert!(status(Some("confirmed")).is_confirmed());
        assert!(status(Some("finalized")).is_confirmed());
        assert!(!status(Some("processed")).is_confirmed());
        assert!(!status(None).is_confirmed());
    }

    #[test]
    fn rebate_only_for_helius() {
        assert_eq!(
            submission_url("https://mainnet.helius-rpc.com/?api-key=x", Some("R")),
            "https://mainnet.helius-rpc.com/?api-key=x&rebate-address=R"
        );
        assert_eq!(
            submission_url("https://api.mainnet-beta.solana.com", Some("R")),
            "https://api.mainnet-beta.solana.com"
        );
        assert_eq!(submission_url("https://mainnet.helius-rpc.com", None), "https://mainnet.helius-rpc.com");
        assert_eq!(submission_url("https://evilhelius-rpc.com", Some("R")), "https://evilhelius-rpc.com");
        assert_eq!(submission_url("no url", Some("R")), "no url");
    }

    #[test]
    fn retry_after() {
        assert_eq!(parse_retry_after(Some("3")), Some(3000));
        assert_eq!(parse_retry_after(Some(" ")), None);
        assert_eq!(parse_retry_after(Some("Wed, 21 Oct 2015 07:28:00 GMT")), Some(0));
        assert_eq!(parse_retry_after(Some("18446744073709552")), Some(u64::MAX));
        assert_eq!(parse_retry_after(Some("99999999999999999999999")), Some(u64::MAX));
        assert_eq!(parse_retry_after(Some("Fri, 01 Jan 9999 00:00:00 GMT")).map(|ms| ms > 86_400_000), Some(true));
        assert_eq!(parse_retry_after(Some("soon")), None);
    }

    #[test]
    fn unwraps_errors() {
        let err = unwrap_response(json!({"error": {"code": -32002, "message": "Blockhash not found"}})).unwrap_err();
        assert_eq!(err.message, "Blockhash not found (code -32002)");
        assert_eq!(unwrap_response(json!({"result": 5})).unwrap(), json!(5));
    }

    /// Local JSON-RPC endpoint answering by method name and recording the
    /// request ids and paths it saw.
    async fn rpc_server() -> (String, std::sync::Arc<std::sync::Mutex<Vec<(String, Value)>>>) {
        use axum::http::{HeaderMap, StatusCode, Uri};
        use axum::response::IntoResponse;
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = seen.clone();
        let app =
            axum::Router::new().fallback(axum::routing::post(move |uri: Uri, axum::Json(body): axum::Json<Value>| {
                let record = record.clone();
                async move {
                    record.lock().unwrap().push((uri.to_string(), body.clone()));
                    let id = body["id"].clone();
                    match body["method"].as_str().unwrap_or_default() {
                        "getSlot" => axum::Json(json!({"jsonrpc": "2.0", "id": id, "result": 42})).into_response(),
                        "getBalance" => axum::Json(
                            json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32602, "message": "bad params"}}),
                        )
                        .into_response(),
                        "getHealth" => {
                            let mut headers = HeaderMap::new();
                            headers.insert("retry-after", "3".parse().unwrap());
                            (StatusCode::TOO_MANY_REQUESTS, headers, "slow down").into_response()
                        }
                        "getVersion" => "definitely not json".into_response(),
                        "sendTransaction" => {
                            axum::Json(json!({"jsonrpc": "2.0", "id": id, "result": "sig"})).into_response()
                        }
                        _ => StatusCode::BAD_GATEWAY.into_response(),
                    }
                }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}/rpc"), seen)
    }

    #[tokio::test]
    async fn http_transport_round_trips() {
        let (endpoint, seen) = rpc_server().await;
        let transport = HttpTransport::new(Some("Rebate111".into()));

        assert_eq!(transport.send(&endpoint, "getSlot", json!([])).await.unwrap(), json!(42));

        let err = transport.send(&endpoint, "getBalance", json!(["x"])).await.unwrap_err();
        assert_eq!(err.kind, RpcErrorKind::JsonRpc);
        assert_eq!(err.code, Some(-32602));
        assert_eq!(err.to_string(), "JSON-RPC error -32602: bad params");

        let err = transport.send(&endpoint, "getHealth", json!([])).await.unwrap_err();
        assert_eq!(err.kind, RpcErrorKind::Http);
        assert_eq!(err.status, Some(429));
        assert_eq!(err.retry_after_ms, Some(3_000));
        assert!(err.is_rate_limit());
        assert_eq!(err.to_string(), "HTTP error (429): Too Many Requests");

        let err = transport.send(&endpoint, "getVersion", json!([])).await.unwrap_err();
        assert_eq!(err.kind, RpcErrorKind::Decode);
        assert!(err.to_string().starts_with("Invalid JSON-RPC response:"), "{err}");

        let err = transport.send(&endpoint, "getIdentity", json!([])).await.unwrap_err();
        assert_eq!((err.status, err.retry_after_ms), (Some(502), None));
        assert!(err.is_retryable());

        // Rebates only apply to Helius endpoints, so the local URL is unchanged.
        assert_eq!(transport.send(&endpoint, "sendTransaction", json!(["tx"])).await.unwrap(), json!("sig"));

        let requests = seen.lock().unwrap().clone();
        assert_eq!(requests.len(), 6);
        assert!(requests.iter().all(|(path, _)| path == "/rpc"));
        let ids: Vec<u64> = requests.iter().map(|(_, body)| body["id"].as_u64().unwrap()).collect();
        assert_eq!(ids, vec![1, 2, 3, 4, 5, 6], "ids increase per request");
        assert_eq!(requests[0].1, json!({"jsonrpc": "2.0", "id": 1, "method": "getSlot", "params": []}));
    }

    #[tokio::test]
    async fn http_transport_reports_connection_failures() {
        let transport = HttpTransport::from_env();
        let err = transport.send("http://127.0.0.1:1/?api-key=secret-key", "getSlot", json!([])).await.unwrap_err();
        assert_eq!(err.kind, RpcErrorKind::Transport);
        assert!(err.to_string().starts_with("RPC request failed: "), "{err}");
        assert!(!err.to_string().contains("secret-key"), "the URL must not leak: {err}");
        assert!(err.is_retryable());
        assert_eq!(RpcError::decode("odd").kind, RpcErrorKind::Decode);
    }

    #[tokio::test]
    async fn http_transport_fails_over_when_the_body_is_cut_off() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let _ = socket.read(&mut request).await;
            // Promise 100 bytes, send one, then hang up mid-body.
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{").await;
        });
        let transport = HttpTransport::new(None);
        let err =
            transport.send(&format!("http://{addr}/?api-key=secret-key"), "getSlot", json!([])).await.unwrap_err();
        assert_eq!(err.kind, RpcErrorKind::Transport, "{err}");
        assert!(err.is_retryable(), "{err}");
        assert!(!err.to_string().contains("secret-key"), "{err}");
    }

    #[test]
    fn errors_keep_what_the_node_said() {
        let simulation = json!({ "err": { "InstructionError": [2, { "Custom": 6001 }] }, "logs": ["one", 2, "three"] });
        let answer =
            json!({ "error": { "code": -32002, "message": "Transaction simulation failed", "data": simulation } });
        let error = unwrap_response(answer).unwrap_err();
        assert_eq!((error.code, error.data.as_deref()), (Some(-32002), Some(&simulation)));
        assert!(error.is_preflight_failure());
        assert_eq!(error.transaction_failure().unwrap().custom_program_error(), Some(6001));
        assert_eq!(error.logs(), ["one", "three"]);

        let plain = unwrap_response(json!({ "error": { "code": -32002, "message": "no", "data": null } })).unwrap_err();
        assert_eq!((&plain.data, plain.transaction_failure(), plain.logs().len()), (&None, None, 0));
        let odd = plain.with_data(json!({ "err": null, "logs": "text" }));
        assert_eq!((odd.transaction_failure(), odd.logs().len()), (None, 0));
        assert!(!RpcError::json_rpc(-32005, "busy").is_preflight_failure());

        let unknown = unwrap_response(json!({ "error": {} })).unwrap_err();
        assert_eq!(unknown.to_string(), "Unknown JSON-RPC error (code 0)");
        assert_eq!(unwrap_response(json!({ "error": null, "result": null })).unwrap(), Value::Null);
        assert_eq!(unwrap_response(json!({})).unwrap_err().kind, RpcErrorKind::Decode);
    }

    #[test]
    fn a_failed_simulation_is_final_whatever_its_text_says() {
        for text in ["insufficient lamports 429, need 503", "request timed out"] {
            assert!(!RpcError::json_rpc(-32002, text).is_retryable(), "{text}");
        }
        assert!(RpcError::http(500, "Internal Server Error", None).is_retryable());
        assert!(!RpcError::http(499, "", None).is_retryable());
    }

    #[test]
    fn a_host_that_cools_down_is_a_rate_limit() {
        let error = RpcError::cooling_down(Duration::from_millis(1_500));
        assert!(error.is_rate_limit() && error.is_retryable());
        assert_eq!((error.status, error.retry_after_ms), (Some(429), Some(1_500)));
        assert_eq!(error.to_string(), "The RPC is cooling down");
        assert_eq!(RpcError::cooling_down(Duration::MAX).retry_after_ms, None);
    }

    #[test]
    fn failures_have_a_name_and_a_number() {
        let failure = |value: Value| TransactionFailure(value);
        let custom = failure(json!({ "InstructionError": [0, { "Custom": 1 }] }));
        assert_eq!(custom.custom_program_error(), Some(1));
        assert!(custom.is("InstructionError") && !custom.is("Custom"));
        assert_eq!(custom.to_string(), r#"{"InstructionError":[0,{"Custom":1}]}"#);
        let named = failure(json!("BlockhashNotFound"));
        assert!(named.is("BlockhashNotFound") && !named.is("AccountNotFound"));
        for other in [
            json!("BlockhashNotFound"),
            json!({ "InstructionError": [0, "InvalidArgument"] }),
            json!({ "InstructionError": [0, { "Custom": 4_294_967_296u64 }] }),
            json!({ "InsufficientFundsForRent": { "account_index": 1 } }),
        ] {
            assert_eq!(failure(other).custom_program_error(), None);
        }
        let poor = |details: Value| failure(json!({ "InsufficientFundsForRent": details })).account_below_rent();
        assert_eq!((poor(json!({ "account_index": 1 })), poor(json!({}))), (Some(1), None));
        assert_eq!(named.account_below_rent(), None);
    }

    #[test]
    fn a_transaction_says_what_a_token_account_got() {
        let account = |byte: u8| Address([byte; 32]);
        let balance =
            |index: usize, amount: &str| json!({ "accountIndex": index, "uiTokenAmount": { "amount": amount } });
        let keys: Vec<String> = (1..=5).map(|byte| account(byte).to_base58()).collect();
        let transaction = TransactionInfo::from_value(json!({
            "transaction": { "message": { "accountKeys": keys } },
            "meta": {
                "loadedAddresses": { "writable": [account(6).to_base58()], "readonly": [] },
                "preTokenBalances": [balance(0, "7"), balance(1, "9"), balance(3, "4"), balance(5, "18446744073709551615")],
                "postTokenBalances": [balance(0, "10"), balance(1, "9"), balance(2, "5"), balance(5, "0")],
            },
        }));
        let transaction = transaction.unwrap();
        let changes: Vec<Option<i128>> = (1..=7).map(|byte| transaction.token_change(&account(byte))).collect();
        assert_eq!(changes, [Some(3), None, Some(5), Some(-4), None, Some(-i128::from(u64::MAX)), None]);
    }

    #[test]
    fn reads_simulations() {
        let answer = json!({ "err": "AccountNotFound", "logs": ["a", null, "b"], "unitsConsumed": 150 });
        let expected = Simulation {
            err: Some(TransactionFailure(json!("AccountNotFound"))),
            logs: vec!["a".into(), "b".into()],
            units_consumed: Some(150),
        };
        assert_eq!(Simulation::from_value(&answer), Ok(expected));
        let empty = Simulation { err: None, logs: Vec::new(), units_consumed: None };
        assert_eq!(Simulation::from_value(&json!({ "err": null, "logs": null })), Ok(empty));
        assert!(Simulation::from_value(&Value::Null).is_err());
    }

    #[test]
    fn reads_parsed_token_accounts() {
        let (address, mint) = (Address([3; 32]), Address([4; 32]));
        let good = json!({ "pubkey": address.to_base58(), "account": { "data": { "parsed": { "info": {
            "mint": mint.to_base58(), "tokenAmount": { "amount": "18446744073709551615", "decimals": 9 },
        } } } } });
        let expected = OwnedTokenAccount { address, mint, amount: u64::MAX, decimals: 9, is_frozen: false };
        assert_eq!(OwnedTokenAccount::from_value(&good), Some(expected.clone()));
        let info = "/account/data/parsed/info";
        for (state, is_frozen) in [("initialized", false), ("frozen", true)] {
            let mut account = good.clone();
            account.pointer_mut(info).unwrap()["state"] = json!(state);
            assert_eq!(
                OwnedTokenAccount::from_value(&account),
                Some(OwnedTokenAccount { is_frozen, ..expected.clone() })
            );
        }
        for (path, value) in [
            ("/pubkey".to_string(), json!("no")),
            ("/account/data".to_string(), json!(["AQI=", "base64"])),
            (format!("{info}/mint"), Value::Null),
            (format!("{info}/tokenAmount/amount"), json!("-1")),
            (format!("{info}/tokenAmount/amount"), json!(5)),
            (format!("{info}/tokenAmount/decimals"), json!(256)),
        ] {
            let mut bad = good.clone();
            *bad.pointer_mut(&path).unwrap() = value;
            assert_eq!(OwnedTokenAccount::from_value(&bad), None, "{path}");
        }
    }

    #[test]
    fn a_parsed_transaction_lists_all_keys_itself() {
        let info = TransactionInfo::from_value(json!({
            "transaction": { "message": { "accountKeys": [
                { "pubkey": "a", "source": "transaction" }, { "pubkey": "b", "source": "lookupTable" }, {},
            ] } },
            "meta": { "err": null, "fee": 5_000 },
        }))
        .unwrap();
        assert_eq!((info.account_keys(), info.fee), (vec!["a".to_string(), "b".to_string()], Some(5_000)));
    }

    #[test]
    fn transaction_account_keys_include_loaded_addresses() {
        let info = TransactionInfo::from_value(json!({
            "slot": 9,
            "blockTime": 1_700,
            "transaction": {"message": {"accountKeys": ["a", "b", 3]}},
            "meta": {"err": {"InstructionError": [0, "Custom"]}, "logMessages": ["x"], "loadedAddresses": {"writable": ["c"], "readonly": ["d", null]}}
        }))
        .unwrap();
        assert_eq!(info.slot, 9);
        assert_eq!(info.block_time, Some(1_700));
        assert!(info.err.is_some());
        assert_eq!(info.log_messages, vec!["x"]);
        assert_eq!(info.account_keys(), vec!["a", "b", "c", "d"]);

        let bare = TransactionInfo::from_value(json!({"meta": {"err": null}})).unwrap();
        assert_eq!((bare.slot, bare.block_time, bare.err.clone()), (0, None, None));
        assert!(bare.account_keys().is_empty());
        assert!(TransactionInfo::from_value(Value::Null).is_none());
    }
    /// Answers with the field names that the readers look for, and any values.
    fn any_answer() -> impl Strategy<Value = Value> {
        const NAMES: &[&str] = &[
            "account",
            "amount",
            "blockTime",
            "data",
            "decimals",
            "err",
            "error",
            "fee",
            "info",
            "logs",
            "message",
            "meta",
            "mint",
            "owner",
            "parsed",
            "pubkey",
            "result",
            "slot",
            "tokenAmount",
            "transaction",
            "InstructionError",
            "Custom",
            "accountKeys",
            "loadedAddresses",
            "writable",
            "logMessages",
            "unitsConsumed",
            "lamports",
        ];
        let leaf = prop_oneof![
            Just(Value::Null),
            any::<bool>().prop_map(Value::from),
            any::<i64>().prop_map(Value::from),
            any::<f64>().prop_map(Value::from),
            "[1-9A-Za-z=+/]{0,44}".prop_map(Value::from),
        ];
        leaf.prop_recursive(6, 60, 6, |inner| {
            prop_oneof![
                proptest::collection::vec(inner.clone(), 0..4).prop_map(Value::from),
                proptest::collection::vec((prop::sample::select(NAMES), inner), 0..6)
                    .prop_map(|fields| fields.into_iter().map(|(name, value)| (name.to_string(), value)).collect()),
            ]
        })
    }

    proptest! {
        #[test]
        fn any_answer_is_safe(answer in any_answer()) {
            let _ = AccountInfo::from_value(&answer);
            let _ = Simulation::from_value(&answer);
            let _ = OwnedTokenAccount::from_value(&answer);
            let _ = serde_json::from_value::<SignatureStatus>(answer.clone());
            let _ = serde_json::from_value::<SignatureInfo>(answer.clone());
            if let Some(transaction) = TransactionInfo::from_value(answer.clone()) {
                let _ = transaction.account_keys();
            }
            if let Err(error) = unwrap_response(answer) {
                let _ = (error.logs().len(), error.is_retryable());
                let _ = error.transaction_failure().map(|failure| failure.custom_program_error());
            }
        }
    }
}
