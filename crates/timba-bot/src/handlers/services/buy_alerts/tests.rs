use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};
use timba_runtime::solana::Network;

use super::pairs::Pair;
use super::*;
use crate::http::{HttpError, Response};
use crate::store::swaps::{SwapFee, SwapPlan};
use crate::testing::{section, test_app, test_app_with, TestApp, ERROR_SHOWN};
use crate::tokens::Token;
use crate::wallet::Prepared;

const FIXTURE: &str = include_str!("../../../../fixtures/buy-alerts/buy-alerts.json");
const MINT: &str = "TimbaMBiQDFvK4oqNUHSoc4dPp9QmtFh3xKfr9CbFgz";
const OTHER: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TRADER: &str = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const CHAT: i64 = -100;
const NEVER: &str = "2000-01-01T00:00:00Z";
const LATER: &str = "2100-01-01T00:00:00Z";

fn string(value: &Value) -> Option<String> {
    value.as_str().map(|text| text.trim().to_string())
}

/// A pool as the fixtures have it.
fn pair(pair: &Value) -> Pair {
    Pair {
        pool: string(&pair["pairAddress"]).unwrap(),
        exchange: string(&pair["dexId"]),
        url: string(&pair["url"]),
        name: string(&pair["tokenName"]),
        quote: string(&pair["quoteSymbol"]),
        price_usd: pair["priceUsd"].as_f64(),
        market_cap_usd: pair["marketCapUsd"].as_f64(),
        change: pair["priceChangeH24"].as_f64(),
    }
}

/// A buy as the fixtures have it.
fn buy(buy: &Value) -> Buy {
    Buy {
        signature: string(&buy["signature"]).unwrap(),
        mint: buy["mint"].as_str().unwrap().parse().unwrap(),
        trader: buy["trader"].as_str().unwrap().parse().unwrap(),
        lamports: buy["solAmount"].as_f64().map(|sol| (sol * 1e9).round() as u64),
        paid: buy["inputAmount"].as_f64().filter(|paid| *paid > 0.0),
        symbol: string(&buy["inputSymbol"]),
        amount: buy["tokenAmount"].as_f64().unwrap(),
        exchange: string(&buy["dexId"]),
    }
}

#[test]
fn alerts_read_like_before() {
    for case in section(FIXTURE, "alerts") {
        let details = Details {
            pair: Some(&case["pair"]).filter(|pair| pair.is_object()).map(pair),
            sol_usd: case["solPriceUsd"].as_f64(),
            is_new_holder: case["newHolder"].as_bool(),
        };
        let text = text::alert(&buy(&case["buy"]), "TIM&BA", &details, Network::Mainnet);
        assert_eq!(text, case["text"].as_str().unwrap(), "{}", case["buy"]);
    }
}

#[test]
fn a_cluster_without_an_explorer_has_no_links() {
    let case = &section(FIXTURE, "alerts")[3];
    let text = text::alert(&buy(&case["buy"]), "TIMBA", &Details::default(), Network::Localnet);
    assert_eq!(
        text,
        "<b>💰 BUY - TIMBA</b>\n\n9WzDXw...AWWM\nSpent: <code>1</code> SOL\nGot: <code>75K</code> TIMBA\nDEX: ⚡ Raydium AMM SOL"
    );
}

#[test]
fn the_button_buys_the_token() {
    for case in section(FIXTURE, "buttons") {
        let mint = case["mint"].as_str().unwrap().parse().unwrap();
        let keyboard = text::button(&mint, case["ticker"].as_str().unwrap(), case["bot"].as_str());
        assert_eq!(serde_json::to_value(keyboard.inline_keyboard).unwrap(), case["keyboard"]);
    }
}

#[test]
fn the_tokens_can_have_the_name_error() {
    let mut buy = buy(&section(FIXTURE, "alerts")[3]["buy"]);
    (buy.lamports, buy.paid, buy.symbol) = (None, Some(2.0), Some("ERROR".into()));
    let named = Some("ERROR".to_string());
    let pool = Pair { exchange: Some("orca".into()), name: named.clone(), quote: named, ..Pair::default() };
    let details = Details { pair: Some(pool), ..Details::default() };
    let text = text::alert(&buy, "ERROR", &details, Network::Localnet);
    assert_eq!(text.matches(ERROR_SHOWN).count(), 4, "{text}");
    let nameless = text::alert(&buy, "ERROR", &Details::default(), Network::Localnet);
    assert!(nameless.starts_with(&format!("<b>💰 BUY - {ERROR_SHOWN}</b>")), "{nameless}");
    assert!(!(text + &nameless).contains("ERROR"));
    let keyboard = text::button(&buy.mint, "ERROR", Some("timba_bot"));
    assert_eq!(keyboard.inline_keyboard[0][0].text, format!("BUY {ERROR_SHOWN}"));
}

