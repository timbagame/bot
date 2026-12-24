//! New buys from GeckoTerminal, which knows the trades of each pool.

use std::collections::{HashMap, VecDeque};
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
/// Between two requests. Without a key, GeckoTerminal refuses more than about five in a minute from
/// one address, and sometimes fewer. It renews its answer about a pool only every 30 seconds.
const PAUSE: Duration = Duration::from_secs(20);
/// The first pause after GeckoTerminal says that there were too many requests. It counts them
/// for each minute.
const LIMITED_PAUSE: Duration = Duration::from_secs(60);
/// The longest pause that the bot chooses itself. New buys wait for its end.
const MAX_PAUSE: Duration = Duration::from_secs(5 * 60);
/// A longer wait than this is a mistake.
const MAX_ASKED_PAUSE: Duration = Duration::from_secs(24 * 60 * 60);
/// After this time without a refusal, the pauses start short again.
const RECOVERY: Duration = Duration::from_secs(5 * 60);
/// Trades to remember for each pool. An answer has fewer.
const KNOWN_TRADES: usize = 400;

/// A pool of a token to watch.
#[derive(Clone)]
struct Pool {
    mint: Address,
    /// Older buys are no news.
    since: i64,
    pair: Pair,
}

/// A token, and the address of one of its pools.
type PoolKey = (Address, String);

/// Reads one pool after another.
pub struct Feed {
    /// The tokens to watch, and since when.
    watches: IndexMap<Address, i64>,
    /// The trades that were handled. A pool is missing until its first answer.
    known: HashMap<PoolKey, IndexSet<String>>,
    pools: VecDeque<Pool>,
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
            known: HashMap::new(),
            pools: VecDeque::new(),
            next: Instant::now(),
            failures: 0,
            refusals: 0,
            healthy_since: None,
        }
    }

    /// Changes the tokens to watch. A token that stays keeps its history.
    pub fn watch(&mut self, mints: IndexSet<Address>) {
        let since = |mint| self.watches.get(&mint).copied().unwrap_or_else(now_ms);
        self.watches = mints.into_iter().map(|mint| (mint, since(mint))).collect();
        self.known.retain(|(mint, _), _| self.watches.contains_key(mint));
        self.pools.retain(|pool| self.watches.contains_key(&pool.mint));
    }

    /// Asks about the next pool and gives its new buys, the oldest first. Never ends while there is
    /// nothing to watch.
    pub async fn poll(&mut self, app: &App) -> Vec<Buy> {
        if self.watches.is_empty() {
            std::future::pending::<()>().await;
        }
        self.find_pools(app).await;
        self.next = Instant::now() + PAUSE;
        let Some(pool) = self.pools.pop_front() else { return Vec::new() };
        self.pools.push_back(pool.clone());
        match trades(app, &pool.pair.pool).await {
            Ok(trades) => {
                self.failures = 0;
                if self.healthy_since.get_or_insert_with(Instant::now).elapsed() >= RECOVERY {
                    self.refusals = 0;
                }
                self.new_buys(&pool, &trades)
            }
            Err(failure) => {
                self.pause(failure);
                Vec::new()
            }
        }
    }

    /// Puts new pools at the end, and updates the ones that wait.
    async fn find_pools(&mut self, app: &App) {
        let answers = join_all(self.watches.keys().map(|mint| pairs::of(app, mint))).await;
        let mut found: IndexMap<PoolKey, Pool> = IndexMap::new();
        for ((&mint, &since), pairs) in self.watches.iter().zip(answers) {
            for pair in pairs.iter() {
                let new = || Pool { mint, since, pair: pair.clone() };
                found.entry((mint, pair.pool.clone())).or_insert_with(new);
            }
        }
        let waiting = std::mem::take(&mut self.pools).into_iter();
        self.pools = waiting.filter_map(|pool| found.shift_remove(&(pool.mint, pool.pair.pool))).collect();
        self.pools.extend(found.into_values());
    }

    fn new_buys(&mut self, Pool { mint, since, pair }: &Pool, trades: &[Value]) -> Vec<Buy> {
        let key = (*mint, pair.pool.clone());
        let is_first = !self.known.contains_key(&key);
        let known = self.known.entry(key).or_default();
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
            if !is_first || time.is_some_and(|time| time.timestamp_millis() >= *since) {
                buys.push(buy);
            }
        }
        buys
    }

    fn pause(&mut self, failure: Failure) {
        let doubled = |pause: Duration, times: u32| (pause * 2_u32.pow(times.min(3))).min(MAX_PAUSE);
        let mut pause = doubled(PAUSE, self.failures);
        self.failures = self.failures.saturating_add(1);
        let reason = match failure {
            Failure::Limited(asked) => {
                let own = doubled(LIMITED_PAUSE, self.refusals);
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
