//! The API of FixedFloat, which turns a Lightning payment into SOL.
//!
//! An order is made with one request that nobody may repeat: a second one is a second order. So a
//! failed request says whether FixedFloat certainly did nothing.

use std::collections::VecDeque;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use hmac::{Hmac, KeyInit, Mac};
use reqwest::Method;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use tokio::time::Instant;

use super::market::{Market, MAX_SATS, SAT_DECIMALS};
use crate::amounts;
use crate::app::App;
use crate::config::Lightning;
use crate::format::grouped;
use crate::http::Request;
use crate::store::lightning::Order;

const API: &str = "https://ff.io/api/v2";
const TIME_LIMIT: Duration = Duration::from_secs(15);
/// FixedFloat allows 250 weighted requests in a minute. Other programs can use the same key.
const BUDGET: u32 = 200;
const BUDGET_TIME: Duration = Duration::from_secs(60);
const CREATE_WEIGHT: u32 = 50;
/// The amount to ask the price for before the user chose one.
const SAMPLE_SATS: u64 = 100_000;
/// The errors of a price that only concern its amount.
const LIMIT_ERRORS: [&str; 2] = ["LIMIT_MIN", "LIMIT_MAX"];
/// The part of FixedFloat's fee that goes to the operator, in percent.
const COMMISSION: f64 = 0.5;
/// An invoice goes into a message with other text, and a message has at most 4096 characters.
const MAX_INVOICE: usize = 3000;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Problem {
    /// A sentence for the user.
    #[error("{0}")]
    Refused(String),
    /// FixedFloat did nothing.
    #[error("FixedFloat refused the request")]
    NotDone,
    /// FixedFloat may have done it.
    #[error("FixedFloat gave no clear answer")]
    Unclear,
}

/// The requests of the last minute, with their weights.
#[derive(Default)]
pub struct Budget(Mutex<VecDeque<(Instant, u32)>>);

impl Budget {
    /// Counts a request, or says that there are too many.
    pub fn spend(&self, weight: u32) -> bool {
        let mut sent = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        sent.retain(|(at, _)| at.elapsed() < BUDGET_TIME);
        let used: u32 = sent.iter().map(|(_, weight)| weight).sum();
        let fits = used + weight <= BUDGET;
        if fits {
            sent.push_back((Instant::now(), weight));
        }
        fits
    }
}

#[derive(Deserialize)]
struct Answer {
    code: i64,
    #[serde(default)]
    data: Value,
}

#[derive(Deserialize)]
struct Currency {
    code: String,
    coin: String,
    recv: Value,
    send: Value,
}

/// What a deposit costs and brings, in decimals of the provider.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Quote {
    pub from: Paid,
    pub to: Received,
    errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Paid {
    code: String,
    amount: String,
    min: String,
    max: String,
    pub usd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Received {
    code: String,
    pub amount: String,
    pub usd: Option<String>,
}

pub struct FixedFloat<'a> {
    app: &'a App,
    config: &'a Lightning,
}

impl<'a> FixedFloat<'a> {
    /// `None` without Lightning deposits.
    pub fn new(app: &'a App) -> Option<Self> {
        app.config.lightning.as_ref().map(|config| Self { app, config })
    }

    async fn call<T: DeserializeOwned>(&self, method: &str, params: Value, weight: u32) -> Result<T, Problem> {
        if !self.app.states.services.deposits.budget.spend(weight) {
            return Err(Problem::NotDone);
        }
        let body = params.to_string().into_bytes();
        let request = Request {
            method: Method::POST,
            body: Some(body.clone()),
            ..Request::get(format!("{API}/{method}"), TIME_LIMIT)
        };
        let request = request
            .header("content-type", "application/json; charset=UTF-8")
            .header("x-api-key", &self.config.key)
            .header("x-api-sign", sign(&self.config.secret, &body)?);
        let response = self.app.http.send(request).await.map_err(|_| Problem::Unclear)?;
        if !response.is_success() {
            return Err(Problem::Unclear);
        }
        let mut answer: Answer = response.json().map_err(|_| Problem::Unclear)?;
        if answer.code != 0 {
            return Err(Problem::NotDone);
        }
        write_amounts(&mut answer.data);
        serde_json::from_value(answer.data).map_err(|_| Problem::Unclear)
    }

    fn exchange(&self, sats: u64) -> Value {
        json!({
            "fromCcy": "BTCLN", "toCcy": "SOL", "amount": btc(sats), "direction": "from", "type": "float",
            "refcode": self.config.refcode, "afftax": COMMISSION,
        })
    }

    async fn price(&self, sats: u64) -> Result<Quote, Problem> {
        let currencies: Vec<Currency> = self.call("ccies", json!({}), 1).await?;
        // FixedFloat writes these flags as numbers, and documents them as booleans.
        let is_on = |flag: &Value| *flag == json!(1) || *flag == json!(true);
        let takes = currencies.iter().any(|c| c.code == "BTCLN" && c.coin == "BTC" && is_on(&c.recv));
        let gives = currencies.iter().any(|c| c.code == "SOL" && c.coin == "SOL" && is_on(&c.send));
        if !(takes && gives) {
            return Err(Problem::Refused("Lightning deposits are temporarily unavailable.".into()));
        }
        let quote: Quote = self.call("price", self.exchange(sats), 1).await?;
        let shown = [Some(&quote.to.amount), quote.from.usd.as_ref(), quote.to.usd.as_ref()];
        let is_ours = quote.from.code == "BTCLN" && quote.to.code == "SOL";
        let is_usable = is_ours && shown.into_iter().flatten().all(|amount| is_decimal(amount));
        is_usable.then_some(quote).ok_or(Problem::NotDone)
    }