#[test]
fn trades_that_bought_the_token_count() {
    for case in section(FIXTURE, "trades") {
        let pool = Pair { exchange: string(&case["dexId"]), quote: string(&case["symbol"]), ..Pair::default() };
        let found = feed::read_buy(&case["trade"], &case["mint"].as_str().unwrap().parse().unwrap(), &pool);
        assert_eq!(found, Some(&case["buy"]).filter(|buy| buy.is_object()).map(buy), "{case}");
    }
}

#[tokio::test]
async fn the_best_pool_comes_first() {
    for case in section(FIXTURE, "pools") {
        let test = test_app();
        test.http.json("dexscreener", 200, json!({ "pairs": case["pairs"] }));
        let found = pairs::of(&test.app, &case["mint"].as_str().unwrap().parse().unwrap()).await;
        let wanted: Vec<Pair> = case["pools"].as_array().unwrap().iter().map(pair).collect();
        assert_eq!(*found, wanted);
    }
}

fn response(status: u16, headers: &[(&str, &str)], body: &Value) -> Result<Response, HttpError> {
    let headers = headers.iter().map(|(name, value)| (name.to_string(), value.to_string())).collect();
    Ok(Response { status, headers, body: body.to_string().into_bytes() })
}

/// What the two services answer. A pool without trades here has none.
#[derive(Default)]
struct Market {
    /// The pools of each token, with the first ones first.
    pools: HashMap<String, Vec<String>>,
    trades: HashMap<String, Vec<Value>>,
    /// Answers of GeckoTerminal instead of trades, the next one last.
    failures: Vec<Result<Response, HttpError>>,
    is_down: bool,
}

struct World {
    test: TestApp,
    market: Arc<Mutex<Market>>,
    shutdown: Shutdown,
}

impl std::ops::Deref for World {
    type Target = TestApp;

    fn deref(&self) -> &TestApp {
        &self.test
    }
}

fn world() -> World {
    let test = test_app_with(|config| config.default_token.mint = MINT.into());
    let market = Arc::new(Mutex::new(Market::default()));
    market.lock().unwrap().pools.insert(MINT.into(), vec!["pool".into()]);
    let answers = market.clone();
    test.http.on(move |request| {
        let mut market = answers.lock().unwrap();
        if let Some(mint) = request.url.strip_prefix("https://api.dexscreener.com/latest/dex/tokens/") {
            if market.is_down {
                return Some(response(503, &[], &json!({})));
            }
            let pools = market.pools.get(mint).into_iter().flatten().enumerate().map(|(index, pool)| {
                json!({
                    "chainId": "solana", "dexId": "raydium", "pairAddress": pool, "liquidity": { "usd": 9 - index },
                    "baseToken": { "address": mint, "name": "Timba" }, "quoteToken": { "symbol": "SOL" },
                    "priceUsd": "0.0021",
                })
            });
            return Some(response(200, &[], &json!({ "pairs": pools.collect::<Vec<_>>() })));
        }
        let path = request.url.strip_prefix("https://api.geckoterminal.com/api/v2/networks/solana/pools/")?;
        assert_eq!(request.headers, [("accept".to_string(), "application/json".to_string())]);
        if let Some(failure) = market.failures.pop() {
            return Some(failure);
        }
        let trades = market.trades.get(path.strip_suffix("/trades")?).cloned().unwrap_or_default();
        Some(response(200, &[], &json!({ "data": trades })))
    });
    test.chain.rpc.on(|_, method, _| (method == "getTransaction").then_some(Ok(Value::Null)));
    World { test, market, shutdown: Shutdown::new() }
}

fn trade(signature: &str, sol: &str, time: &str) -> Value {
    json!({ "attributes": {
        "tx_hash": signature, "tx_from_address": TRADER, "from_token_amount": sol, "to_token_amount": "75000",
        "from_token_address": WRAPPED_SOL_MINT, "to_token_address": MINT, "block_timestamp": time,
    } })
}

