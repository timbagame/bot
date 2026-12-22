use std::sync::Mutex;
use std::time::Duration;

use rusqlite::Connection;
use serde_json::{json, Value};
use timba_runtime::Shutdown;

use super::fixedfloat::{invoice_asks_for, Budget};
use super::market::Market;
use super::orders::is_payable;
use super::*;
use crate::config;
use crate::handlers::services::detach_deposit;
use crate::http::{HttpError, Response};
use crate::router::route;
use crate::store::lightning::Order;
use crate::testing::{message, section, test_app, test_app_with, TestApp};

const FIXTURE: &str = include_str!("../../../../fixtures/deposits/deposits.json");
const OWNER: u64 = 7;
const PAYMENT: &str = "5payment";

/// FixedFloat, with one order at most.
struct Provider {
    wallet: String,
    /// Fields of an order that differ from what the bot asked for.
    order: Value,
    status: &'static str,
    /// What `create` and `order` answer instead of an order.
    answer: Option<Result<Response, HttpError>>,
    price: Value,
    /// Whether the provider takes Lightning payments and pays in SOL.
    is_open: [Value; 2],
    created: usize,
}

struct World {
    test: TestApp,
    provider: Arc<Mutex<Provider>>,
}

impl std::ops::Deref for World {
    type Target = TestApp;

    fn deref(&self) -> &TestApp {
        &self.test
    }
}

fn response(status: u16, body: Value) -> Result<Response, HttpError> {
    Ok(Response { status, headers: Vec::new(), body: body.to_string().into_bytes() })
}

fn data(data: Value) -> Result<Response, HttpError> {
    response(200, json!({ "code": 0, "msg": "OK", "data": data }))
}

/// Puts the fields of `change` into `value`, at any depth.
fn merge(value: &mut Value, change: &Value) {
    match change.as_object() {
        Some(fields) => fields.iter().for_each(|(name, field)| merge(&mut value[name], field)),
        None => *value = change.clone(),
    }
}

impl Provider {
    /// Bitcoin costs $100,000. The limits are $5 and $10,000.
    fn answer(&mut self, method: &str, params: &Value) -> Result<Response, HttpError> {
        let amount = params["amount"].as_str().unwrap_or("0.00020000").to_string();
        match method {
            "ccies" => data(json!([
                { "code": "BTCLN", "coin": "BTC", "network": "LN", "recv": self.is_open[0], "send": 1 },
                { "code": "SOL", "coin": "SOL", "network": "SOL", "recv": 1, "send": self.is_open[1] },
            ])),
            "price" => {
                let usd = amount.parse::<f64>().unwrap() * 100_000.0;
                let from = json!({ "code": "BTCLN", "amount": amount, "min": 0.00005, "max": "0.1", "usd": usd });
                let mut price = json!({ "from": from, "to": { "code": "SOL", "amount": "0.13200000" }, "errors": [] });
                merge(&mut price, &self.price);
                data(price)
            }
            _ => {
                self.created += usize::from(method == "create");
                if let Some(answer) = self.answer.clone() {
                    return answer;
                }
                let address = json!(params["toAddress"].as_str().unwrap_or(&self.wallet));
                let mut order = json!({
                    "id": "ABC123", "type": "float", "status": self.status, "time": { "expiration": 4_000_000_000_u64 },
                    "from": { "code": "BTCLN", "amount": amount, "address": "lnbc200u1invoice", "tx": { "id": null } },
                    "to": { "code": "SOL", "amount": "0.13200000", "address": address, "tx": { "id": null, "amount": null } },
                });
                if method == "create" {
                    order["token"] = json!("order-token");
                }
                merge(&mut order, &self.order);
                data(order)
            }
        }
    }
}

fn world() -> World {
    let test = test_app_with(|config| {
        let (key, secret, refcode) = ("api-key".into(), "api-secret".into(), "timba".into());
        config.lightning = Some(config::Lightning { key, secret, refcode });
    });
    let provider = Arc::new(Mutex::new(Provider {
        wallet: test.app.wallet.address(OWNER).unwrap().to_base58(),
        order: json!({}),
        status: "NEW",
        answer: None,
        price: json!({}),
        is_open: [json!(1), json!(true)],
        created: 0,
    }));
    let answers = provider.clone();
    test.http.on(move |request| {
        let method = request.url.strip_prefix("https://ff.io/api/v2/")?;
        let params = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
        Some(answers.lock().unwrap().answer(method, &params))
    });
    World { test, provider }
}

impl World {
    fn provider(&self, change: impl FnOnce(&mut Provider)) {
        change(&mut self.provider.lock().unwrap());
    }

    fn wallet(&self) -> String {
        self.app.wallet.address(OWNER).unwrap().to_base58()
    }

    fn journal(&self) -> &Journal {
        self.app.stores.lightning.as_ref().unwrap()
    }

    fn sql(&self, sql: &str) {
        Connection::open(self.dir.path().join("lightning.sqlite")).unwrap().execute_batch(sql).unwrap();
    }