    /// The price of Bitcoin and the limits.
    pub async fn market(&self) -> Result<Market, Problem> {
        let quote = self.price(SAMPLE_SATS).await?;
        if quote.errors.iter().any(|error| !LIMIT_ERRORS.contains(&error.as_str())) {
            return Err(Problem::NotDone);
        }
        let (min, max) = quote.limits()?;
        let market = Market::new(quote.from.usd.as_deref(), sats(&quote.from.amount)?, min, max);
        market.ok_or(Problem::NotDone)
    }

    /// What a payment of exactly this many sats brings.
    pub async fn quote(&self, wanted: u64) -> Result<Quote, Problem> {
        let quote = self.price(wanted).await?;
        let (min, max) = quote.limits()?;
        if wanted < min {
            return Err(Problem::Refused(format!("Minimum deposit: {} sats.", grouped(min))));
        }
        if wanted > max {
            return Err(Problem::Refused(format!("Maximum deposit: {} sats.", grouped(max))));
        }
        let is_exact = quote.errors.is_empty() && sats(&quote.from.amount)? == wanted;
        is_exact.then_some(quote).ok_or(Problem::NotDone)
    }

    /// Makes an order. Send this once for each deposit.
    pub async fn create(&self, sats: u64, destination: &str) -> Result<Order, Problem> {
        let mut params = self.exchange(sats);
        params["toAddress"] = json!(destination);
        let order = self.call("create", params, CREATE_WEIGHT).await?;
        // An answer that makes no sense can still belong to a new order.
        Some(order).filter(|order| is_usable(order) && order.token.is_some()).ok_or(Problem::Unclear)
    }

    /// The order as it is now. FixedFloat does not repeat the token.
    pub async fn order(&self, id: &str, token: &str) -> Result<Order, Problem> {
        let order: Order = self.call("order", json!({ "id": id, "token": token }), 1).await?;
        Some(order).filter(is_usable).ok_or(Problem::Unclear)
    }
}

impl Quote {
    fn limits(&self) -> Result<(u64, u64), Problem> {
        Ok((sats(&self.from.min)?, sats(&self.from.max)?))
    }
}

fn sign(secret: &str, body: &[u8]) -> Result<String, Problem> {
    // HMAC takes a key of any length.
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).map_err(|_| Problem::NotDone)?;
    mac.update(body);
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// FixedFloat writes an amount as text or as a number. Only text keeps every digit.
fn write_amounts(answer: &mut Value) {
    match answer {
        Value::Object(fields) => {
            for (name, field) in fields {
                if field.is_number() && ["amount", "min", "max", "usd"].contains(&name.as_str()) {
                    *field = json!(field.to_string());
                }
                write_amounts(field);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(write_amounts),
        _ => {}
    }
}

/// Whether the texts of an order can go to a user and into the next request.
fn is_usable(order: &Order) -> bool {
    let has_id = order.id.len() == 6 && order.id.bytes().all(|byte| byte.is_ascii_alphanumeric());
    let has_token = order.token.as_ref().is_none_or(|token| !token.is_empty());
    let has_amounts = [&order.from, &order.to].into_iter().all(|side| {
        let sent = side.tx.as_ref().and_then(|tx| tx.amount.as_ref());
        [Some(&side.amount), side.usd.as_ref(), sent].into_iter().flatten().all(|amount| is_decimal(amount))
    });
    has_id && has_token && has_amounts && order.time.expiration >= 0
}

fn is_decimal(text: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let (whole, fraction) = text.split_once('.').unwrap_or((text, "0"));
    digits(whole) && digits(fraction)
}

/// `0.00100000` for 100000 sats.
fn btc(sats: u64) -> String {
    let coin = 10_u64.pow(SAT_DECIMALS.into());
    format!("{}.{:08}", sats / coin, sats % coin)
}

/// The sats in an amount of Bitcoin.
pub fn sats(btc: &str) -> Result<u64, Problem> {
    amounts::parse(btc, SAT_DECIMALS).ok().filter(|sats| *sats <= MAX_SATS).ok_or(Problem::NotDone)
}

/// Whether a Lightning invoice asks for exactly this many sats on the main network.
pub fn invoice_asks_for(invoice: &str, sats: u64) -> bool {
    let invoice = invoice.to_ascii_lowercase();
    if invoice.len() > MAX_INVOICE || !invoice.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return false;
    }
    let Some(asked) = invoice.strip_prefix("lnbc") else { return false };
    let end = asked.find(|character: char| !character.is_ascii_digit()).unwrap_or(asked.len());
    let (digits, rest) = asked.split_at(end);
    // In units of 0.1 millisat, the smallest amount that an invoice can have. A 1 ends the amount.
    let (digits, unit): (&str, u128) = match (rest.split_once('1'), digits.rsplit_once('1')) {
        (Some(("m", _)), _) => (digits, 1_000_000_000),
        (Some(("u", _)), _) => (digits, 1_000_000),
        (Some(("n", _)), _) => (digits, 1_000),
        (Some(("p", _)), _) => (digits, 1),
        (_, Some((bitcoins, _))) => (bitcoins, 1_000_000_000_000),
        _ => return false,
    };
    let units = digits.parse::<u64>().ok().filter(|_| !digits.starts_with('0'));
    units.is_some_and(|units| u128::from(units) * unit == u128::from(sats) * 10_000)
}
