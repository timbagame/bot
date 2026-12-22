//! Where a token trades, from DexScreener.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use timba_protocol::Address;
use timba_runtime::warn;

use crate::app::App;
use crate::cache::Cache;
use crate::http::Request;

const API: &str = "https://api.dexscreener.com/latest/dex/tokens";
const TIME_LIMIT: Duration = Duration::from_secs(5);
const LIFE: Duration = Duration::from_secs(30);
/// More tokens than all chats watch.
const KEPT: usize = 1_000;

/// One pool of a token on Solana.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Pair {
    pub pool: String,
    /// The ID that DexScreener gives the exchange.
    pub exchange: Option<String>,
    pub url: Option<String>,
    /// The name of the token.
    pub name: Option<String>,
    /// The symbol of the token on the other side.
    pub quote: Option<String>,
    /// These three describe the token only when it is the base of the pair.
    pub price_usd: Option<f64>,
    pub market_cap_usd: Option<f64>,
    /// In percent, over 24 hours.
    pub change: Option<f64>,
}

pub struct Pairs(Cache<Address, Arc<Vec<Pair>>>);

impl Default for Pairs {
    fn default() -> Self {
        Self(Cache::new(KEPT))
    }
}

/// The pools of a token, the best one first. Without an answer, the last known ones.
pub async fn of(app: &App, mint: &Address) -> Arc<Vec<Pair>> {
    let Pairs(known) = &app.states.services.buy_alerts.pairs;
    if let Some(pairs) = known.get(mint) {
        return pairs;
    }
    match fetch(app, mint).await {
        Ok(pairs) => {
            let pairs = Arc::new(pairs);
            known.put(*mint, pairs.clone(), LIFE);
            pairs
        }
        Err(error) => {
            warn!("No pools from DexScreener: {error:#}");
            known.stale(mint).unwrap_or_default()
        }
    }
}

async fn fetch(app: &App, mint: &Address) -> anyhow::Result<Vec<Pair>> {
    let response = app.http.send(Request::get(format!("{API}/{mint}"), TIME_LIMIT)).await?;
    anyhow::ensure!(response.is_success(), "status {}", response.status);
    let answer: Value = response.json()?;
    // A token without pools has `null`.
    anyhow::ensure!(answer.is_object(), "the answer has no pools");
    let pairs = answer["pairs"].as_array().map(Vec::as_slice).unwrap_or_default();
    Ok(on_solana(pairs, &mint.to_base58()))
}

/// Pools whose base is the token come first, and then the ones with more money in them.
fn on_solana(pairs: &[Value], mint: &str) -> Vec<Pair> {
    let is_token = |pair: &Value, side: &str| text(&pair[side]["address"]).as_deref() == Some(mint);
    let mut found: Vec<(bool, f64, Pair)> = pairs
        .iter()
        .filter(|pair| text(&pair["chainId"]).is_some_and(|chain| chain.eq_ignore_ascii_case("solana")))
        .filter_map(|pair| {
            let is_base = is_token(pair, "baseToken");
            let sides = if is_base { ("baseToken", "quoteToken") } else { ("quoteToken", "baseToken") };
            let is_listed = is_base || is_token(pair, "quoteToken");
            let read = read(pair, sides, is_base).filter(|_| is_listed)?;
            Some((is_base, number(&pair["liquidity"]["usd"]).unwrap_or(0.0), read))
        })
        .collect();
    found.sort_by(|(base, money, _), (other_base, other, _)| other_base.cmp(base).then(other.total_cmp(money)));
    found.into_iter().map(|(_, _, pair)| pair).collect()
}

fn read(pair: &Value, (token, quote): (&str, &str), is_base: bool) -> Option<Pair> {
    let of_base = |value: &Value| number(value).filter(|_| is_base);
    Some(Pair {
        pool: text(&pair["pairAddress"])?,
        exchange: text(&pair["dexId"]),
        url: text(&pair["url"]),
        name: text(&pair[token]["name"]).or_else(|| text(&pair[token]["symbol"])),
        quote: text(&pair[quote]["symbol"]),
        price_usd: of_base(&pair["priceUsd"]),
        market_cap_usd: of_base(&pair["marketCap"]).or_else(|| of_base(&pair["fdv"])),
        change: of_base(&pair["priceChange"]["h24"]),
    })
}

/// Text without the spaces around it, unless nothing is left.
pub fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::trim).filter(|text| !text.is_empty()).map(str::to_string)
}

/// A number, which these services also write as text.
pub fn number(value: &Value) -> Option<f64> {
    let number = value.as_f64().or_else(|| value.as_str()?.trim().parse().ok());
    number.filter(|number| number.is_finite())
}