    fn read(&self, sql: &str) -> String {
        let conn = Connection::open(self.dir.path().join("lightning.sqlite")).unwrap();
        conn.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    /// The user starts again later, without any deposit.
    async fn clear(&self) {
        tokio::time::sleep(Duration::from_secs(60)).await;
        self.sql("DELETE FROM lightning_deposits");
        self.provider(|provider| {
            (provider.status, provider.order, provider.answer, provider.created) = ("NEW", json!({}), None, 0);
        });
        self.http.requests.lock().unwrap().clear();
    }

    fn state(&self) -> String {
        self.read("SELECT state FROM lightning_deposits ORDER BY rowid DESC LIMIT 1")
    }

    fn id(&self) -> String {
        self.read("SELECT id FROM lightning_deposits ORDER BY rowid DESC LIMIT 1")
    }

    fn deposit(&self) -> Deposit {
        self.journal().deposit(&self.id()).unwrap().unwrap()
    }

    /// A quote for $20, shown in message 5.
    async fn quote(&self) {
        self.tap("ln_usd:20").await;
        assert_eq!(self.state(), "quoted");
    }

    async fn order(&self, action: OrderAction) {
        let name = match action {
            OrderAction::Create => "create",
            OrderAction::Status => "status",
            OrderAction::Cancel => "cancel",
        };
        self.tap(&format!("ln_{name}:{}", self.id())).await;
    }

    /// The user presses a button under message 5.
    async fn tap(&self, data: &str) {
        route(&self.press(data, false)).await;
    }

    /// An order for $20 whose invoice the user sees in message 5.
    async fn invoice(&self) {
        self.quote().await;
        self.order(OrderAction::Create).await;
        assert_eq!(self.state(), "active");
    }

    /// One round of the job, with every deposit due.
    async fn follow(&self) {
        self.sql("UPDATE lightning_deposits SET nextPoll = 0");
        Lightning::new(&self.app).unwrap().follow().await.unwrap();
    }

    /// The next look at the deposit is `wait` milliseconds after a change since `before`.
    #[track_caller]
    fn assert_next(&self, before: i64, wait: i64) {
        let next: i64 = self.read("SELECT CAST(nextPoll AS TEXT) FROM lightning_deposits").parse().unwrap();
        assert!((before + wait..=now_ms() + wait).contains(&next), "{next}");
    }

    /// The chain has the payment of FixedFloat, with these balances of the wallet.
    fn pay(&self, change: Value) {
        let mut transaction = json!({
            "slot": 1,
            "meta": { "err": null, "preBalances": [9, 5], "postBalances": [1, 132_000_005] },
            "transaction": { "message": { "accountKeys": ["treasury", self.wallet()] } },
            "version": 1,
        });
        merge(&mut transaction, &change);
        self.chain.rpc.on(move |_, method, params| {
            (method == "getTransaction" && params[0] == PAYMENT).then(|| Ok(transaction.clone()))
        });
    }

    /// FixedFloat says that it sent the SOL.
    fn done(&self) {
        self.provider(|provider| {
            provider.status = "DONE";
            provider.order = json!({ "to": { "tx": { "id": PAYMENT, "amount": "0.13200000" } } });
        });
    }

    fn last(&self, method: &str) -> Value {
        self.tg.calls(method).pop().unwrap_or_default()
    }

    /// The text of the card in message 5.
    fn card(&self) -> String {
        self.last("editMessageText")["text"].as_str().unwrap_or_default().to_string()
    }

    fn asked(&self, method: &str) -> usize {
        self.http.requests.lock().unwrap().iter().filter(|request| request.url.ends_with(method)).count()
    }
}

/// The labels of the buttons of a call.
fn labels(call: &Value) -> Vec<Vec<String>> {
    let rows = call["reply_markup"]["inline_keyboard"].as_array().unwrap().iter();
    let label = |button: &Value| button["text"].as_str().unwrap().to_string();
    rows.map(|row| row.as_array().unwrap().iter().map(label).collect()).collect()
}

// -- texts and numbers --------------------------------------------------------------------------

async fn assert_page(test: &TestApp, page: Outgoing, expected: &Value) {
    test.app.tg.send(OWNER as i64, page).await.unwrap();
    let sent = test.tg.calls("sendMessage").pop().unwrap();
    assert_eq!(sent["text"], expected["text"]);
    assert_eq!(sent["reply_markup"]["inline_keyboard"], expected["keyboard"], "{}", expected["text"]);
}

#[tokio::test]
async fn cards_look_the_same_as_before() {
    let test = test_app();
    for row in section(FIXTURE, "cards") {
        let fields = &row["deposit"];
        let text = |name: &str| fields[name].as_str().map(str::to_string);
        let order = Some(&fields["order"]).filter(|order| !order.is_null());
        let deposit = Deposit {
            id: text("id").unwrap(),
            owner: OWNER,
            destination: text("destination").unwrap(),
            sats: text("sats").unwrap().parse().unwrap(),
            quoted_sol: text("quotedSol").unwrap(),
            pay_usd: text("payUsd"),
            receive_usd: text("receiveUsd"),
            state: DepositState::parse(&text("state").unwrap()).unwrap(),
            created: 0,
            order: order.map(|order| serde_json::from_value::<Order>(order.clone()).unwrap()),
            attempts: 0,
            message_id: None,
        };
        assert_page(&test, text::card(&deposit, now_ms()), &row["page"]).await;
    }
    let methods = section(FIXTURE, "methods");
    assert_page(&test, text::methods(true), &methods[0]).await;
    assert_page(&test, text::methods(false), &methods[1]).await;
}

#[tokio::test]
async fn dollars_buy_the_same_sats_as_before() {
    let test = test_app();
    for row in section(FIXTURE, "markets") {
        let number = |name: &str| row[name].as_u64().unwrap();
        let market = Market::new(row["usd"].as_str(), number("sample"), number("minSats"), number("maxSats")).unwrap();
        assert_page(&test, text::amounts(&market, None), &row["page"]).await;
        assert_page(&test, text::amounts(&market, Some("Pick <another> amount & try again.")), &row["refused"]).await;
        for typed in row["typed"].as_array().unwrap() {
            let text = typed["text"].as_str().unwrap();
            match market.sats_for(text) {
                Ok(sats) => {
                    // The old numbers can be one sat too high, because of rounding.
                    let before: u64 = typed["sats"].as_str().expect(text).parse().unwrap();
                    assert!(before == sats || before == sats + 1, "{text}: {sats}, before {before}");
                }
                Err(problem) => assert_eq!(typed["problem"], problem, "{text}"),
            }
        }
    }
}

#[test]
fn a_market_needs_a_price_and_limits() {
    let market = |usd, min, max| Market::new(usd, 100_000, min, max);
    assert!(market(Some("100"), 5, 5).is_some());
    for usd in [None, Some("0"), Some("0.000000001"), Some("x"), Some(""), Some("1.é")] {
        assert_eq!(market(usd, 5, 6), None, "{usd:?}");
    }
    assert_eq!(market(Some("100"), 6, 5), None);
    // More digits than count, and more money than exists.
    let exact = market(Some("100.00000000"), 1, 100_000).unwrap();
    assert_eq!(market(Some("100.000000009"), 1, 100_000), Some(exact));
    let huge = Market::new(Some("184467440737.0"), 1, market::MAX_SATS, market::MAX_SATS).unwrap();
    assert_eq!((huge.min_cents(), huge.max_cents(), huge.offers().len()), (u64::MAX, u64::MAX, 1));
    assert_eq!(market::dollars(123_456_705), "$1,234,567.05");
}

#[test]
fn an_invoice_names_its_amount() {
    for row in section(FIXTURE, "invoices") {
        let invoice = row["invoice"].as_str().unwrap();
        let sats = row["sats"].as_str().unwrap().parse().unwrap();
        assert_eq!(row["matches"], invoice_asks_for(invoice, sats), "{invoice}");
    }
}

// -- the provider ---------------------------------------------------------------------------------

#[tokio::test]
async fn requests_are_signed() {
    let world = world();
    world.invoice().await;
    let requests = world.http.requests.lock().unwrap();
    let create = requests.iter().find(|request| request.url == "https://ff.io/api/v2/create").unwrap();
    let body = String::from_utf8(create.body.clone().unwrap()).unwrap();
    let wallet = world.wallet();
    assert_eq!(
        body,
        format!(
            "{{\"fromCcy\":\"BTCLN\",\"toCcy\":\"SOL\",\"amount\":\"0.00020000\",\"direction\":\"from\",\
            \"type\":\"float\",\"refcode\":\"timba\",\"afftax\":0.5,\"toAddress\":\"{wallet}\"}}"
        )
    );
    let ccies = requests.iter().find(|request| request.url == "https://ff.io/api/v2/ccies").unwrap();
    // printf '{}' | openssl dgst -sha256 -hmac api-secret
    let sign = "2695b7aa849623ea23f73e48c424d93480a18080eb44c326aa76bc9954327af8";
    let header = |name: &str, value: &str| (name.to_string(), value.to_string());
    let headers = [
        header("content-type", "application/json; charset=UTF-8"),
        header("x-api-key", "api-key"),
        header("x-api-sign", sign),
    ];
    assert_eq!((ccies.headers.as_slice(), ccies.body.as_deref()), (&headers[..], Some(&b"{}"[..])));
    assert_eq!((ccies.method.as_str(), ccies.timeout), ("POST", Duration::from_secs(15)));
}

#[tokio::test(start_paused = true)]
async fn requests_stay_below_the_limit_of_the_provider() {
    let budget = Budget::default();
    assert!((0..4).all(|_| budget.spend(50)));
    assert!(!budget.spend(1));
    tokio::time::sleep(Duration::from_millis(59_999)).await;
    assert!(!budget.spend(1));
    tokio::time::sleep(Duration::from_millis(1)).await;
    assert!(budget.spend(199) && !budget.spend(2) && budget.spend(1));

    let world = world();
    world.app.states.services.deposits.budget.spend(200);
    show_lightning_deposit(&world.press("x", false)).await.unwrap();
    assert_eq!(world.card(), "Unable to get a quote right now. Please try again shortly.");
    assert_eq!(world.asked("ccies"), 0);
    tokio::time::sleep(Duration::from_secs(60)).await;
    world.app.states.services.deposits.budget.spend(198);
    choose_lightning_amount(&world.press("x", false), "20").await.unwrap();
    assert_eq!(world.card(), "Unable to get a quote right now. Please try again shortly.");
    assert_eq!((world.asked("ccies"), world.asked("price")), (1, 1), "the limits need another request");
}

#[tokio::test]
async fn a_market_that_makes_no_sense_gives_no_quote() {
    let world = world();
    let unclear = "Unable to get a quote right now. Please try again shortly.";
    for price in [
        json!({ "from": { "code": "BTC" } }),
        json!({ "to": { "code": "SOLANA" } }),
        json!({ "to": { "amount": "1e5" } }),
        json!({ "to": { "amount": "1." } }),
        json!({ "to": { "usd": "$5" } }),
        json!({ "from": { "usd": null } }),
        json!({ "from": { "usd": "-1" } }),
        json!({ "from": { "min": "0" } }),
        json!({ "from": { "min": "0.2" } }),
        json!({ "from": { "max": "21000001" } }),
        json!({ "from": { "max": "x" } }),
        json!({ "errors": ["LIMIT_MIN", "MAINTENANCE_TO"] }),
        json!({ "errors": "none" }),
    ] {
        world.provider(|provider| provider.price = price.clone());
        show_lightning_deposit(&world.press("x", false)).await.unwrap();
        assert_eq!(world.card(), unclear, "{price}");
        assert_eq!(labels(&world.last("editMessageText")), [["🔁 Retry"], ["← Deposit"]]);
    }
    for error in ["LIMIT_MIN", "LIMIT_MAX"] {
        world.provider(|provider| provider.price = json!({ "errors": [error] }));
        show_lightning_deposit(&world.press("x", false)).await.unwrap();
        assert!(world.card().ends_with("Limits: $5.00 to $10,000.00"), "{error}");
    }
    world.provider(|provider| provider.price = json!({ "from": { "min": 0.000005 } }));
    show_lightning_deposit(&world.press("x", false)).await.unwrap();
    assert!(world.card().ends_with("Limits: $0.50 to $10,000.00"), "{}", world.card());
    let on = || json!(1);
    for is_open in [[json!(0), on()], [on(), json!(0)], [json!(false), on()], [on(), json!("1")], [json!(null), on()]] {
        world.provider(|provider| provider.is_open = is_open);
        show_lightning_deposit(&world.press("x", false)).await.unwrap();
        assert_eq!(world.card(), "Lightning deposits are temporarily unavailable.");
        assert_eq!(labels(&world.last("editMessageText")), [["🔁 Retry"], ["← Deposit"]]);
    }
}

// -- the menu -------------------------------------------------------------------------------------

#[tokio::test]
async fn deposits_need_a_private_chat() {
    let world = world();
    let hint = "Open a private chat with the bot to deposit.";
    show_deposit_menu(&world.message("/deposit", true)).await.unwrap();
    let reply = world.last("sendMessage");
    assert_eq!((&reply["text"], &reply["ephemeral_message_parameters"]["receiver_user_id"]), (&json!(hint), &json!(7)));
    show_deposit_menu(&world.press("x", true)).await.unwrap();
    show_solana_deposit(&world.press("x", true)).await.unwrap();
    show_lightning_deposit(&world.press("x", true)).await.unwrap();
    choose_lightning_amount(&world.press("x", true), "20").await.unwrap();
    ask_lightning_amount(&world.press("x", true)).await.unwrap();
    lightning_order(&world.press("x", true), OrderAction::Create, "x").await.unwrap();
    let answers = world.tg.calls("answerCallbackQuery");
    assert_eq!(answers, vec![json!({ "callback_query_id": "cb1", "text": hint }); 6]);
    assert_eq!(world.tg.methods().len(), 7);
}

#[tokio::test]
async fn the_menu_offers_what_is_on() {
    let world = world();
    route(&world.message("/deposit", false)).await;
    let menu = world.last("sendMessage");
    assert_eq!(menu["text"], "💰 <b>Deposit</b>\n\nChoose a deposit method.");
    assert_eq!(labels(&menu), [vec!["◎ Solana", "⚡ Lightning"], vec!["← Wallet"]]);
    assert_eq!(menu.get("reply_parameters"), None);

    let test = test_app();
    show_deposit_menu(&test.press("x", false)).await.unwrap();
    assert_eq!(labels(&test.tg.calls("editMessageText")[0]), [["◎ Solana"], ["← Wallet"]]);
    show_lightning_deposit(&test.press("x", false)).await.unwrap();
    choose_lightning_amount(&test.press("x", false), "20").await.unwrap();
    ask_lightning_amount(&test.press("x", false)).await.unwrap();
    lightning_order(&test.press("x", false), OrderAction::Status, "x").await.unwrap();
    let off = test.tg.calls("editMessageText")[1..].to_vec();
    assert_eq!(off.len(), 4);
    for page in off {
        assert_eq!(page["text"], "Lightning deposits are temporarily unavailable.");
        assert_eq!(labels(&page), [["◎ Solana"], ["← Wallet"]]);
    }
    assert!(open_deposits(&test.app).is_err() && abandon_deposit(&test.app, "x", "said").is_err());
}

#[tokio::test]
async fn the_address_is_also_a_picture() {
    let world = world();
    world.tap("deposit_solana").await;
    let wallet = world.wallet();
    let page = world.last("editMessageMedia");
    let caption = format!(
        "◎ <b>Deposit on Solana</b>\n\nSend SOL or Solana tokens to this address.\n\n<code>{wallet}</code>\n\n\
        Tap the address to copy, or scan the QR code."
    );
    assert_eq!((&page["media"]["caption"], &page["message_id"]), (&json!(caption), &json!(5)));
    assert_eq!(labels(&page), [["← Deposit", "← Wallet"]]);

    let uploads = world.tg.uploads.lock().unwrap();
    let (_, photo) = &uploads[0];
    assert_eq!(photo.name, "solana-deposit.png");
    let mut reader = png::Decoder::new(std::io::Cursor::new(&photo.bytes)).read_info().unwrap();
    let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
    reader.next_frame(&mut pixels).unwrap();
    let side = reader.info().width as usize;
    let dark = (0..pixels.len()).filter(|at| pixels[*at] == 0);
    let (rows, columns) = (dark.clone().map(|at| at / side), dark.map(|at| at % side));
    let margin = (Some(48), Some(side - 49));
    assert_eq!([(rows.clone().min(), rows.max()), (columns.clone().min(), columns.max())], [margin; 2]);
    let mut picture = rqrr::PreparedImage::prepare_from_greyscale(side, side, |x, y| pixels[y * side + x]);
    assert_eq!(picture.detect_grids()[0].decode().unwrap().1, wallet);
}

#[tokio::test(start_paused = true)]
async fn a_photo_or_a_reply_gives_way_to_a_new_message() {
    let world = world();
    let press_under = |change: Value, text: bool| {
        let mut menu = message(5, "menu", false);
        if !text {
            menu.as_object_mut().unwrap().remove("text");
        }
        merge(&mut menu, &change);
        world.ctx(json!({ "update_id": 1, "callback_query": {
            "id": "cb1", "from": crate::testing::alice(), "chat_instance": "1", "data": "x", "message": menu,
        }}))
    };
    let size = json!({ "file_id": "f", "file_unique_id": "u", "width": 1, "height": 1 });
    let quote = json!({ "origin": { "type": "hidden_user", "sender_user_name": "Bob", "date": 1 } });
    for (change, text) in [
        (json!({ "photo": [size], "caption": "scan" }), false),
        (json!({ "reply_to_message": message(4, "/deposit", false) }), true),
        (json!({ "external_reply": quote }), true),
        (json!({ "date": 0 }), false),
    ] {
        world.tg.refuse("deleteMessage", 400, "Bad Request: message can't be deleted");
        world.tg.delay("deleteMessage", Duration::from_secs(9));
        let start = tokio::time::Instant::now();
        show_deposit_menu(&press_under(change, text)).await.unwrap();
        assert_eq!(start.elapsed(), Duration::ZERO, "nobody waits for the deletion");
        assert!(world.app.tasks.wait_idle(Duration::from_secs(10)).await);
        assert_eq!(world.tg.methods()[world.tg.methods().len() - 2..], ["sendMessage", "deleteMessage"]);
        assert_eq!(world.last("deleteMessage")["message_id"], 5);
        assert_eq!(world.last("sendMessage").get("reply_parameters"), None);
    }
    assert!(world.tg.calls("editMessageText").is_empty());
    show_deposit_menu(&press_under(json!({}), true)).await.unwrap();
    assert_eq!(world.tg.methods().last().unwrap(), "editMessageText");
}

// -- quotes ---------------------------------------------------------------------------------------

#[tokio::test]
async fn a_chosen_amount_becomes_a_quote() {
    let world = world();
    world.tap("wallet_lightning").await;
    let page = world.last("editMessageText");
    assert_eq!(
        page["text"],
        "⚡ <b>Deposit via Lightning</b>\n\nChoose an amount in USD.\nLimits: $5.00 to $10,000.00"
    );
    assert_eq!(labels(&page), [vec!["$10", "$25", "$50"], vec!["✏️ Custom Amount"], vec!["← Deposit"]]);
    world.tap("ln_quote:20").await;
    assert_eq!(world.last("editMessageText"), page, "sats are never read as dollars");

    world.quote().await;
    let deposit = world.deposit();
    assert_eq!((deposit.owner, deposit.sats, deposit.destination), (OWNER, 20_000, world.wallet()));
    assert_eq!((deposit.quoted_sol.as_str(), deposit.pay_usd.as_deref()), ("0.13200000", Some("20")));
    assert_eq!(deposit.message_id, Some(5));
    assert!(world.card().contains("You pay: 20,000 sats (≈ $20.00)\nYou receive: ≈ 0.13200000 SOL\n"));

    // Every way back to the amounts leads to the open quote, until the user cancels it.
    world.tap("wallet_lightning").await;
    world.tap("ln_custom").await;
    assert!(world.card().contains("You pay: 20,000 sats"));
    world.order(OrderAction::Cancel).await;
    assert_eq!((world.state().as_str(), world.last("editMessageText")), ("expired", page));
    world.tap("ln_custom").await;
    assert!(world.card().contains(text::AMOUNT_HINT), "{}", world.card());
    world.quote().await;
    world.tap("wallet_deposit").await;
    assert_eq!(world.state(), "expired");
}

#[tokio::test]
async fn a_quote_must_be_for_the_chosen_amount() {
    let world = world();
    // The market comes first, and the quote changes the answer.
    let provider = world.provider.clone();
    let (asked, answer) = (Arc::new(Mutex::new(0)), Arc::new(Mutex::new(Value::Null)));
    let (count, change) = (asked.clone(), answer.clone());
    world.http.on(move |request| {
        let params: Value = serde_json::from_slice(request.body.as_deref()?).ok()?;
        let is_quote = request.url.ends_with("/price") && params["amount"] != "0.00100000";
        *count.lock().unwrap() += usize::from(is_quote);
        is_quote.then(|| {
            let mut provider = provider.lock().unwrap();
            provider.price = change.lock().unwrap().clone();
            let quote = provider.answer("price", &params);
            provider.price = json!({});
            quote
        })
    });
    let limits = "The deposit limits have changed. Choose another amount.\n\nChoose an amount in USD.";
    let unclear = "Unable to get a quote right now. Please try again shortly.\n\nChoose an amount in USD.";
    for (change, expected) in [
        (json!({ "from": { "min": "0.00020001" } }), limits),
        (json!({ "from": { "max": "0.00019999" } }), limits),
        (json!({ "from": { "amount": "0.00020001" } }), unclear),
        (json!({ "errors": ["LIMIT_MAX"] }), unclear),
    ] {
        *answer.lock().unwrap() = change.clone();
        choose_lightning_amount(&world.press("x", false), "20").await.unwrap();
        assert!(world.card().contains(expected), "{change}: {}", world.card());
    }
    for change in [json!({ "from": { "min": "0.0002" } }), json!({ "from": { "max": "0.0002" } })] {
        *answer.lock().unwrap() = change;
        world.quote().await;
        world.order(OrderAction::Cancel).await;
    }
    assert_eq!(*asked.lock().unwrap(), 6);
}

#[tokio::test]
async fn an_amount_can_be_typed() {
    let world = world();
    choose_lightning_amount(&world.press("x", false), "4").await.unwrap();
    let refused = "⚡ <b>Deposit via Lightning</b>\n\nChoose an amount between $5.00 and $10,000.00.\n\nChoose";
    assert!(world.card().starts_with(refused), "{}", world.card());
    ask_lightning_amount(&world.press("x", false)).await.unwrap();
    let page = world.last("editMessageText");
    assert_eq!(
        page["text"],
        "✏️ <b>Deposit amount</b>\n\nReply with an amount in USD, such as 20 or 20.50.\n\n\
        ⏱️ <i>Reply to this message with your input. This will timeout in 15 minutes</i>"
    );
    assert_eq!(labels(&page), [["← Back"]]);
    let at = MessageRef { chat_id: 7, message_id: 5 };
    let prompt = world.app.prompts.at(at).unwrap();
    assert_eq!(prompt, Prompt { at, owner: OWNER, kind: PromptKind::DepositUsd });

    // The prompt has no caption, which the bot tries first.
    let no_caption = "Bad Request: there is no caption in the message to edit";
    world.tg.refuse("editMessageCaption", 400, no_caption);
    let reply = world.message("4", false);
    route(&reply).await;
    let refused = "✏️ <b>Deposit amount</b>\n\nChoose an amount between $5.00 and $10,000.00.\n\
        Reply with an amount in USD.\n\n";
    assert!(world.card().starts_with(refused), "{}", world.card());
    assert!(world.app.prompts.at(at).is_some());
    // The prompt is gone, so its question moves to a new message.
    world.tg.refuse("editMessageCaption", 400, "Bad Request: message to edit not found");
    assert!(deposit_amount(&reply, &prompt, "x").await.unwrap());
    assert!(world.app.prompts.at(MessageRef { message_id: 1001, ..at }).is_some());

    world.tg.refuse("editMessageCaption", 400, no_caption);
    assert!(deposit_amount(&reply, &prompt, " $20 ").await.unwrap());
    assert!(world.card().contains("You pay: 20,000 sats"));
    world.tg.refuse("editMessageCaption", 400, no_caption);
    assert!(deposit_amount(&reply, &prompt, "30").await.unwrap(), "the open quote is shown instead");
    assert_eq!((world.deposit().sats, world.asked("price")), (20_000, 5));

    let off = test_app();
    assert!(deposit_amount(&off.message("20", false), &prompt, "20").await.unwrap());
}

#[tokio::test]
async fn another_quote_can_come_first() {
    let world = world();
    let test = &world.test;
    // While FixedFloat answers, the same user gets a quote on another device.
    let app = test.app.clone();
    let wallet = world.wallet();
    test.http.on(move |request| {
        if request.url.ends_with("/price") {
            let journal = app.stores.lightning.as_ref().unwrap();
            if journal.active(OWNER, now_ms()).unwrap().is_none() {
                let (destination, quoted_sol) = (wallet.as_str(), "0.2");
                let other =
                    NewDeposit { owner: OWNER, destination, sats: 5, quoted_sol, pay_usd: None, receive_usd: None };
                journal.quote(&other, now_ms()).unwrap();
            }
        }
        None
    });
    choose_lightning_amount(&world.press("x", false), "20").await.unwrap();
    assert!(world.card().contains("You pay: 5 sats"), "{}", world.card());
    assert_eq!(world.read("SELECT CAST(COUNT(*) AS TEXT) FROM lightning_deposits"), "1");
}

// -- orders ---------------------------------------------------------------------------------------

#[tokio::test]
async fn an_accepted_quote_becomes_one_invoice() {
    let world = world();
    let before = now_ms();
    world.invoice().await;
    world.assert_next(before, 30_000);
    let (deposit, mut order) = (world.deposit(), world.deposit().order.unwrap());
    order.time.expiration = 10;
    assert_eq!([9_999, 10_000].map(|now| is_payable(&order, &deposit, now)), [true, false]);
    let card = world.last("editMessageText");
    let text = "⚡ <b>Pay with Lightning</b>\n\nYou pay: 20,000 sats (≈ $20.00)\nYou receive: ≈ 0.13200000 SOL\n\
        Fee: 1%\n\n<code>lnbc200u1invoice</code>\n\nTap the invoice to copy. Pay once before 07:06 UTC.";
    assert!(card["text"].as_str().unwrap().starts_with(text), "{card}");
    assert_eq!(labels(&card), [vec!["Open FixedFloat order"], vec!["🔁 Refresh"], vec!["← Deposit", "← Wallet"]]);
    assert_eq!(world.deposit().order.unwrap().token.as_deref(), Some("order-token"));

    // The button again, the state again, and a new deposit all show the same invoice.
    world.order(OrderAction::Create).await;
    world.order(OrderAction::Status).await;
    choose_lightning_amount(&world.press("x", false), "25").await.unwrap();
    world.order(OrderAction::Cancel).await;
    assert_eq!(world.tg.calls("editMessageText")[1..], vec![card; 5]);
    assert_eq!((world.state().as_str(), world.provider.lock().unwrap().created), ("active", 1));
}

#[tokio::test]
async fn only_the_owner_sees_a_deposit() {
    let world = world();
    world.quote().await;
    world.sql("UPDATE lightning_deposits SET owner = '8'");
    let before = world.tg.calls("editMessageText").len();
    for action in [OrderAction::Create, OrderAction::Status, OrderAction::Cancel] {
        world.order(action).await;
    }
    lightning_order(&world.press("x", false), OrderAction::Status, "no-id").await.unwrap();
    assert_eq!((world.tg.calls("editMessageText").len(), world.state().as_str()), (before, "quoted"));
}

#[tokio::test]
async fn an_old_quote_makes_no_order() {
    let world = world();
    world.quote().await;
    world.sql("UPDATE lightning_deposits SET created = created - 60001");
    world.order(OrderAction::Create).await;
    assert!(world.card().starts_with("This deposit request has expired"));
    assert_eq!((world.state().as_str(), world.asked("create")), ("expired", 0));
}

#[tokio::test(start_paused = true)]
async fn an_order_is_failed_only_when_it_certainly_does_not_exist() {
    let world = world();
    let refused = response(200, json!({ "code": 311, "msg": "Out of limits" }));
    let unclear = [
        response(500, json!({ "code": 0 })),
        response(200, json!("<html>")),
        Err(HttpError::Timeout { host: "ff.io".into() }),
        data(json!({ "id": "ABC123" })),
        data(json!(null)),
    ];
    for (answer, state) in [(refused, "failed")].into_iter().chain(unclear.map(|answer| (answer, "unknown"))) {
        world.clear().await;
        world.quote().await;
        world.provider(|provider| provider.answer = Some(answer.clone()));
        world.order(OrderAction::Create).await;
        assert_eq!(world.state(), state, "{answer:?}");
        assert_eq!(world.deposit().order, None);
        // Nobody asks again by pressing again.
        world.order(OrderAction::Create).await;
        assert_eq!((world.state().as_str(), world.asked("create")), (state, 1));
    }
}

#[tokio::test(start_paused = true)]
async fn an_order_that_is_not_the_wanted_one_shows_no_invoice() {
    let world = world();
    for (change, is_stored) in [
        (json!({ "token": "" }), false),
        (json!({ "token": null }), false),
        (json!({ "id": "ABC/12" }), false),
        (json!({ "id": "ABC1234" }), false),
        (json!({ "time": { "expiration": -1 } }), false),
        (json!({ "to": { "amount": "1e9" } }), false),
        (json!({ "from": { "usd": "x" } }), false),
        (json!({ "to": { "tx": { "amount": "x" } } }), false),
        (json!({ "type": "fixed" }), true),
        (json!({ "from": { "code": "BTC" } }), true),
        (json!({ "to": { "code": "SOLANA" } }), true),
        (json!({ "to": { "address": "someone else" } }), true),
        (json!({ "from": { "amount": "0.00020001" } }), true),
        (json!({ "from": { "amount": "0" } }), true),
        (json!({ "from": { "address": "lnbc201u1invoice" } }), true),
        (json!({ "time": { "expiration": 1_000_000_000 } }), true),
    ] {
        world.clear().await;
        world.quote().await;
        world.provider(|provider| provider.order = change.clone());
        world.order(OrderAction::Create).await;
        assert_eq!((world.state().as_str(), world.deposit().order.is_some()), ("unknown", is_stored), "{change}");
        assert!(world.card().starts_with("The invoice request could not be confirmed."), "{change}");
        assert_eq!(world.card().contains("FixedFloat order: ABC123"), is_stored, "{change}");
    }
}

#[tokio::test]
async fn a_deposit_that_cannot_be_read_says_so() {
    let world = world();
    world.invoice().await;
    world.sql("UPDATE lightning_deposits SET payload = 'x'");
    world.order(OrderAction::Status).await;
    assert_eq!(world.card(), "Unable to load the deposit. Please try again shortly.");
    assert_eq!(labels(&world.last("editMessageText")), [["← Deposit"]]);
}

// -- following ------------------------------------------------------------------------------------

#[tokio::test]
async fn a_paid_deposit_is_followed_until_the_chain_has_it() {
    let world = world();
    world.invoice().await;
    world.follow().await;
    assert_eq!((world.state().as_str(), world.asked("order")), ("active", 1));
    let invoice = world.last("editMessageText");
    assert_eq!(world.tg.calls("editMessageText").len(), 2, "the card is up to date");

    world.provider(|provider| provider.status = "PENDING");
    world.follow().await;
    assert!(world.card().starts_with("⏳ <b>Deposit processing</b>"));
    // FixedFloat paid, but gives no transaction yet. Then the chain does not know it.
    world.provider(|provider| provider.status = "DONE");
    world.follow().await;
    assert_eq!(world.state(), "settling");
    world.done();
    world.chain.rpc.on(|_, method, _| (method == "getTransaction").then_some(Ok(Value::Null)));
    world.follow().await;
    assert_eq!(world.state(), "settling");
    let cards = world.tg.calls("editMessageText").len();

    let wallet = world.app.wallet.address(OWNER).unwrap();
    world.chain.fund(&wallet, 5);
    assert_eq!(world.app.wallet.sol_balance(&wallet).await.unwrap(), 5);
    world.chain.fund(&wallet, 132_000_005);
    world.pay(json!({}));
    world.follow().await;
    assert_eq!(world.state(), "completed");
    assert_eq!(world.app.wallet.sol_balance(&wallet).await.unwrap(), 132_000_005, "the old balance is forgotten");
    let card = world.last("editMessageText");
    assert_eq!(card["text"], "✅ <b>Deposit received</b>\n\n0.13200000 SOL arrived in your wallet.");
    assert_eq!((&card["chat_id"], &card["message_id"]), (&invoice["chat_id"], &invoice["message_id"]));
    assert_eq!(labels(&card), [vec!["View transaction"], vec!["← Deposit", "← Wallet"]]);

    // It is done, so nobody asks about it any more.
    let asked = world.asked("order");
    world.follow().await;
    assert_eq!((world.asked("order"), world.tg.calls("editMessageText").len()), (asked, cards + 1));
}

#[tokio::test(start_paused = true)]
async fn only_the_whole_final_payment_completes_a_deposit() {
    let world = world();
    for (change, state) in [
        (json!({}), "completed"),
        (json!({ "meta": { "preBalances": [9, 5.0], "postBalances": [1, "132000005"] } }), "completed"),
        (json!({ "meta": { "postBalances": [1, 132_000_006] } }), "completed"),
        (json!({ "meta": { "postBalances": [1, 132_000_004] } }), "settling"),
        (json!({ "meta": { "postBalances": [1, 0] } }), "settling"),
        (json!({ "meta": { "postBalances": [1, 132_000_005.5] } }), "settling"),
        (json!({ "meta": { "postBalances": [1, -5] } }), "settling"),
        (json!({ "meta": { "postBalances": [1, 1e30] } }), "settling"),
        (json!({ "meta": { "postBalances": [1, "x"] } }), "settling"),
        (json!({ "meta": { "postBalances": [132_000_005] } }), "settling"),
        (json!({ "meta": { "preBalances": null } }), "settling"),
        (json!({ "meta": { "err": { "InstructionError": [0, { "Custom": 1 }] } } }), "settling"),
        (json!({ "meta": null }), "settling"),
        (json!({ "transaction": { "message": { "accountKeys": ["treasury", "someone else"] } } }), "settling"),
    ] {
        world.clear().await;
        world.invoice().await;
        world.done();
        world.pay(change.clone());
        world.follow().await;
        assert_eq!(world.state(), state, "{change}");
        let calls = world.chain.rpc.calls_for("getTransaction");
        assert_eq!(calls.last().unwrap().1[1]["commitment"], "finalized");
        assert_eq!(calls.last().unwrap().1[1]["maxSupportedTransactionVersion"], 1);
    }
}

#[tokio::test]
async fn an_old_settling_deposit_needs_only_the_chain() {
    let world = world();
    world.invoice().await;
    world.done();
    world.chain.rpc.on(|_, method, _| (method == "getTransaction").then_some(Ok(Value::Null)));
    world.follow().await;
    assert_eq!(world.state(), "settling");
    // Months later FixedFloat does not know the order any more.
    world.sql("UPDATE lightning_deposits SET created = 0, attempts = 9");
    world.provider(|provider| provider.answer = Some(response(200, json!({ "code": 301, "msg": "Order not found" }))));
    world.follow().await;
    assert_eq!((world.state().as_str(), world.deposit().attempts), ("settling", 10));
    let asked = world.asked("order");
    world.pay(json!({}));
    world.follow().await;
    assert_eq!((world.state().as_str(), world.asked("order")), ("completed", asked));
    assert!(world.card().starts_with("✅ <b>Deposit received</b>"));
}

#[tokio::test(start_paused = true)]
async fn an_order_can_end_in_other_ways() {
    let world = world();
    for (status, state, card) in [
        ("EXPIRED", "expired", "This deposit request has expired"),
        ("EMERGENCY", "emergency", "FixedFloat needs your attention for order ABC123."),
        ("WITHDRAW", "active", "⏳ <b>Deposit processing</b>"),
    ] {
        world.clear().await;
        world.invoice().await;
        world.provider(|provider| provider.status = status);
        let before = now_ms();
        world.follow().await;
        assert_eq!(world.state(), state);
        assert!(world.card().starts_with(card), "{}", world.card());
        let wait = if state == "active" { 30_000 } else { 300_000 };
        world.assert_next(before, wait);
        // A late payment opens it again.
        world.done();
        world.pay(json!({}));
        world.follow().await;
        assert_eq!(world.state(), "completed");
        assert_eq!(world.deposit().order.unwrap().token.as_deref(), Some("order-token"));
    }
}

#[tokio::test]
async fn an_answer_about_something_else_changes_nothing() {
    let world = world();
    world.invoice().await;
    let mut attempts = 0;
    for change in [
        json!({ "id": "XYZ789" }),
        json!({ "type": "fixed" }),
        json!({ "to": { "address": "someone else" } }),
        json!({ "status": "GONE" }),
        json!({ "id": "" }),
    ] {
        world.done();
        world.pay(json!({}));
        world.provider(|provider| merge(&mut provider.order, &change));
        let before = now_ms();
        world.follow().await;
        let wait = [30_000, 60_000, 120_000, 240_000, 300_000][attempts];
        attempts += 1;
        assert_eq!((world.state().as_str(), world.deposit().attempts), ("active", attempts as u32), "{change}");
        world.assert_next(before, wait);
    }
    world.done();
    world.follow().await;
    assert_eq!((world.state().as_str(), world.deposit().attempts), ("completed", 0));
}

#[tokio::test]
async fn an_order_of_another_secret_stops_only_itself() {
    let world = world();
    world.invoice().await;
    let columns = "id, owner, destination, sats, quotedSol, state, created, payload, nextPoll, messageId";
    world.sql(&format!(
        "INSERT INTO lightning_deposits ({columns})
            SELECT 'other', '8', destination, sats, quotedSol, state, 0, 'x', 0, 9 FROM lightning_deposits"
    ));
    world.provider(|provider| provider.status = "PENDING");
    world.follow().await;
    assert_eq!(world.asked("order"), 1);
    let cards = world.tg.calls("editMessageText");
    assert_eq!((cards.len(), &cards.last().unwrap()["message_id"]), (3, &json!(5)));
    assert_eq!(world.read("SELECT state FROM lightning_deposits WHERE id = 'other'"), "active");
}

#[tokio::test]
async fn a_card_follows_its_deposit_while_the_message_shows_it() {
    let world = world();
    world.invoice().await;
    let edits = || world.tg.calls("editMessageText").len();
    world.provider(|provider| provider.status = "PENDING");
    // Telegram is busy, so the next round tries again.
    world.tg.limit("editMessageText", 100);
    world.follow().await;
    assert_eq!(edits(), 3);
    world.follow().await;
    assert_eq!(edits(), 4);
    world.follow().await;
    assert_eq!(edits(), 4);

    // The user deleted the message.
    world.provider(|provider| provider.status = "EXCHANGE");
    world.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
    world.follow().await;
    world.follow().await;
    assert_eq!(edits(), 5);

    // An old card can be the caption of a photo.
    world.provider(|provider| provider.status = "WITHDRAW");
    world.tg.refuse("editMessageText", 400, "Bad Request: there is no text in the message to edit");
    world.follow().await;
    assert!(world.last("editMessageCaption")["caption"].as_str().unwrap().starts_with("⏳"));

    // Another menu took over the message. It shows up even when the deposit cannot be read.
    let detach = || detach_deposit(&world.message("/wallet", false), OWNER, MessageRef { chat_id: 7, message_id: 5 });
    world.sql("ALTER TABLE lightning_deposits RENAME TO moved");
    detach();
    world.sql("ALTER TABLE moved RENAME TO lightning_deposits");
    detach();
    world.provider(|provider| provider.status = "EMERGENCY");
    world.follow().await;
    assert_eq!((edits(), world.state().as_str()), (6, "emergency"));
}

#[tokio::test(start_paused = true)]
async fn a_card_waits_for_no_message_that_is_gone() {
    let world = world();
    world.invoice().await;
    world.provider(|provider| provider.status = "PENDING");
    // While Telegram makes the bot wait, the user opens another menu in the same message.
    world.tg.limit("editMessageText", 5);
    world.sql("UPDATE lightning_deposits SET nextPoll = 0");
    let app = world.app.clone();
    let follow = tokio::spawn(async move { Lightning::new(&app).unwrap().follow().await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    world.journal().detach_message(OWNER, 5).unwrap();
    follow.await.unwrap().unwrap();
    assert_eq!(world.tg.calls("editMessageText").len(), 3);
}

#[tokio::test(start_paused = true)]
async fn a_stop_ends_a_round_after_the_current_deposit() {
    let world = world();
    world.invoice().await;
    world.provider(|provider| provider.status = "PENDING");
    let (edits, shutdown) = (world.tg.calls("editMessageText").len(), world.app.shutdown.clone());
    world.http.on(move |request| {
        if request.url.ends_with("order") {
            shutdown.trigger();
        }
        None
    });
    let before = now_ms();
    world.follow().await;
    assert_eq!(world.asked("order"), 1);
    world.assert_next(before, 30_000);
    assert_eq!(world.tg.calls("editMessageText").len(), edits, "the next start shows it");
    world.follow().await;
    assert_eq!(world.asked("order"), 1);
}

#[tokio::test(start_paused = true)]
async fn the_job_follows_deposits_until_the_shutdown() {
    let world = world();
    world.quote().await;
    world.sql("UPDATE lightning_deposits SET state = 'creating'");
    let shutdown = Shutdown::new();
    let job = tokio::spawn(follow_deposits(world.app.clone(), shutdown.clone()));
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(world.state(), "unknown", "a stop interrupted the request");
    // The second invoice of the user, after an operator closed the first request.
    abandon_deposit(&world.app, &world.id(), "no order").unwrap();
    world.invoice().await;
    world.sql("UPDATE lightning_deposits SET nextPoll = 0");
    tokio::time::sleep(Duration::from_secs(8)).await;
    assert_eq!(world.asked("order"), 0);
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(world.asked("order"), 1);
    // A broken file stops one round, not the job.
    world.sql("ALTER TABLE lightning_deposits RENAME TO moved");
    tokio::time::sleep(Duration::from_secs(10)).await;
    world.sql("ALTER TABLE moved RENAME TO lightning_deposits; UPDATE lightning_deposits SET nextPoll = 0");
    tokio::time::sleep(Duration::from_secs(10)).await;
    assert_eq!((world.asked("order"), job.is_finished()), (2, false));
    shutdown.trigger();
    job.await.unwrap().unwrap();

    let (off, shutdown) = (test_app(), Shutdown::new());
    let job = tokio::spawn(follow_deposits(off.app.clone(), shutdown.clone()));
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert!(!job.is_finished());
    shutdown.trigger();
    job.await.unwrap().unwrap();
}

// -- operators ------------------------------------------------------------------------------------

#[tokio::test]
async fn an_operator_sees_and_closes_unclear_deposits() {
    let world = world();
    assert_eq!(open_deposits(&world.app).unwrap(), "[]");
    world.quote().await;
    world.provider(|provider| provider.order = json!({ "type": "fixed" }));
    world.order(OrderAction::Create).await;
    let (id, created) = (world.id(), world.deposit().created);
    let list = open_deposits(&world.app).unwrap();
    let expected = json!([{ "id": id, "owner": "7", "state": "unknown", "orderId": "ABC123", "created": created }]);
    assert_eq!(list, serde_json::to_string_pretty(&expected).unwrap());
    abandon_deposit(&world.app, &id, "support says no payment").unwrap();
    assert_eq!((world.state().as_str(), open_deposits(&world.app).unwrap().as_str()), ("failed", "[]"));
    let error = abandon_deposit(&world.app, &id, "again").unwrap_err();
    assert_eq!(error.to_string(), "Only unknown, settling and emergency deposits can be closed");
}

#[tokio::test]
async fn an_operator_can_close_a_deposit_whose_payment_never_arrives() {
    let world = world();
    world.invoice().await;
    world.done();
    world.chain.rpc.on(|_, method, _| (method == "getTransaction").then_some(Ok(Value::Null)));
    world.follow().await;
    assert_eq!(world.state(), "settling");
    let id = world.id();
    assert!(open_deposits(&world.app).unwrap().contains(&id));
    // The operator does it while the bot looks for the payment again.
    let (app, closed) = (world.app.clone(), id.clone());
    world.chain.rpc.on(move |_, method, _| {
        (method == "getTransaction").then(|| {
            let _ = abandon_deposit(&app, &closed, "support says it was refunded");
            Ok(Value::Null)
        })
    });
    world.follow().await;
    assert_eq!((world.state().as_str(), open_deposits(&world.app).unwrap().as_str()), ("failed", "[]"));
    world.quote().await;
    assert_ne!(world.id(), id);
}
