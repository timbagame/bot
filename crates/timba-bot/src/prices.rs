//! Prices of tokens in US dollars, from Jupiter.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde_json::Value;
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::warn;
use tokio::sync::OnceCell;
use tokio::time::Instant;

use crate::cache::Cache;
use crate::http::{Http, Request};

/// Jupiter refuses requests with more mints.
const BATCH: usize = 50;
const KEPT: usize = 5_000;
/// Without a key, Jupiter answers 5 questions in 10 seconds. A price of that time is new enough to
/// show it.
const SHOWN_AGAIN: Duration = Duration::from_secs(10);
/// The oldest price that is shown when Jupiter does not answer.
const SHOWN_AT_MOST: Duration = Duration::from_secs(600);

pub struct PriceSettings {
    pub url: String,
    pub key: Option<String>,
    /// Without prices the bot works, but shows no dollar values and takes no dollar amounts.
    pub enabled: bool,
    /// How long a price is current.
    pub life: Duration,
    pub timeout: Duration,
}

/// Dollars for one whole token. Finite and above zero.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Quote {
    pub usd: f64,
    /// The start of the request, so the price is not older than this.
    pub asked_at: Instant,
}

/// Jupiter did not answer. The reason is in the log.
#[derive(Debug)]
enum Failed {
    /// It refuses all questions for some seconds.
    TooMany,
    /// The next question can work.
    Other,
}

type Lookup = Arc<OnceCell<Option<Quote>>>;

pub struct Prices {
    http: Http,
    settings: PriceSettings,
    quotes: Cache<Address, Quote>,
    /// Lookups that run now, so that callers who want the same price share one request.
    running: Mutex<HashMap<Address, Lookup>>,
}

/// The price in one entry of the answer. An older Jupiter API gives `price` in SOL, and SOL then
/// costs about 1.
fn usd(entry: &Value, mint: &Address) -> Option<f64> {
    let number = |name: &str| {
        let value = match entry.get(name)? {
            Value::String(text) => text.trim().parse().ok()?,
            value => value.as_f64()?,
        };
        (value.is_finite() && value > 0.0).then_some(value)
    };
    let in_sol = |price: &f64| *mint == WRAPPED_SOL_MINT && (0.5..=2.0).contains(price);
    let dollars = number("usdPrice").or_else(|| number("usd_price"));
    [dollars, number("price")].into_iter().flatten().find(|price| !in_sol(price))
}

impl Prices {
    pub fn new(http: Http, settings: PriceSettings) -> Self {
        Self { http, settings, quotes: Cache::new(KEPT), running: Mutex::default() }
    }

    fn running(&self) -> MutexGuard<'_, HashMap<Address, Lookup>> {
        self.running.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The current price, or `None` when nobody knows it.
    pub async fn quote(&self, mint: &Address) -> Option<Quote> {
        if let Some(quote) = self.quotes.get(mint) {
            return Some(quote);
        }
        let lookup = self.running().entry(*mint).or_default().clone();
        // When the caller that asks is dropped, the next one that waits here asks instead.
        let quote = lookup.get_or_init(|| async {
            let found = self.fetch(&[*mint]).await;
            self.running().remove(mint);
            found.ok()?.get(mint).copied()
        });
        *quote.await
    }

    /// The last price, however old. For a check that a new price is plausible.
    pub fn last(&self, mint: &Address) -> Option<Quote> {
        self.quotes.stale(mint)
    }

    /// The prices of many tokens, only to show them. They can be some seconds old, or some minutes
    /// when Jupiter does not answer. Tokens without a price are left out.
    pub async fn shown(&self, mints: &[Address]) -> HashMap<Address, Quote> {
        let within = |mint: &Address, age: Duration| self.last(mint).filter(|quote| quote.asked_at.elapsed() < age);
        let mut quotes: HashMap<Address, Quote> =
            mints.iter().filter_map(|mint| Some((*mint, within(mint, SHOWN_AGAIN)?))).collect();
        let missing: Vec<Address> = mints.iter().filter(|mint| !quotes.contains_key(mint)).copied().collect();
        quotes.extend(self.read(&missing, |mint| within(mint, SHOWN_AT_MOST)).await);
        quotes
    }

