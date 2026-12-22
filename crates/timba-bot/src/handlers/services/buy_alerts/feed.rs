//! New buys from GeckoTerminal, which knows the trades of each pool.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use chrono::DateTime;
use futures::future::join_all;
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::solana::rpc::parse_retry_after;
use timba_runtime::time::now_ms;
use timba_runtime::warn;
use tokio::time::Instant;

use super::pairs::{self, number, text, Pair};
use super::Buy;
use crate::app::App;
use crate::http::Request;

const API: &str = "https://api.geckoterminal.com/api/v2/networks/solana/pools";
const TIME_LIMIT: Duration = Duration::from_secs(5);
/// Between two requests. The limit without a key is low, and all users of this address share it.
const PAUSE: Duration = Duration::from_secs(10);
/// The first pause after GeckoTerminal says that there were too many requests, and the longest one
/// that the bot chooses itself.
const LIMITED_PAUSE: Duration = Duration::from_secs(60);
const MAX_LIMITED_PAUSE: Duration = Duration::from_secs(15 * 60);
/// A longer wait than this is a mistake.
const MAX_ASKED_PAUSE: Duration = Duration::from_secs(24 * 60 * 60);
/// After this time without a refusal, the pauses start short again.
const RECOVERY: Duration = Duration::from_secs(5 * 60);
/// Trades to remember for each pool. An answer has fewer.
const KNOWN_TRADES: usize = 400;

/// What the bot knows about the trades of one token.
struct Watch {
    /// Older buys are no news.
    since: i64,
    /// The trades that were handled, by pool. A pool is missing until its first answer.
    known: HashMap<String, IndexSet<String>>,
}

/// Reads one pool after another.
pub struct Feed {
    watches: IndexMap<Address, Watch>,
    pools: VecDeque<(Address, Pair)>,
    pub next: Instant,
    failures: u32,
    refusals: u32,
    healthy_since: Option<Instant>,
}

enum Failure {
    /// Too many requests, with the wait that the answer asks for.
    Limited(Option<Duration>),
    Other(String),
}

impl Feed {
    pub fn new() -> Self {
        Self {
            watches: IndexMap::new(),
            pools: VecDeque::new(),
            next: Instant::now(),
            failures: 0,
            refusals: 0,
            healthy_since: None,
        }
    }

    /// Changes the tokens to watch. A token that stays keeps its history.
    pub fn watch(&mut self, mints: IndexSet<Address>) {
        let mut known = std::mem::take(&mut self.watches);
        let mut watch = |mint| {
            let new = || Watch { since: now_ms(), known: HashMap::new() };
            (mint, known.swap_remove(&mint).unwrap_or_else(new))
        };
        self.watches = mints.into_iter().map(&mut watch).collect();
        self.pools.retain(|(mint, _)| self.watches.contains_key(mint));
    }

    /// Asks about the next pool and gives its new buys, the oldest first. Never ends while there is
    /// nothing to watch.
    pub async fn poll(&mut self, app: &App) -> Vec<Buy> {
        if self.watches.is_empty() {
            std::future::pending::<()>().await;
        }
        self.find_pools(app).await;
        self.next = Instant::now() + PAUSE;
        let Some((mint, pair)) = self.pools.pop_front() else { return Vec::new() };
        self.pools.push_back((mint, pair.clone()));
        match trades(app, &pair.pool).await {
            Ok(trades) => {
                self.failures = 0;
                if self.healthy_since.get_or_insert_with(Instant::now).elapsed() >= RECOVERY {
                    self.refusals = 0;
                }
                self.new_buys(&mint, &pair, &trades)
            }
            Err(failure) => {
                self.pause(failure);
                Vec::new()
            }
        }
    }

    /// Puts new pools at the end, and updates the ones that wait.
    async fn find_pools(&mut self, app: &App) {
        let pools = |mint: Address| async move { (mint, pairs::of(app, &mint).await) };
        let mut found: IndexMap<(Address, String), Pair> = IndexMap::new();
        let answers: Vec<(Address, Arc<Vec<Pair>>)> = join_all(self.watches.keys().copied().map(pools)).await;
        for (mint, pairs) in answers {
            for pair in pairs.iter() {
                found.entry((mint, pair.pool.clone())).or_insert_with(|| pair.clone());
            }
        }
        let known = std::mem::take(&mut self.pools).into_iter();
        self.pools = known.filter_map(|(mint, pair)| Some((mint, found.shift_remove(&(mint, pair.pool))?))).collect();
        self.pools.extend(found.into_iter().map(|((mint, _), pair)| (mint, pair)));
    }