impl World {
    fn alerts(&self, chat: i64, change: impl FnOnce(&mut BuyAlerts)) {
        self.app.stores.chats.update_buy_alerts(chat, 1, change).unwrap();
    }

    fn market(&self, change: impl FnOnce(&mut Market)) {
        change(&mut self.market.lock().unwrap());
    }

    /// Trades in the order in which they happened.
    fn trades(&self, pool: &str, trades: impl IntoIterator<Item = Value>) {
        self.market(|market| {
            let mut trades: Vec<Value> = trades.into_iter().collect();
            trades.reverse();
            market.trades.insert(pool.into(), trades);
        });
    }

    fn start(&self) -> tokio::task::JoinHandle<anyhow::Result<()>> {
        tokio::spawn(follow_buys(self.app.clone(), self.shutdown.clone()))
    }

    /// The pools that the bot asked about.
    fn polled(&self) -> Vec<String> {
        let requests = self.http.requests.lock().unwrap();
        let pools = requests.iter().filter(|request| request.url.contains("geckoterminal"));
        pools.map(|request| request.url.split('/').rev().nth(1).unwrap().to_string()).collect()
    }

    /// The transactions of the alerts in a chat, in order.
    fn posted(&self, chat: i64) -> Vec<String> {
        let calls = self.tg.calls("sendMessage").into_iter().filter(|call| call["chat_id"] == chat);
        let signature = |call: Value| {
            let (_, rest) = call["text"].as_str().unwrap().split_once("solscan.io/tx/").unwrap();
            rest.split(['"', '?']).next().unwrap().to_string()
        };
        calls.map(signature).collect()
    }
}

fn mint(address: &str) -> Address {
    address.parse().unwrap()
}

fn swap(signature: &str, lamports: Option<u64>) -> Buy {
    let case = &section(FIXTURE, "alerts")[0];
    Buy { signature: signature.into(), lamports, ..buy(&case["buy"]) }
}

/// A swap of a user, with the amount in units of 6 decimals.
fn own_swap(signature: &str, paid: Address, amount: u64) -> OpenSwap {
    let token = |mint, ticker: &str| Token { mint, ticker: ticker.into(), decimals: 6, native: false };
    OpenSwap {
        id: "quote".into(),
        owner: Address([7; 32]),
        at: None,
        plan: SwapPlan {
            kind: SwapKind::Swap,
            from: token(paid, "USDC"),
            to: token(mint(MINT), "TIMBA"),
            amount,
            amount_out: 75_000_000_000,
            fee: SwapFee::default(),
            sponsor: None,
        },
        signed: Some(Prepared {
            signature: signature.into(),
            wire: "wire".into(),
            blockhash: "hash".into(),
            last_valid_block_height: 1,
        }),
        told: false,
        created_at: 1,
    }
}

const SECOND: Duration = Duration::from_secs(1);

