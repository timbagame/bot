//! Prices and token data: Jupiter's price and token APIs, GeckoTerminal and DexScreener.

use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;

use super::Reply;
use crate::cast::{address_of, made_up_key};

#[derive(Debug, Clone)]
pub struct Listing {
    pub ticker: String,
    pub name: String,
    pub mint: Address,
    pub decimals: u8,
    pub price: Option<f64>,
    pub verified: bool,
    /// Jupiter knows the token.
    pub listed: bool,
}

#[derive(Debug, Clone)]
struct Trade {
    mint: Address,
    signature: String,
    trader: Address,
    sol: f64,
    amount: f64,
    seconds: u64,
}

#[derive(Default)]
pub struct Market {
    pub listings: IndexMap<String, Listing>,
    trades: Vec<Trade>,
}

/// The pool where a token trades against SOL.
pub fn pool(mint: &Address) -> Address {
    address_of(&made_up_key(&format!("pool {mint}")))
}

/// RFC 3339 text of a Unix time.
fn time_text(seconds: u64) -> String {
    let days = i64::try_from(seconds / 86_400).unwrap_or(0) + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted + 2) / 5 + 1;
    let month = if shifted < 10 { shifted + 3 } else { shifted - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let (hour, minute, second) = (seconds / 3600 % 24, seconds / 60 % 60, seconds % 60);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

impl Market {
    pub fn by_mint(&self, mint: &Address) -> Option<&Listing> {
        self.listings.values().find(|listing| listing.mint == *mint)
    }

    pub fn price(&self, mint: &Address) -> Option<f64> {
        self.by_mint(mint)?.price
    }

    pub fn buy(&mut self, mint: Address, trader: Address, sol: f64, amount: f64, seconds: u64) {
        let signature = bs58::encode([made_up_key(&format!("trade {}", self.trades.len())).to_bytes(); 2].concat());
        self.trades.push(Trade { mint, signature: signature.into_string(), trader, sol, amount, seconds });
    }

    pub fn jupiter(&self, path: &str, query: &IndexMap<String, String>) -> Option<Reply> {
        let token = |listing: &Listing| {
            json!({
                "id": listing.mint.to_base58(), "symbol": listing.ticker, "name": listing.name,
                "decimals": listing.decimals, "icon": format!("https://icons.example/{}.png", listing.ticker),
                "isVerified": listing.verified,
                "tags": if listing.verified { json!(["verified"]) } else { json!([]) },
            })
        };
        let known = || self.listings.values().filter(|listing| listing.listed);
        match path {
            "/price/v3" => {
                let mut out = Map::new();
                for id in query.get("ids").map(String::as_str).unwrap_or_default().split(',') {
                    let listing = Address::parse(id).ok().and_then(|mint| self.by_mint(&mint));
                    if let Some((listing, price)) = listing.and_then(|listing| Some((listing, listing.price?))) {
                        out.insert(
                            id.into(),
                            json!({ "usdPrice": price, "decimals": listing.decimals, "blockId": 1, "priceChange24h": 1.5 }),
                        );
                    }
                }
                Some(Reply::json(200, Value::Object(out)))
            }
            "/tokens/v2/tag" => Some(Reply::json(200, known().filter(|listing| listing.verified).map(token).collect())),
            "/tokens/v2/search" => {
                let wanted = query.get("query").map(|text| text.to_lowercase()).unwrap_or_default();
                let hits = known().filter(|listing| {
                    listing.mint.to_base58().to_lowercase() == wanted
                        || listing.ticker.to_lowercase().contains(&wanted)
                        || listing.name.to_lowercase().contains(&wanted)
                });
                Some(Reply::json(200, hits.map(token).collect()))
            }
            _ => None,
        }
    }

    pub fn dexscreener(&self, path: &str) -> Option<Reply> {
        let mint = path.strip_prefix("/latest/dex/tokens/")?;
        let listing = Address::parse(mint).ok().and_then(|mint| self.by_mint(&mint));
        let pairs = listing.and_then(|listing| {
            let price = listing.price?;
            let pair = pool(&listing.mint).to_base58();
            Some(json!([{
                "chainId": "solana",
                "dexId": "raydium",
                "url": format!("https://dexscreener.com/solana/{}", pair.to_lowercase()),
                "pairAddress": pair,
                "baseToken": { "address": mint, "name": listing.name, "symbol": listing.ticker },
                "quoteToken": { "address": WRAPPED_SOL_MINT.to_base58(), "name": "Wrapped SOL", "symbol": "SOL" },
                "priceUsd": price.to_string(),
                "priceChange": { "h24": 12.5 },
                "liquidity": { "usd": 50_000 },
                "fdv": price * 1e9,
                "marketCap": price * 1e9,
            }]))
        });
        Some(Reply::json(200, json!({ "schemaVersion": "1.0.0", "pairs": pairs })))
    }

    pub fn geckoterminal(&self, path: &str) -> Option<Reply> {
        let address = path.strip_prefix("/api/v2/networks/solana/pools/")?.strip_suffix("/trades")?;
        let trades: Vec<Value> = self
            .trades
            .iter()
            .rev()
            .filter(|trade| pool(&trade.mint).to_base58() == address)
            .map(|trade| {
                json!({
                    "id": format!("solana_{}", trade.signature),
                    "type": "trade",
                    "attributes": {
                        "tx_hash": trade.signature,
                        "tx_from_address": trade.trader.to_base58(),
                        "from_token_amount": trade.sol.to_string(),
                        "to_token_amount": trade.amount.to_string(),
                        "from_token_address": WRAPPED_SOL_MINT.to_base58(),
                        "to_token_address": trade.mint.to_base58(),
                        "kind": "buy",
                        "block_timestamp": time_text(trade.seconds),
                    },
                })
            })
            .collect();
        Some(Reply::json(200, json!({ "data": trades })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_are_calendar_dates() {
        assert_eq!(time_text(crate::clock::START_MS / 1000), "2027-01-15T12:00:00Z");
        assert_eq!(time_text(951_782_400), "2000-02-29T00:00:00Z");
    }
}