    /// Reads the prices of many tokens now. Tokens without a price are left out.
    pub async fn refresh(&self, mints: &[Address]) -> HashMap<Address, Quote> {
        self.read(mints, |mint| self.quotes.get(mint)).await
    }

    /// Asks for the prices of many tokens. `known` gives the ones that count without an answer.
    async fn read(&self, mints: &[Address], known: impl Fn(&Address) -> Option<Quote>) -> HashMap<Address, Quote> {
        let mut unique: Vec<Address> = Vec::new();
        for mint in mints {
            if !unique.contains(mint) {
                unique.push(*mint);
            }
        }
        let mut quotes = HashMap::new();
        for batch in unique.chunks(BATCH) {
            let found = match self.fetch(batch).await {
                Err(Failed::Other) => self.fetch(batch).await,
                found => found,
            };
            quotes.extend(
                found.unwrap_or_else(|_| batch.iter().filter_map(|mint| Some((*mint, known(mint)?))).collect()),
            );
        }
        quotes
    }

    /// One request. An answer without a token means that Jupiter does not know its price.
    async fn fetch(&self, mints: &[Address]) -> Result<HashMap<Address, Quote>, Failed> {
        if !self.settings.enabled {
            return Ok(HashMap::new());
        }
        let asked_at = Instant::now();
        let answer = self.ask(mints).await.map_err(|(failed, reason)| {
            warn!("No prices from Jupiter: {reason}");
            failed
        })?;
        let entries = answer.get("data").filter(|data| data.is_object()).unwrap_or(&answer);
        let price = |mint: &Address| {
            let quote = Quote { usd: usd(entries.get(mint.to_base58())?, mint)?, asked_at };
            Some((*mint, self.keep(*mint, quote)))
        };
        Ok(mints.iter().filter_map(price).collect())
    }

    /// Stores a price, unless a request that started later has already answered.
    fn keep(&self, mint: Address, quote: Quote) -> Quote {
        if let Some(newer) = self.last(&mint).filter(|last| last.asked_at > quote.asked_at) {
            return newer;
        }
        self.quotes.put(mint, quote, self.settings.life);
        quote
    }

    async fn ask(&self, mints: &[Address]) -> Result<Value, (Failed, String)> {
        let ids = mints.iter().map(Address::to_base58).collect::<Vec<_>>().join(",");
        let url = reqwest::Url::parse_with_params(&self.settings.url, [("ids", ids)])
            .map_err(|_| (Failed::Other, "JUPITER_PRICE_URL is not a URL".to_string()))?;
        let mut request = Request::get(url, self.settings.timeout);
        if let Some(key) = &self.settings.key {
            request = request.header("x-api-key", key);
        }
        let response = self.http.send(request).await.map_err(|error| (Failed::Other, error.to_string()))?;
        if !response.is_success() {
            let failed = if response.status == 429 { Failed::TooMany } else { Failed::Other };
            return Err((failed, format!("status {}", response.status)));
        }
        response.json().map_err(|error| (Failed::Other, error.to_string()))
    }
}

#[cfg(test)]
pub mod testing {
    use serde_json::json;

    use super::*;
    use crate::testing::FakeHttp;

    pub fn settings() -> PriceSettings {
        PriceSettings {
            url: "https://prices.example/price/v3".into(),
            key: None,
            enabled: true,
            life: Duration::from_secs(60),
            timeout: Duration::from_secs(3),
        }
    }