#[tokio::test(start_paused = true)]
async fn new_buys_of_the_token_of_a_chat_are_posted_once() {
    let world = world();
    world.alerts(CHAT, |alerts| alerts.enabled = true);
    world.alerts(-200, |alerts| alerts.enabled = false);
    world.alerts(-300, |alerts| (alerts.enabled, alerts.token_mint) = (true, Some(OTHER.into())));
    world.alerts(-400, |alerts| (alerts.enabled, alerts.token_mint) = (true, Some("no address".into())));
    world.trades("pool", [trade("old", "1", NEVER), trade("new", "1", LATER)]);
    let job = world.start();
    tokio::time::sleep(SECOND).await;
    assert_eq!(world.posted(CHAT), ["new"], "a buy from before the start is no news");

    let mut trades = ["old", "new", "sale", "third", "fourth"].map(|signature| trade(signature, "1", NEVER));
    let sale = &mut trades[2]["attributes"];
    (sale["from_token_address"], sale["to_token_address"]) = (json!(MINT), json!(WRAPPED_SOL_MINT));
    world.trades("pool", trades);
    tokio::time::sleep(18 * SECOND).await;
    assert_eq!(world.polled(), ["pool"]);
    tokio::time::sleep(2 * SECOND).await;
    assert_eq!(world.polled(), ["pool", "pool"]);
    assert_eq!(world.posted(CHAT), ["new", "third", "fourth"], "the time of a trade can be behind");
    assert_eq!(world.tg.calls("sendMessage").len(), 3);

    world.shutdown.trigger();
    job.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_alert_has_its_details_and_a_button() {
    let world = world();
    world.app.tg.identify().await.unwrap();
    world.http.json("/price/v3", 200, json!({ WRAPPED_SOL_MINT.to_base58(): { "usdPrice": 150.0 } }));
    world.chain.rpc.on(|_, method, _| {
        let transaction = json!({ "slot": 1, "meta": { "err": null, "preTokenBalances": [] }, "transaction": {} });
        (method == "getTransaction").then_some(Ok(transaction))
    });
    world.alerts(CHAT, |alerts| alerts.enabled = true);
    post(&world.app, &swap("signature", Some(1_000_000_000))).await.unwrap();
    let calls = world.tg.calls("sendMessage");
    let text = calls[0]["text"].as_str().unwrap();
    for part in ["BUY - Timba", "<code>1</code> SOL ($150)", "Price: $0.0021 | ", "\nNew Holder!"] {
        assert!(text.contains(part), "{part} in {text}");
    }
    assert_eq!(calls[0]["parse_mode"], "HTML");
    assert_eq!(calls[0]["link_preview_options"]["is_disabled"], true);
    let button = json!({ "text": "BUY TIMBA", "url": format!("https://t.me/timba_bot?start=ba_{MINT}") });
    assert_eq!(calls[0]["reply_markup"]["inline_keyboard"], json!([[button]]));
}

#[tokio::test(start_paused = true)]
async fn an_alert_shows_the_media_of_the_chat() {
    for (id, kind, method) in [
        (Some("file"), None, "sendVideo"),
        (Some("file"), Some(MediaType::Video), "sendVideo"),
        (Some(" file "), Some(MediaType::Photo), "sendPhoto"),
        (Some("file"), Some(MediaType::Animation), "sendAnimation"),
        (Some(NO_MEDIA), Some(MediaType::Photo), "sendMessage"),
        (Some(" "), Some(MediaType::Photo), "sendMessage"),
        (None, Some(MediaType::Photo), "sendMessage"),
    ] {
        let world = world();
        world.alerts(CHAT, |alerts| {
            (alerts.enabled, alerts.media_file_id, alerts.media_type) = (true, id.map(str::to_string), kind);
        });
        post(&world.app, &swap("signature", None)).await.unwrap();
        assert_eq!(world.tg.methods(), [method], "{id:?} {kind:?}");
        if method != "sendMessage" {
            let call = &world.tg.calls(method)[0];
            assert_eq!(call[method[4..].to_lowercase().as_str()], "file");
            assert!(call["caption"].as_str().unwrap().contains("BUY - "));
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_chat_gets_a_buy_once_from_both_sources() {
    let world = world();
    world.alerts(CHAT, |alerts| alerts.enabled = true);
    let mut swap = own_swap("own", mint(OTHER), 2_500_000);
    announce_swap(&world.app, &swap);
    tokio::time::sleep(SECOND).await;
    let text = world.tg.calls("sendMessage")[0]["text"].to_string();
    for part in ["Spent: <code>2.5</code> USDC", "Got: <code>75K</code> TIMBA", "DEX: 🪐 Jupiter USDC"] {
        assert!(text.contains(part), "{part} in {text}");
    }

    world.alerts(-200, |alerts| alerts.enabled = true);
    world.trades("pool", [trade("own", "1", LATER)]);
    let _job = world.start();
    tokio::time::sleep(SECOND).await;
    assert_eq!(world.posted(CHAT), ["own"]);
    assert_eq!(world.posted(-200), ["own"], "another chat did not get it yet");

    announce_swap(&world.app, &own_swap("in-sol", WRAPPED_SOL_MINT, 2_000_000));
    tokio::time::sleep(SECOND).await;
    assert!(world.tg.calls("sendMessage")[2]["text"].to_string().contains("Spent: <code>0.002</code> SOL"));

    swap.plan.kind = SwapKind::Wrap;
    announce_swap(&world.app, &swap);
    let unsigned = OpenSwap { signed: None, ..own_swap("unsigned", WRAPPED_SOL_MINT, 1) };
    announce_swap(&world.app, &unsigned);
    tokio::time::sleep(SECOND).await;
    assert_eq!(world.tg.calls("sendMessage").len(), 4);
    world.shutdown.trigger();
}

#[tokio::test(start_paused = true)]
async fn a_buy_is_known_for_an_hour() {
    let world = world();
    world.alerts(CHAT, |alerts| alerts.enabled = true);
    for wait in [59 * 60, 60] {
        post(&world.app, &swap("signature", None)).await.unwrap();
        tokio::time::sleep(wait * SECOND).await;
    }
    assert_eq!(world.posted(CHAT).len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_chat_gets_only_big_buys_and_few_of_them() {
    let world = world();
    world.alerts(CHAT, |alerts| (alerts.enabled, alerts.min_sol_lamports) = (true, Some(50_000_000)));
    for (index, lamports) in [Some(49_999_999), None, Some(50_000_000)].into_iter().enumerate() {
        post(&world.app, &swap(&index.to_string(), lamports)).await.unwrap();
    }
    assert_eq!(world.posted(CHAT), ["2"], "a small buy does not count for the limit");
    for index in 3..20 {
        post(&world.app, &swap(&index.to_string(), Some(50_000_000))).await.unwrap();
    }
    assert_eq!(world.posted(CHAT).len(), 10);
    tokio::time::sleep(60 * SECOND).await;
    post(&world.app, &swap("later", Some(50_000_000))).await.unwrap();
    assert_eq!(world.posted(CHAT).last().unwrap(), "later");
}

#[tokio::test(start_paused = true)]
async fn a_problem_in_one_chat_does_not_stop_the_others() {
    let world = world();
    world.alerts(-200, |alerts| alerts.enabled = true);
    world.alerts(CHAT, |alerts| alerts.enabled = true);
    world.tg.refuse("sendMessage", 403, "Forbidden: bot was kicked from the supergroup chat");
    post(&world.app, &swap("signature", None)).await.unwrap();
    assert_eq!(world.tg.calls("sendMessage").len(), 2);

    // An alert that waits for 2 minutes is no news.
    world.alerts(CHAT, |alerts| alerts.enabled = false);
    [50, 50, 20].into_iter().for_each(|wait| world.tg.limit("sendMessage", wait));
    post(&world.app, &swap("late", None)).await.unwrap();
    assert_eq!(world.posted(-200), ["signature", "late", "late", "late"]);

    rusqlite::Connection::open(world.dir.path().join("chat-settings.sqlite"))
        .unwrap()
        .execute_batch("DROP TABLE chat_buy_alerts")
        .unwrap();
    announce(&world.app, swap("broken", None));
    assert!(world.app.tasks.wait_idle(SECOND).await);
    assert_eq!(world.tg.calls("sendMessage").len(), 5);
}

#[tokio::test(start_paused = true)]
async fn the_chain_says_who_is_new() {
    let world = world();
    let balance = |mint: &str, owner: &str, amount: &str| json!({ "mint": mint, "owner": owner, "uiTokenAmount": { "amount": amount } });
    let answer = Arc::new(Mutex::new(Ok(Value::Null)));
    let answers = answer.clone();
    world.chain.rpc.on(move |_, method, _| (method == "getTransaction").then(|| answers.lock().unwrap().clone()));
    let with = |balances: Value| json!({ "slot": 1, "meta": { "preTokenBalances": balances }, "transaction": {} });
    let broken = timba_runtime::solana::rpc::RpcError::json_rpc(-32602, "broken");
    for (given, wanted) in [
        (Err(broken), None),
        (Ok(Value::Null), None),
        (Ok(with(Value::Null)), None),
        (Ok(with(json!([]))), Some(true)),
        (Ok(with(json!([balance(MINT, TRADER, "1")]))), Some(false)),
        (Ok(with(json!([balance(MINT, TRADER, "0")]))), Some(true)),
        (Ok(with(json!([balance(MINT, TRADER, "0"), balance(MINT, TRADER, "7")]))), Some(false)),
        (Ok(with(json!([balance(OTHER, TRADER, "1"), balance(MINT, OTHER, "1")]))), Some(true)),
    ] {
        *answer.lock().unwrap() = given;
        assert_eq!(is_new_holder(&world.app, &swap("signature", None)).await, wanted);
    }
}

#[tokio::test(start_paused = true)]
async fn all_pools_have_their_turn() {
    let world = world();
    world.alerts(CHAT, |alerts| alerts.enabled = true);
    world.alerts(-200, |alerts| (alerts.enabled, alerts.token_mint) = (true, Some(OTHER.into())));
    world.market(|market| {
        market.pools.insert(MINT.into(), vec!["a".into(), "b/c".into()]);
        market.pools.insert(OTHER.into(), vec!["d".into()]);
    });
    let _job = world.start();
    tokio::time::sleep(90 * SECOND).await;
    let polled = world.polled();
    let (first, rest) = polled.split_at(3);
    assert_eq!(first.iter().collect::<std::collections::BTreeSet<_>>().len(), 3, "{polled:?}");
    assert_eq!(rest, &first[..2]);
    assert!(polled.contains(&"b%2Fc".to_string()));

    // A pool that is gone leaves the queue, and a new one goes to its end.
    world.market(|market| {
        market.pools.insert(MINT.into(), vec!["new".into(), "a".into()]);
    });
    tokio::time::sleep(120 * SECOND).await;
    let polled = world.polled();
    assert_eq!(polled[polled.len() - 3..].iter().collect::<std::collections::BTreeSet<_>>().len(), 3);
    assert!(polled[polled.len() - 3..].contains(&"new".to_string()), "{polled:?}");

    // Without DexScreener, the known pools stay.
    world.market(|market| market.is_down = true);
    tokio::time::sleep(120 * SECOND).await;
    assert_eq!(world.polled().len(), polled.len() + 6);
    world.shutdown.trigger();
}

#[tokio::test(start_paused = true)]
async fn the_feed_stays_well_below_the_limit_of_gecko_terminal() {
    let world = world();
    world.alerts(CHAT, |alerts| alerts.enabled = true);
    let _job = world.start();
    for minute in 1..=10 {
        let before = world.polled().len();
        tokio::time::sleep(60 * SECOND).await;
        let asked = world.polled().len() - before;
        // It refused the seventh request in a row with 10 seconds between them.
        assert!((2..=4).contains(&asked), "{asked} requests in minute {minute}");
    }
    world.shutdown.trigger();
}

#[tokio::test(start_paused = true)]
async fn a_buy_during_a_refusal_is_posted_once_after_it() {
    let world = world();
    world.alerts(CHAT, |alerts| alerts.enabled = true);
    let _job = world.start();
    tokio::time::sleep(SECOND).await;
    world.market(|market| market.failures.push(response(429, &[("retry-after", "0")], &json!({}))));
    tokio::time::sleep(20 * SECOND).await;
    world.trades("pool", [trade("missed", "1", NEVER)]);
    tokio::time::sleep(58 * SECOND).await;
    assert_eq!((world.polled().len(), world.posted(CHAT)), (2, Vec::new()));
    tokio::time::sleep(40 * SECOND).await;
    assert_eq!((world.polled().len(), world.posted(CHAT)), (4, vec!["missed".to_string()]));
    world.shutdown.trigger();
}

#[tokio::test(start_paused = true)]
async fn the_feed_follows_the_settings() {
    let world = world();
    let _job = world.start();
    tokio::time::sleep(60 * SECOND).await;
    assert!(world.http.requests.lock().unwrap().is_empty(), "nobody wants alerts");

    world.alerts(CHAT, |alerts| alerts.enabled = true);
    world.app.states.services.buy_alerts.changed();
    tokio::time::sleep(SECOND).await;
    assert_eq!(world.polled(), ["pool"]);

    // A token that stays keeps what the bot knows about it.
    world.trades("pool", [trade("news", "1", NEVER)]);
    world.alerts(-200, |alerts| (alerts.enabled, alerts.token_mint) = (true, Some(OTHER.into())));
    world.app.states.services.buy_alerts.changed();
    tokio::time::sleep(20 * SECOND).await;
    assert_eq!(world.posted(CHAT), ["news"]);

    // A token that comes back starts again.
    world.alerts(CHAT, |alerts| alerts.enabled = false);
    world.app.states.services.buy_alerts.changed();
    tokio::time::sleep(30 * SECOND).await;
    assert_eq!(world.polled().len(), 2);
    world.trades("pool", [trade("missed", "1", NEVER)]);
    world.alerts(CHAT, |alerts| alerts.enabled = true);
    world.app.states.services.buy_alerts.changed();
    tokio::time::sleep(30 * SECOND).await;
    assert!(world.polled().len() > 2);
    assert_eq!(world.posted(CHAT), ["news"]);
    world.shutdown.trigger();
}

#[tokio::test(start_paused = true)]
async fn a_pool_forgets_only_old_trades() {
    let world = world();
    let mut feed = Feed::new();
    feed.watch(IndexSet::from([mint(MINT)]));
    let mut poll = async |numbers: std::ops::Range<u32>| {
        world.trades("pool", numbers.map(|number| trade(&number.to_string(), "1", NEVER)));
        feed.poll(&world.app).await.len()
    };
    assert_eq!(poll(0..400).await, 0);
    assert_eq!(poll(0..401).await, 1);
    assert_eq!(poll(1..401).await, 0);
    assert_eq!(poll(0..1).await, 1);
}

#[tokio::test(start_paused = true)]
async fn the_feed_slows_down_after_failures() {
    let world = world();
    let mut feed = Feed::new();
    feed.watch(IndexSet::from([mint(MINT)]));
    let mut pause = async |failure: Option<Result<Response, HttpError>>| {
        world.market(|market| market.failures.extend(failure));
        assert!(feed.poll(&world.app).await.is_empty());
        let pause = feed.next.duration_since(Instant::now());
        tokio::time::sleep_until(feed.next).await;
        pause.as_secs()
    };
    let limited = |after: Option<&str>| {
        let headers: Vec<(&str, &str)> = after.into_iter().map(|after| ("Retry-After", after)).collect();
        Some(response(429, &headers, &json!({})))
    };
    let mut other = [
        Err(HttpError::Timeout { host: "api.geckoterminal.com".into() }),
        response(500, &[], &json!({ "data": [] })),
        response(200, &[], &json!({ "data": null })),
        Ok(Response { status: 200, headers: Vec::new(), body: b"<html>".to_vec() }),
        response(404, &[], &json!({})),
        response(404, &[], &json!({})),
    ]
    .into_iter()
    .map(Some);
    let mut pauses = Vec::new();
    for failure in other.by_ref() {
        pauses.push(pause(failure).await);
    }
    assert_eq!(pauses, [20, 40, 80, 160, 160, 160]);
    assert_eq!(pause(None).await, 20);

    assert_eq!(pause(limited(None)).await, 60);
    assert_eq!(pause(None).await, 20);
    assert_eq!(pause(limited(Some("0"))).await, 120, "the last refusal was a moment ago");
    assert_eq!(pause(limited(Some("400"))).await, 400);
    assert_eq!(pause(limited(None)).await, 300);
    assert_eq!(pause(limited(None)).await, 300);
    assert_eq!(pause(limited(Some("99999999999"))).await, 86_400);
    for (answers, wait) in [(15, 300), (16, 60)] {
        for _ in 0..answers {
            assert_eq!(pause(None).await, 20);
        }
        assert_eq!(pause(limited(None)).await, wait, "all was well for {answers} answers");
    }
}

#[test]
fn a_chat_watches_its_own_token_first() {
    let bot = DefaultToken { mint: "bot".into(), ticker: "BOT".into() };
    let chat = ChatToken {
        chat_id: 1,
        token_mint: "chat".into(),
        token_ticker: "CHAT".into(),
        set_by_telegram_id: "7".into(),
        set_at: 1,
    };
    let alerts = |mint: &str, ticker: Option<&str>| BuyAlerts {
        token_mint: Some(mint.into()),
        token_ticker: ticker.map(str::to_string),
        ..BuyAlerts::default()
    };
    assert_eq!(watched_token(None, None, &bot), ("bot", "BOT"));
    assert_eq!(watched_token(Some(&BuyAlerts::default()), Some(&chat), &bot), ("chat", "CHAT"));
    assert_eq!(watched_token(Some(&alerts(" ", Some("X"))), Some(&chat), &bot), ("chat", "CHAT"));
    assert_eq!(watched_token(Some(&alerts(" own ", Some(" OWN "))), Some(&chat), &bot), ("own", "OWN"));
    assert_eq!(watched_token(Some(&alerts("own", Some(" "))), None, &bot), ("own", "TOKEN"));
    assert_eq!(watched_token(Some(&alerts("own", None)), None, &bot), ("own", "TOKEN"));
}

#[test]
fn a_minimum_of_nothing_is_off() {
    assert_eq!([None, Some(0)].map(minimum_label), ["Off", "Off"]);
    let amounts = [1, 50_000_000, 1_000_000_000, 10_000_000_000_000].map(|lamports| minimum_label(Some(lamports)));
    assert_eq!(amounts, ["0.000000001 SOL", "0.05 SOL", "1 SOL", "10000 SOL"]);
}