    fn new_buys(&mut self, mint: &Address, pair: &Pair, trades: &[Value]) -> Vec<Buy> {
        let Some(watch) = self.watches.get_mut(mint) else { return Vec::new() };
        let is_first = !watch.known.contains_key(&pair.pool);
        let known = watch.known.entry(pair.pool.clone()).or_default();
        let mut buys = Vec::new();
        // The newest trade comes first.
        for trade in trades.iter().rev().map(|trade| &trade["attributes"]) {
            let Some(buy) = read_buy(trade, mint, pair) else { continue };
            if !known.insert(buy.signature.clone()) {
                continue;
            }
            if known.len() > KNOWN_TRADES {
                known.shift_remove_index(0);
            }
            let time = trade["block_timestamp"].as_str().and_then(|time| DateTime::parse_from_rfc3339(time).ok());
            if !is_first || time.is_some_and(|time| time.timestamp_millis() >= watch.since) {
                buys.push(buy);
            }
        }
        buys
    }

    fn pause(&mut self, failure: Failure) {
        let doubled = |pause: Duration, times: u32| pause * 2_u32.pow(times.min(4));
        let mut pause = doubled(PAUSE, self.failures);
        self.failures = self.failures.saturating_add(1);
        let reason = match failure {
            Failure::Limited(asked) => {
                let own = doubled(LIMITED_PAUSE, self.refusals).min(MAX_LIMITED_PAUSE);
                pause = pause.max(own).max(asked.unwrap_or_default().min(MAX_ASKED_PAUSE));
                self.refusals = self.refusals.saturating_add(1);
                self.healthy_since = None;
                "too many requests".into()
            }
            Failure::Other(reason) => reason,
        };
        warn!("No trades from GeckoTerminal, next try in {}s: {reason}", pause.as_secs());
        self.next = Instant::now() + pause;
    }
}

async fn trades(app: &App, pool: &str) -> Result<Vec<Value>, Failure> {
    let other = |error: &dyn std::fmt::Display| Failure::Other(error.to_string());
    let pool: String = url::form_urlencoded::byte_serialize(pool.as_bytes()).collect();
    let request = Request::get(format!("{API}/{pool}/trades"), TIME_LIMIT).header("accept", "application/json");
    let response = app.http.send(request).await.map_err(|error| other(&error))?;
    if response.status == 429 {
        return Err(Failure::Limited(parse_retry_after(response.header("retry-after")).map(Duration::from_millis)));
    }
    if !response.is_success() {
        return Err(other(&format!("status {}", response.status)));
    }
    let mut answer: Value = response.json().map_err(|error| other(&error))?;
    match answer["data"].take() {
        Value::Array(trades) => Ok(trades),
        _ => Err(other(&"the answer has no trades")),
    }
}

/// A trade that bought the token. Everything else is `None`.
pub fn read_buy(trade: &Value, mint: &Address, pair: &Pair) -> Option<Buy> {
    let address = |field: &str| -> Option<Address> { text(&trade[field])?.parse().ok() };
    let above_zero = |field: &str| number(&trade[field]).filter(|amount| *amount > 0.0);
    if address("to_token_address")? != *mint {
        return None;
    }
    let is_sol = address("from_token_address") == Some(WRAPPED_SOL_MINT);
    let paid = above_zero("from_token_amount");
    Some(Buy {
        signature: text(&trade["tx_hash"])?,
        mint: *mint,
        trader: address("tx_from_address")?,
        lamports: paid.filter(|_| is_sol).map(|sol| (sol * 1e9).round() as u64),
        paid,
        symbol: pair.quote.clone().or_else(|| is_sol.then(|| "SOL".into())),
        amount: above_zero("to_token_amount")?,
        exchange: pair.exchange.clone(),
    })
}