    /// Prices of exactly these tokens.
    pub fn fixed(prices: &[(Address, f64)]) -> Prices {
        let http = FakeHttp::default();
        let entries = prices.iter().map(|(mint, usd)| (mint.to_base58(), json!({ "usdPrice": usd })));
        http.json("prices.example", 200, Value::Object(entries.collect()));
        Prices::new(Arc::new(http), settings())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use futures::future::BoxFuture;
    use serde_json::json;

    use super::testing::settings;
    use super::*;
    use crate::http::{HttpError, HttpTransport, Response};

    const SOL: Address = WRAPPED_SOL_MINT;
    const BONK: Address = Address::from_static("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263");
    const UNKNOWN: Address = Address([99; 32]);

    /// Answers in this order, each after some seconds.
    #[derive(Default)]
    struct Jupiter {
        answers: Mutex<VecDeque<(u64, Result<Response, HttpError>)>>,
        requests: Mutex<Vec<Request>>,
    }

    impl Jupiter {
        fn answer(&self, seconds: u64, status: u16, body: Value) {
            let response = Response { status, headers: Vec::new(), body: body.to_string().into_bytes() };
            self.answers.lock().unwrap().push_back((seconds, Ok(response)));
        }

        fn fail(&self) {
            let error = HttpError::Timeout { host: "prices.example".into() };
            self.answers.lock().unwrap().push_back((3, Err(error)));
        }

        fn asked(&self) -> usize {
            self.requests.lock().unwrap().len()
        }
    }

    impl HttpTransport for Jupiter {
        fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, HttpError>> {
            self.requests.lock().unwrap().push(request);
            let (seconds, answer) = self.answers.lock().unwrap().pop_front().expect("one more request than expected");
            Box::pin(async move {
                tokio::time::sleep(Duration::from_secs(seconds)).await;
                answer
            })
        }
    }

    fn prices() -> (Arc<Jupiter>, Prices) {
        let jupiter = Arc::new(Jupiter::default());
        (jupiter.clone(), Prices::new(jupiter, settings()))
    }

    /// The real answer of `/price/v3` for SOL, BONK and a mint that does not exist.
    fn v3() -> Value {
        json!({
            "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263": {
                "createdAt": "2024-06-07T10:26:40.709Z", "liquidity": 5433088.3225920675,
                "usdPrice": 0.000001910629838013202, "blockId": 484450849, "decimals": 5,
                "priceChange24h": -3.4319709404692063
            },
            "So11111111111111111111111111111111111111112": {
                "createdAt": "2024-06-05T08:55:25.527Z", "liquidity": 679339348.8397555,
                "usdPrice": 57.956892179958615, "blockId": 484451307, "decimals": 9,
                "priceChange24h": -1.908572551541894
            }
        })
    }

    fn sol(usd: f64) -> Value {
        json!({ SOL.to_base58(): { "usdPrice": usd } })
    }

    async fn usd_of(prices: &Prices, mint: &Address) -> Option<f64> {
        prices.quote(mint).await.map(|quote| quote.usd)
    }

    #[tokio::test(start_paused = true)]
    async fn a_price_is_current_for_a_minute() {
        let (jupiter, prices) = prices();
        jupiter.answer(1, 200, v3());
        let start = Instant::now();
        assert_eq!(prices.quote(&SOL).await, Some(Quote { usd: 57.956892179958615, asked_at: start }));
        tokio::time::advance(Duration::from_millis(59_999)).await;
        assert_eq!(usd_of(&prices, &SOL).await, Some(57.956892179958615));
        assert_eq!(jupiter.asked(), 1);
        jupiter.answer(0, 200, sol(60.0));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(prices.last(&SOL).map(|quote| quote.usd), Some(57.956892179958615));
        assert_eq!(usd_of(&prices, &SOL).await, Some(60.0));
        assert_eq!(prices.last(&SOL).map(|quote| quote.usd), Some(60.0));
        assert_eq!(prices.last(&BONK), None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_names_the_mints_and_the_key() {
        let jupiter = Arc::new(Jupiter::default());
        let url = "https://prices.example/v3?extra=1".into();
        let prices = Prices::new(jupiter.clone(), PriceSettings { url, key: Some("secret".into()), ..settings() });
        jupiter.answer(0, 200, v3());
        let found = prices.refresh(&[SOL, BONK, SOL]).await;
        assert_eq!(found.len(), 2);
        assert_eq!(found[&BONK].usd, 0.000001910629838013202);
        let url = format!("https://prices.example/v3?extra=1&ids={SOL}%2C{BONK}");
        let expected = Request::get(url, Duration::from_secs(3)).header("x-api-key", "secret");
        assert_eq!(*jupiter.requests.lock().unwrap(), [expected]);
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_is_asked_when_prices_are_off_or_the_url_is_wrong() {
        let jupiter = Arc::new(Jupiter::default());
        for settings in
            [PriceSettings { enabled: false, ..settings() }, PriceSettings { url: "prices".into(), ..settings() }]
        {
            let prices = Prices::new(jupiter.clone(), settings);
            assert_eq!(prices.quote(&SOL).await, None);
            assert_eq!(prices.refresh(&[SOL]).await, HashMap::new());
        }
        assert_eq!(jupiter.asked(), 0);
    }

    #[test]
    fn every_known_form_of_a_price_is_read() {
        let price = |entry: Value| usd(&entry, &BONK);
        assert_eq!(price(json!({ "usdPrice": 1.5, "price": 9 })), Some(1.5));
        assert_eq!(price(json!({ "usd_price": "1.5" })), Some(1.5));
        assert_eq!(price(json!({ "price": " 2e-7 " })), Some(2e-7));
        assert_eq!(price(json!({ "usdPrice": 0, "usd_price": 3 })), Some(3.0));
        assert_eq!(price(json!({ "usdPrice": null, "usd_price": -1, "price": 4 })), Some(4.0));
        for nothing in [json!({}), json!({ "price": 0 }), json!({ "price": "inf" }), json!({ "price": "a" }), json!(3)]
        {
            assert_eq!(price(nothing.clone()), None, "{nothing}");
        }
    }

    #[test]
    fn a_price_of_sol_in_sol_is_no_price() {
        assert_eq!(usd(&json!({ "price": 1 }), &SOL), None);
        assert_eq!(usd(&json!({ "price": 0.5 }), &SOL), None);
        assert_eq!(usd(&json!({ "price": 2 }), &SOL), None);
        assert_eq!(usd(&json!({ "price": 2.01 }), &SOL), Some(2.01));
        assert_eq!(usd(&json!({ "price": 0.49 }), &SOL), Some(0.49));
        assert_eq!(usd(&json!({ "usdPrice": 1, "price": 140 }), &SOL), Some(140.0));
        assert_eq!(usd(&json!({ "price": 1 }), &BONK), Some(1.0));
    }

    #[tokio::test(start_paused = true)]
    async fn an_older_answer_has_the_prices_under_data() {
        let (jupiter, prices) = prices();
        jupiter.answer(0, 200, json!({ "data": { SOL.to_base58(): { "price": "141.2" } }, "timeTaken": 1 }));
        assert_eq!(usd_of(&prices, &SOL).await, Some(141.2));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_lookup_is_not_remembered() {
        let (jupiter, prices) = prices();
        jupiter.fail();
        jupiter.answer(0, 429, sol(1.0));
        jupiter.answer(0, 200, json!({}));
        jupiter.answer(0, 200, sol(150.0));
        for _ in 0..3 {
            assert_eq!(prices.quote(&SOL).await, None);
        }
        assert_eq!(usd_of(&prices, &SOL).await, Some(150.0));
    }

    #[tokio::test(start_paused = true)]
    async fn callers_share_a_request_even_when_the_first_one_leaves() {
        let (jupiter, prices) = prices();
        jupiter.answer(2, 200, sol(150.0));
        assert_eq!(tokio::join!(usd_of(&prices, &SOL), usd_of(&prices, &SOL)), (Some(150.0), Some(150.0)));
        assert_eq!(jupiter.asked(), 1);

        tokio::time::advance(Duration::from_secs(60)).await;
        jupiter.answer(5, 200, sol(1_000.0));
        jupiter.answer(2, 200, sol(160.0));
        let leaves = tokio::time::timeout(Duration::from_secs(1), prices.quote(&SOL));
        let (left, stayed) = tokio::join!(leaves, usd_of(&prices, &SOL));
        assert!(left.is_err());
        assert_eq!((stayed, jupiter.asked()), (Some(160.0), 3));
        assert!(prices.running().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_last_answer_wins_when_two_requests_start_together() {
        let (jupiter, prices) = prices();
        jupiter.answer(0, 200, sol(150.0));
        jupiter.answer(0, 200, sol(160.0));
        prices.refresh(&[SOL]).await;
        assert_eq!(prices.refresh(&[SOL]).await[&SOL].usd, 160.0);
        assert_eq!(usd_of(&prices, &SOL).await, Some(160.0));
    }

    #[tokio::test(start_paused = true)]
    async fn a_late_answer_does_not_replace_a_newer_price() {
        let (jupiter, prices) = prices();
        jupiter.answer(3, 200, sol(100.0));
        jupiter.answer(1, 200, sol(200.0));
        let old = async { prices.refresh(&[SOL]).await[&SOL].usd };
        let new = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            usd_of(&prices, &SOL).await
        };
        assert_eq!(tokio::join!(old, new), (200.0, Some(200.0)));
        assert_eq!(usd_of(&prices, &SOL).await, Some(200.0));
    }

    #[tokio::test(start_paused = true)]
    async fn many_tokens_are_read_in_batches_without_questions_about_the_missing_ones() {
        let (jupiter, prices) = prices();
        let mints: Vec<Address> = (0..50).map(|byte| Address([byte; 32])).chain([SOL, UNKNOWN]).collect();
        jupiter.answer(0, 200, json!({ mints[49].to_base58(): { "usdPrice": 2 } }));
        jupiter.answer(0, 200, sol(150.0));
        let found = prices.refresh(&mints).await;
        assert_eq!(found.len(), 2);
        assert_eq!((found[&mints[49]].usd, found[&SOL].usd), (2.0, 150.0));
        let sizes: Vec<usize> =
            jupiter.requests.lock().unwrap().iter().map(|request| request.url.matches("%2C").count() + 1).collect();
        assert_eq!(sizes, [50, 2]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_batch_is_asked_again_once_and_then_uses_current_prices() {
        let (jupiter, prices) = prices();
        jupiter.fail();
        jupiter.answer(0, 200, sol(150.0));
        assert_eq!(prices.refresh(&[SOL]).await[&SOL].usd, 150.0);
        jupiter.answer(0, 500, json!({}));
        jupiter.fail();
        let found = prices.refresh(&[SOL, BONK]).await;
        assert_eq!((found.len(), found[&SOL].usd), (1, 150.0));
        tokio::time::advance(Duration::from_secs(57)).await;
        jupiter.fail();
        jupiter.fail();
        assert_eq!(prices.refresh(&[SOL]).await, HashMap::new());
    }

    #[tokio::test(start_paused = true)]
    async fn after_too_many_questions_there_is_no_second_one() {
        let (jupiter, prices) = prices();
        jupiter.answer(0, 429, json!({ "code": 429, "message": "[API Gateway] Too many requests" }));
        assert_eq!(prices.refresh(&[SOL]).await, HashMap::new());
        assert_eq!(jupiter.asked(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_shown_price_is_asked_for_again_after_ten_seconds() {
        let (jupiter, prices) = prices();
        jupiter.answer(0, 200, sol(150.0));
        assert_eq!(prices.shown(&[SOL]).await[&SOL].usd, 150.0);
        tokio::time::advance(Duration::from_millis(9_999)).await;
        assert_eq!(prices.shown(&[SOL]).await[&SOL].usd, 150.0);
        assert_eq!(jupiter.asked(), 1);
        // Only the other token is missing.
        jupiter.answer(0, 200, json!({ BONK.to_base58(): { "usdPrice": 2 } }));
        let found = prices.shown(&[SOL, BONK]).await;
        assert_eq!((found[&SOL].usd, found[&BONK].usd), (150.0, 2.0));
        assert!(!jupiter.requests.lock().unwrap()[1].url.contains(&SOL.to_base58()));
        jupiter.answer(0, 200, sol(160.0));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(prices.shown(&[SOL, BONK]).await[&SOL].usd, 160.0);
    }

    #[tokio::test(start_paused = true)]
    async fn without_an_answer_the_last_price_is_shown_for_ten_minutes() {
        let (jupiter, prices) = prices();
        jupiter.answer(0, 200, sol(150.0));
        prices.refresh(&[SOL]).await;
        for (after, usd) in [(599_999, Some(150.0)), (1, None)] {
            tokio::time::advance(Duration::from_millis(after)).await;
            jupiter.answer(0, 429, json!({}));
            assert_eq!(prices.shown(&[SOL, BONK]).await.get(&SOL).map(|quote| quote.usd), usd);
        }
        // An answer without the token counts more than an old price.
        jupiter.answer(0, 200, sol(150.0));
        prices.refresh(&[SOL]).await;
        tokio::time::advance(Duration::from_secs(10)).await;
        jupiter.answer(0, 200, json!({}));
        assert_eq!(prices.shown(&[SOL]).await, HashMap::new());
    }
}
