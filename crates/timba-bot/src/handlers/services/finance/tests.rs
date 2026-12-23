use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use timba_protocol::contracts::{discriminators, find_game_vault_pda, ContractVersion, GameTokenAccount, PROGRAM_ID};
use timba_protocol::events::discriminators as events;
use timba_runtime::solana::rpc::RpcError;
use timba_runtime::solana::token::{TokenProgram, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID};
use timba_runtime::solana::Keypair;
use timba_runtime::Shutdown;

use super::capital::Deposits;
use super::ledger::Claimable;
use super::*;
use crate::config::REFERRAL_ACCOUNT;
use crate::games::testing::envelope;
use crate::store::games::NewGame;
use crate::store::history::{
    BackfillProgress, BackfillType, FinanceCategory, FinanceEvent, FinanceKind, FinanceSource, Sponsor,
};
use crate::testing::{message, section, test_app, test_app_with, TestApp, ERROR_SHOWN};
use crate::wallet::testing::token_data;

const FIXTURE: &str = include_str!("../../../../fixtures/finance/finance.json");
const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TIMBA: &str = "TimbaMBiQDFvK4oqNUHSoc4dPp9QmtFh3xKfr9CbFgz";
const LOADER: &str = "BPFLoaderUpgradeab1e11111111111111111111111";
const ADMIN: u64 = FINANCE_ADMINS[0];

fn address(text: &str) -> Address {
    text.parse().unwrap()
}

fn parsed<T: std::str::FromStr>(value: &Value) -> Option<T> {
    value.as_str()?.parse().ok()
}

fn fees(value: &Value) -> Vec<(String, u64)> {
    let fees = value.as_array().unwrap();
    fees.iter().map(|fee| (fee[0].as_str().unwrap().into(), parsed(&fee[1]).unwrap())).collect()
}

fn event(value: &Value) -> FinanceEvent {
    let text = |key: &str| value[key].as_str().unwrap().to_string();
    FinanceEvent {
        event_id: text("eventId"),
        source: FinanceSource::parse(&text("source")).unwrap(),
        category: FinanceCategory::parse(&text("category")).unwrap(),
        kind: FinanceKind::parse(&text("kind")).unwrap(),
        signature: text("signature"),
        account: None,
        mint: text("mint"),
        amount_raw: parsed(&value["amountRaw"]).unwrap(),
        network_fee_lamports: parsed(&value["networkFeeLamports"]),
        timestamp: value["timestamp"].as_i64().unwrap(),
        slot: value["slot"].as_u64(),
    }
}

fn report(case: &Value) -> Report {
    let known = |token: &Value| {
        let ticker = token["ticker"].as_str().unwrap().into();
        let decimals = token["decimals"].as_u64().unwrap().try_into().unwrap();
        (token["mint"].as_str().unwrap().to_string(), Known { ticker, decimals, usd: token["usd"].as_f64() })
    };
    let sponsor =
        |swap: &Value| Sponsor { cost: parsed(&swap[0]), reimbursement: parsed(&swap[1]), estimated: swap[2] == 1 };
    let count = |index: usize| case["sources"][index].as_u64().unwrap().try_into().unwrap();
    Report {
        days: case["days"].as_u64().unwrap().try_into().unwrap(),
        events: case["events"].as_array().unwrap().iter().map(event).collect(),
        sponsors: case["sponsors"].as_array().unwrap().iter().map(sponsor).collect(),
        claimable: Some(Claimable { games: fees(&case["games"]), swaps: fees(&case["swaps"]) }),
        deposits: Deposits {
            lamports: parsed(&case["deposits"][0]).unwrap(),
            estimated: case["deposits"][1].as_bool().unwrap(),
        },
        progress: BackfillProgress {
            completed_sources: count(0),
            total_sources: count(1),
            processed_transactions: count(2),
            last_error: case["sources"][3].as_str().map(str::to_string),
        },
        is_current: true,
        tokens: case["tokens"].as_array().unwrap().iter().map(known).collect(),
        sol_usd: case["solUsd"].as_f64(),
    }
}

#[test]
fn reports_read_like_before() {
    for case in section(FIXTURE, "reports") {
        assert_eq!(report(&case).html(), case["text"].as_str().unwrap(), "{case}");
    }
}

#[test]
fn a_report_is_complete_only_when_all_is_known() {
    let cases = section(FIXTURE, "reports");
    let mut known = report(&cases[4]);
    assert!(known.html().contains("Data coverage: complete on-chain history."));
    let partial = "Data coverage: partial; backfill 3/3 sources, 120 transactions indexed.";
    known.claimable = None;
    assert!(known.html().contains(partial));
    known.claimable = Some(Claimable::default());
    known.is_current = false;
    assert!(known.html().contains(partial));
    known.is_current = true;
    known.progress.last_error = Some("timeout".into());
    assert!(known.html().contains("3/3 sources, 120 transactions indexed; retrying after an RPC error."));
}

#[test]
fn a_token_without_decimals_has_no_value() {
    let mut report = report(&section(FIXTURE, "reports")[4]);
    report.tokens.remove(USDC);
    let text = report.html();
    assert!(text.contains(&format!("\n1234568290123 units of {USDC} (unpriced)\n")), "{text}");
    assert!(text.contains("Unpriced tokens are excluded"));
}

#[test]
fn a_long_list_shows_the_most_valuable_tokens() {
    let mut report = report(&section(FIXTURE, "reports")[0]);
    let mints: Vec<String> = (1..=12).map(|number| format!("mint {number}")).collect();
    let known = |(index, mint): (usize, &String)| {
        let usd = (index != 0).then_some(index as f64);
        (mint.clone(), Known { ticker: format!("T{index}"), decimals: 0, usd })
    };
    report.tokens = mints.iter().enumerate().map(known).collect();
    report.tokens.get_mut("mint 1").unwrap().ticker = "ERROR".into();
    let fees: Vec<(String, u64)> = mints.iter().map(|mint| (mint.clone(), 1)).collect();
    report.claimable = Some(Claimable { games: fees[..10].to_vec(), swaps: fees });
    let text = report.html();
    let (_, games) = text.split_once("<b>Game fees claimable</b>\n").unwrap();
    assert!(games.starts_with(&format!("1 {ERROR_SHOWN} (unpriced)\n1 T1 ≈ $1.00\n")), "{games}");
    let (_, swaps) = text.split_once("<b>Swap fees claimable</b>\n").unwrap();
    let swaps: Vec<&str> = swaps.lines().take(12).collect();
    assert_eq!([swaps[0], swaps[9], swaps[10], swaps[11]], ["1 T11 ≈ $11.00", "1 T2 ≈ $2.00", "and 2 more tokens", ""]);
    assert!(text.contains("Unpriced tokens are excluded"), "a hidden token has no price");
}

/// A transaction of an account.
#[derive(Clone)]
struct Transaction {
    signature: String,
    /// In seconds. It is also the slot.
    time: i64,
    err: Value,
    answer: Result<Value, RpcError>,
}

type Ledger = Arc<Mutex<HashMap<String, Vec<Transaction>>>>;

struct World {
    test: TestApp,
    ledger: Ledger,
    shutdown: Shutdown,
}

impl std::ops::Deref for World {
    type Target = TestApp;

    fn deref(&self) -> &TestApp {
        &self.test
    }
}

fn world() -> World {
    world_on(test_app())
}

fn world_on(test: TestApp) -> World {
    test.app.wallet.set_operator(Keypair::from_seed(&[3; 32]));
    let ledger = Ledger::default();
    let answers = ledger.clone();
    test.chain.rpc.on(move |_, method, params| {
        let ledger = answers.lock().unwrap();
        match method {
            "getSignaturesForAddress" => {
                let transactions = ledger.get(params[0].as_str().unwrap()).cloned().unwrap_or_default();
                let position = |key: &str| {
                    let signature = params[1][key].as_str()?;
                    transactions.iter().position(|transaction| transaction.signature == signature)
                };
                let start = position("before").map_or(0, |index| index + 1);
                let end = position("until").unwrap_or(transactions.len());
                let limit = params[1]["limit"].as_u64().unwrap().try_into().unwrap();
                let entries = transactions[start..end.max(start)].iter().take(limit).map(|transaction| {
                    let Transaction { signature, time, err, .. } = transaction;
                    json!({ "signature": signature, "slot": time, "err": err, "blockTime": time })
                });
                Some(Ok(entries.collect()))
            }
            "getTransaction" => {
                let transaction =
                    ledger.values().flatten().find(|transaction| params[0] == transaction.signature.as_str());
                Some(transaction.map_or(Ok(Value::Null), |transaction| transaction.answer.clone()))
            }
            "getProgramAccounts" => Some(Ok(json!([]))),
            _ => None,
        }
    });
    World { test, ledger, shutdown: Shutdown::new() }
}

fn seconds_ago(seconds: i64) -> i64 {
    now_ms() / 1_000 - seconds
}

fn event_log(event: [u8; 8], fields: &[&[u8]]) -> Vec<String> {
    let data = [&event[..], &fields.concat()].concat();
    let data = base64::engine::general_purpose::STANDARD.encode(data);
    vec![
        format!("Program {PROGRAM_ID} invoke [1]"),
        format!("Program data: {data}"),
        format!("Program {PROGRAM_ID} success"),
    ]
}

fn completed(game: u8, fee: u64, time: u64) -> Vec<String> {
    let fields: [&[u8]; 6] =
        [&[game; 32], &[9; 32], &2_u32.to_le_bytes(), &100_u64.to_le_bytes(), &fee.to_le_bytes(), &time.to_le_bytes()];
    event_log(events::GAME_COMPLETED, &fields)
}

fn created(game: u8, mint: &str) -> Vec<String> {
    let fields: [&[u8]; 7] = [&[game; 32], &[8; 32], &[0], &[0; 24], &address(mint).0, &[0], &[0; 16]];
    event_log(events::GAME_CREATED, &fields)
}

fn withdrawn(mint: &str, amount: u64) -> Vec<String> {
    event_log(events::TOKEN_FEE_WITHDRAWN, &[&[7; 32], &address(mint).0, &amount.to_le_bytes()])
}

fn balance(index: usize, mint: &str, amount: u64) -> Value {
    json!({ "accountIndex": index, "mint": mint, "uiTokenAmount": { "amount": amount.to_string() } })
}

/// A transaction that the first of `keys` paid for.
fn transaction(keys: &[&str], logs: Vec<String>, before: Value, after: Value) -> Value {
    json!({
        "slot": 1, "blockTime": null, "version": 1, "transaction": { "message": { "accountKeys": keys } },
        "meta": { "err": null, "fee": 7_000, "logMessages": logs, "preTokenBalances": before, "postTokenBalances": after },
    })
}

impl World {
    /// The referral account holds fees, in an account with the address of their mint.
    fn hold_fees(&self, mint: &str, program: &Address, amount: u64) {
        let mint = address(mint);
        self.chain.hold_in(&mint, "initialized", &REFERRAL_ACCOUNT, program, &mint, (amount, 6));
    }

    /// Adds a transaction, which is newer than the others.
    fn happen(&self, account: &str, signature: &str, time: i64, answer: Value) {
        self.happen_with(account, signature, time, Value::Null, Ok(answer));
    }

    fn happen_with(&self, account: &str, signature: &str, time: i64, err: Value, answer: Result<Value, RpcError>) {
        let transaction = Transaction { signature: signature.into(), time, err, answer };
        self.ledger.lock().unwrap().entry(account.into()).or_default().insert(0, transaction);
    }

    /// A transaction of the program that a player paid for.
    fn play(&self, signature: &str, time: i64, logs: Vec<String>) {
        let answer = transaction(&["player"], logs, Value::Null, Value::Null);
        self.happen(&PROGRAM_ID.to_base58(), signature, time, answer);
    }

    fn operator(&self) -> String {
        self.app.wallet.operator().unwrap().address().to_base58()
    }

    fn start(&self) -> tokio::task::JoinHandle<anyhow::Result<()>> {
        tokio::spawn(fill_finance_history(self.app.clone(), self.shutdown.clone()))
    }

    /// The income that the bot knows, from old to new: the ID, the mint and the amount.
    fn known(&self) -> Vec<(String, String, u64)> {
        let mut events = self.app.stores.history.events(0, i64::MAX).unwrap();
        events.reverse();
        events.into_iter().map(|event| (event.event_id, event.mint, event.amount_raw)).collect()
    }

    fn progress(&self) -> (u32, u32, u32, bool) {
        let progress = self.app.stores.history.backfill_progress().unwrap();
        let BackfillProgress { completed_sources, total_sources, processed_transactions, last_error } = progress;
        (completed_sources, total_sources, processed_transactions, last_error.is_some())
    }

    /// `/finance` from the admin.
    fn command(&self) -> Ctx {
        let mut message = message(5, "/finance", false);
        (message["from"]["id"], message["chat"]["id"]) = (json!(ADMIN), json!(ADMIN));
        self.ctx(json!({ "update_id": 1, "message": message }))
    }

    /// A press on a button of the report in message 1.
    fn press_of(&self, user: u64) -> Ctx {
        let mut message = message(1, "report", false);
        message["chat"]["id"] = json!(user);
        self.ctx(json!({ "update_id": 2, "callback_query": {
            "id": "cb1", "from": { "id": user, "is_bot": false, "first_name": "Boss" }, "chat_instance": "1",
            "data": "finance:7d", "message": message,
        } }))
    }

    async fn idle(&self) {
        assert!(self.app.tasks.wait_idle(Duration::from_secs(60)).await);
    }
}

fn text_of(call: &Value) -> &str {
    call["text"].as_str().unwrap()
}

const SECOND: Duration = Duration::from_secs(1);
const MINUTE: Duration = Duration::from_secs(60);
const HOUR: Duration = Duration::from_secs(60 * 60);

#[tokio::test(start_paused = true)]
async fn the_history_has_every_fee_once() {
    let world = world();
    let (operator, game) = (world.operator(), |number: u8| Address([number; 32]).to_base58());
    world.hold_fees(USDC, &TOKEN_PROGRAM_ID, 5);
    world.hold_fees(TIMBA, &TOKEN_2022_PROGRAM_ID, 0);

    let swap = |signature: &str, keys: &[&str], before: u64, after: u64| {
        let index = keys.iter().position(|key| *key == USDC).unwrap();
        let other = |amount| balance(index + 1, TIMBA, amount);
        let answer = transaction(
            keys,
            Vec::new(),
            json!([other(9), balance(index, USDC, before)]),
            json!([balance(index, USDC, after), other(1)]),
        );
        world.happen(USDC, signature, seconds_ago(500), answer);
    };
    world.happen(USDC, "too old", seconds_ago(91 * 86_400), json!({}));
    swap("swap", &["player", USDC], 10, 25);
    swap("nothing", &["player", USDC], 25, 25);
    swap("claim", &[&operator, "x", USDC], 25, 0);
    swap("claim of another", &["player", USDC], 25, 5);
    let opened = transaction(&["player", USDC], Vec::new(), json!([]), json!([balance(1, USDC, 4)]));
    world.happen(USDC, "opened", seconds_ago(400), opened);
    world.happen(USDC, "elsewhere", seconds_ago(399), transaction(&["player"], Vec::new(), json!([]), json!([])));

    let time = seconds_ago(1_000);
    world.play("whole game", time, [created(1, USDC), completed(1, 40, 0)].concat());
    world.happen_with(&PROGRAM_ID.to_base58(), "failed", time + 1, json!("Failed"), Err(RpcError::json_rpc(-1, "no")));
    let logs = completed(2, 50, u64::try_from(time).unwrap() + 2);
    let both = json!([balance(1, TIMBA, 1)]);
    let answer = transaction(&[&operator], logs, both.clone(), both);
    world.happen(&PROGRAM_ID.to_base58(), "one token", time + 90, answer);
    let several = json!([balance(1, TIMBA, 1), balance(2, USDC, 1)]);
    let answer = transaction(&["player"], completed(3, 60, 0), several, json!([]));
    world.happen(&PROGRAM_ID.to_base58(), "unknown token", time + 3, answer);
    world.play("no fee", time + 4, [created(4, USDC), completed(4, 0, 0)].concat());
    let claims = [withdrawn(USDC, 70), withdrawn(TIMBA, 0), created(5, USDC), vec!["noise".into()]].concat();
    let answer = transaction(&[&operator], claims, Value::Null, Value::Null);
    world.happen(&PROGRAM_ID.to_base58(), "withdrawal", time + 5, answer);

    let job = world.start();
    tokio::time::sleep(5 * MINUTE).await;
    let owned = |id: String, mint: &str, amount: u64| (id, mint.to_string(), amount);
    let mut wanted = vec![
        owned(format!("program:whole game:game:{}", game(1)), USDC, 40),
        owned(format!("program:one token:game:{}", game(2)), TIMBA, 50),
        owned(format!("program:no fee:game:{}", game(4)), USDC, 0),
        owned(format!("program:withdrawal:claim:{USDC}"), USDC, 70),
        owned(format!("jupiter:swap:{USDC}:earned"), USDC, 15),
        owned(format!("jupiter:claim:{USDC}:claimed"), USDC, 25),
        owned(format!("jupiter:claim of another:{USDC}:claimed"), USDC, 20),
        owned(format!("jupiter:opened:{USDC}:earned"), USDC, 4),
    ];
    let mut known = world.known();
    known.sort();
    wanted.sort();
    assert_eq!(known, wanted);
    assert_eq!(world.progress(), (4, 4, 12 + 10, false), "the last one of each account is known");

    let events = world.app.stores.history.events(0, i64::MAX).unwrap();
    let find = |id: &str| events.iter().find(|event| event.event_id.contains(id)).unwrap();
    assert_eq!(find("one token").timestamp, (time + 2) * 1_000, "the program knows the time");
    assert_eq!(find("whole game").timestamp, time * 1_000);
    assert_eq!(find("withdrawal").slot, Some(u64::try_from(time + 5).unwrap()));
    let fees = ["one token", "withdrawal", ":claim:EPj", "claim of another", "whole game", "swap"];
    let fees = fees.map(|id| find(id).network_fee_lamports);
    assert_eq!(fees, [Some(7_000), Some(7_000), Some(7_000), None, None, None], "only what the operator paid");
    assert_eq!(find(":claimed").kind, FinanceKind::Claimed);

    // Nothing changes when the bot reads the same transactions again.
    tokio::time::sleep(3 * HOUR).await;
    assert_eq!(world.known().len(), wanted.len());
    world.shutdown.trigger();
    job.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn the_bot_finds_fees_that_come_after_the_old_history() {
    let world = world();
    let time = seconds_ago(10_000);
    let play = |number: i64| world.play(&number.to_string(), time + number, created(1, USDC));
    let read = || world.chain.rpc.calls_for("getTransaction").len();
    (0..25).for_each(play);
    let _job = world.start();
    tokio::time::sleep(9 * SECOND).await;
    assert_eq!(world.progress(), (0, 0, 0, false));
    tokio::time::sleep(2 * SECOND).await;
    assert_eq!(world.progress(), (1, 2, 0, false), "it looks for the accounts first");
    tokio::time::sleep(20 * SECOND).await;
    assert_eq!((world.progress(), read()), ((1, 2, 10, false), 10));
    tokio::time::sleep(MINUTE).await;
    assert_eq!((world.progress(), read()), ((2, 2, 25 + 24, false), 25 + 24), "it looks for newer ones at once");

    // Another transaction, and an account for another token.
    world.play("later", time + 99, [created(1, USDC), completed(1, 40, 0)].concat());
    let looks = || world.chain.rpc.calls_for("getSignaturesForAddress").len();
    let known = looks();
    tokio::time::sleep(HOUR + 20 * SECOND).await;
    assert_eq!((world.known().len(), looks()), (1, known + 1), "it looks once in an hour");
    let before = read();
    world.play("even later", time + 100, [created(2, USDC), completed(2, 40, 0)].concat());
    world.hold_fees(TIMBA, &TOKEN_PROGRAM_ID, 5);
    tokio::time::sleep(HOUR).await;
    assert_eq!((world.known().len(), read()), (2, before + 1), "the known ones are not read again");
    assert_eq!(world.progress().1, 3);
    tokio::time::sleep(MINUTE).await;
    assert_eq!(world.progress().0, 3);
    world.shutdown.trigger();
}

#[tokio::test(start_paused = true)]
async fn a_report_reads_the_newest_fees_first() {
    let world = world();
    let history = &world.app.stores.history;
    let program = PROGRAM_ID.to_base58();
    let time = seconds_ago(10_000);
    let play = |number: u8| {
        let logs = [created(number, USDC), completed(number, 40, 0)].concat();
        world.play(&number.to_string(), time + i64::from(number), logs);
    };
    let catch_up = async || (ledger::catch_up(&world.app).await, world.known().len());
    play(1);
    history.add_backfill("program", BackfillType::Program, &program, time * 1_000, 1).unwrap();
    assert_eq!(catch_up().await, (true, 0), "the report says that the old history is not complete");
    history.advance_backfill("program", Some("1"), true, 0, 1).unwrap();
    assert_eq!(catch_up().await, (true, 0));
    play(2);
    assert_eq!(catch_up().await, (true, 1));

    (3..=60).for_each(play);
    let start = tokio::time::Instant::now();
    let (is_current, known) = catch_up().await;
    assert_eq!((is_current, start.elapsed()), (false, 10 * SECOND), "a report does not wait for all of them");
    assert!((30..59).contains(&known), "{known}");
    assert_eq!(catch_up().await, (true, 59), "the next one goes on from there");

    world.happen_with(&program, "lost", time + 61, Value::Null, Ok(Value::Null));
    assert_eq!(catch_up().await, (false, 59));
    assert!(world.progress().3);
    let _reading = world.app.states.services.finance.reading.lock().await;
    assert_eq!(catch_up().await, (false, 59), "the job reads now");
}

#[tokio::test(start_paused = true)]
async fn a_long_list_of_new_fees_comes_in_pages() {
    let world = world();
    let history = &world.app.stores.history;
    let program = PROGRAM_ID.to_base58();
    let time = seconds_ago(80 * 86_400);
    world.play("too old", time - 1, created(1, USDC));
    (0..2_500).for_each(|number| world.play(&number.to_string(), time + number, Vec::new()));
    for (key, kind, before) in
        [("discovery:jupiter", BackfillType::Discovery, None), ("program", BackfillType::Program, Some("gone"))]
    {
        history.add_backfill(key, kind, &program, time * 1_000, 1).unwrap();
        history.advance_backfill(key, before, true, 0, 1).unwrap();
    }
    history.add_backfill(&format!("program:{program}"), BackfillType::Program, &program, i64::MAX, 1).unwrap();
    history.advance_backfill(&format!("program:{program}"), None, true, 0, 1).unwrap();
    let _job = world.start();
    tokio::time::sleep(20 * MINUTE).await;
    assert_eq!(world.progress(), (3, 3, 2_500, false));
    let last = history.backfills().unwrap().into_iter().find(|source| source.source_key == "program").unwrap();
    assert_eq!(last.before_signature.as_deref(), Some("2499"));
    let limits: Vec<Value> =
        world.chain.rpc.calls_for("getSignaturesForAddress").into_iter().map(|call| call.1[1].clone()).collect();
    assert_eq!(limits[0]["until"], "gone");
    assert_eq!((&limits[1]["before"], &limits[2]["before"]), (&json!("1500"), &json!("500")));
    world.shutdown.trigger();
}

#[tokio::test(start_paused = true)]
async fn a_transaction_that_nobody_can_read_is_tried_again() {
    let world = world();
    let program = PROGRAM_ID.to_base58();
    let time = seconds_ago(10_000);
    world.play("old", time, [created(1, USDC), completed(1, 40, 0)].concat());
    world.happen_with(&program, "lost", time + 1, Value::Null, Ok(Value::Null));
    let _job = world.start();
    tokio::time::sleep(27 * SECOND).await;
    assert_eq!(world.progress(), (1, 2, 0, true));
    assert!(world.known().is_empty(), "the bot does not skip a transaction");
    let tries = || world.chain.rpc.calls_for("getTransaction").len();
    let mut pauses = Vec::new();
    for _ in 0..7 {
        let (count, start) = (tries(), tokio::time::Instant::now());
        while tries() == count {
            tokio::time::sleep(SECOND).await;
        }
        pauses.push((start.elapsed().as_secs_f64() / 30.0).round());
    }
    assert_eq!(pauses, [1.0, 2.0, 4.0, 8.0, 16.0, 30.0, 30.0]);

    let answer = transaction(&["player"], created(1, USDC), Value::Null, Value::Null);
    world.ledger.lock().unwrap().get_mut(&program).unwrap()[0].answer = Ok(answer);
    tokio::time::sleep(16 * MINUTE).await;
    assert_eq!((world.progress(), world.known().len()), ((2, 2, 2 + 1, false), 1));

    // One account with a problem does not stop the others.
    world.hold_fees(USDC, &TOKEN_PROGRAM_ID, 5);
    tokio::time::sleep(HOUR + MINUTE).await;
    assert_eq!(world.progress().1, 3);
    world.happen_with(USDC, "lost swap", time + 5, Value::Null, Err(RpcError::json_rpc(-32602, "no")));
    world.play("new", time + 6, [created(3, USDC), completed(3, 40, 0)].concat());
    tokio::time::sleep(HOUR + MINUTE).await;
    assert_eq!((world.progress().3, world.known().len()), (true, 2));
    assert_eq!(world.progress().0, 3);
    world.shutdown.trigger();
}

#[tokio::test(start_paused = true)]
async fn the_game_in_the_database_names_its_token() {
    let world = world();
    let game = Address([1; 32]).to_base58();
    let row = NewGame {
        game_address: &game,
        creator_telegram_id: "7",
        amount: 5,
        game_type: "coinflip",
        token_mint: Some(USDC),
        ..NewGame::default()
    };
    world.app.stores.games.save_game(&row).unwrap();
    world.play("end", seconds_ago(100), completed(1, 40, 0));
    let _job = world.start();
    tokio::time::sleep(MINUTE).await;
    assert_eq!(world.known(), [(format!("program:end:game:{game}"), USDC.to_string(), 40)]);
    world.shutdown.trigger();
}

/// Puts the accounts of the contract on the chain, with 1, 2, 4 and so on lamports.
fn deploy(world: &World, mints: &[(&str, u64)]) {
    let loader = address(LOADER);
    let code = Address([5; 32]);
    world.chain.set_account(&PROGRAM_ID, &loader, 1, &[&[2, 0, 0, 0][..], &code.0].concat());
    world.chain.set_account(&code, &loader, 2, &[3]);
    world.chain.set_account(&world.app.games.program.oracle_address(), &PROGRAM_ID, 4, &[0]);
    let mut lamports = 4;
    let mut accounts = Vec::new();
    for (index, (mint, fee_amount)) in mints.iter().enumerate() {
        let mint = address(mint);
        let account = Address([20 + u8::try_from(index).unwrap(); 32]);
        let token =
            GameTokenAccount { token_mint: mint, vault_bump: 1, min_amount: 1, fee_amount: *fee_amount, enabled: true };
        world.chain.set_account(&account, &PROGRAM_ID, lamports * 2, &token.encode());
        let data = base64::engine::general_purpose::STANDARD.encode(token.encode());
        let info =
            json!({ "owner": PROGRAM_ID.to_base58(), "lamports": 1, "data": [data, "base64"], "executable": false });
        accounts.push(json!({ "pubkey": account.to_base58(), "account": info }));
        lamports *= 4;
        // A vault of wrapped SOL also holds stakes.
        let is_sol = mint == WRAPPED_SOL_MINT;
        let owner = find_game_vault_pda(&mint, &PROGRAM_ID);
        let data = token_data(&mint, &owner, 1_000, is_sol.then_some(lamports));
        let vault = TokenProgram::Token.account_of(&owner, &mint);
        world.chain.set_account(&vault, &TOKEN_PROGRAM_ID, lamports + if is_sol { 1_000 } else { 0 }, &data);
    }
    world.chain.rpc.on(move |_, method, params| {
        (method == "getProgramAccounts").then(|| {
            assert_eq!(params[0], PROGRAM_ID.to_base58());
            let filter = bs58::encode(discriminators::GAME_TOKEN_ACCOUNT).into_string();
            assert_eq!(params[1]["filters"][0]["memcmp"]["bytes"], filter);
            Ok(json!(accounts))
        })
    });
}

#[tokio::test(start_paused = true)]
async fn the_deposits_are_the_rent_of_the_contract() {
    let world = world();
    let sol = WRAPPED_SOL_MINT.to_base58();
    deploy(&world, &[(USDC, 0), (&sol, 0)]);
    let deposits = || capital::deposits(&world.app);
    assert_eq!(deposits().await, Deposits { lamports: 127, estimated: false });
    assert_eq!(ledger::claimable(&world.app).await, Some(Claimable::default()), "a token without fees is not listed");

    let unknown = Deposits { lamports: 2_437_788_720, estimated: true };
    let vault = |mint: &str| {
        let mint = address(mint);
        TokenProgram::Token.account_of(&find_game_vault_pda(&mint, &PROGRAM_ID), &mint)
    };
    world.chain.remove_account(&vault(USDC));
    assert_eq!(deposits().await, unknown, "a token of 0.2.0 has a vault");
    world.chain.set_account(&vault(USDC), &address(LOADER), 1, &[]);
    assert_eq!(deposits().await, unknown);
    for (owner, data) in
        [(PROGRAM_ID, vec![2; 36]), (address(LOADER), vec![2, 0, 0, 0, 1]), (address(LOADER), vec![1; 36])]
    {
        world.chain.set_account(&PROGRAM_ID, &owner, 1, &data);
        assert_eq!(deposits().await, unknown);
    }
    world.chain.remove_account(&PROGRAM_ID);
    assert_eq!(deposits().await, unknown);
    world.chain.rpc.on(|_, method, _| (method == "getProgramAccounts").then(|| Err(RpcError::json_rpc(-1, "no"))));
    assert_eq!(ledger::claimable(&world.app).await, None);
}

#[tokio::test(start_paused = true)]
async fn contract_0_3_0_has_vaults_for_the_tokens_of_the_oracle() {
    let world = world_on(test_app_with(|config| config.contract_version = ContractVersion::V0_3_0));
    let policy = |mint: &str| {
        json!({
            "mint": mint, "enabled": true, "minimumAmountRaw": "1", "acceptedMinimumAmountRaw": "1",
            "revision": 1, "effectiveAt": "2026-01-01T00:00:00.000Z",
        })
    };
    world.http.json("/token-policies", 200, envelope(json!({ "policies": [policy(USDC), policy(TIMBA)] })));
    deploy(&world, &[(USDC, 9)]);
    assert_eq!(capital::deposits(&world.app).await, Deposits { lamports: 1 + 2 + 4 + 16, estimated: false });
    assert_eq!(ledger::claimable(&world.app).await, Some(Claimable::default()), "winners pay no fee to a vault");

    let world = world_on(test_app_with(|config| config.contract_version = ContractVersion::V0_3_0));
    world.http.json("/token-policies", 500, json!({}));
    deploy(&world, &[]);
    assert!(capital::deposits(&world.app).await.estimated);
}

#[tokio::test(start_paused = true)]
async fn an_admin_gets_the_report() {
    let world = world();
    deploy(&world, &[(USDC, 400_000), (TIMBA, 0)]);
    world.chain.hold(&REFERRAL_ACCOUNT, &TOKEN_PROGRAM_ID, &address(USDC), 1_000_000, 6);
    let price = |usd: f64| json!({ "usdPrice": usd });
    world.http.json("/price/v3", 200, json!({ USDC: price(1.0), WRAPPED_SOL_MINT.to_base58(): price(150.0) }));
    let mut income = event(&section(FIXTURE, "reports")[4]["events"][0]);
    income.timestamp = now_ms() - 8 * DAY_MS;
    world.app.stores.history.record_event(&income).unwrap();

    finance(&world.command()).await.unwrap();
    assert_eq!(
        text_of(&world.tg.calls("sendMessage")[0]),
        "⏳ Building the finance report. You can continue using the bot."
    );
    finance(&world.command()).await.unwrap();
    assert_eq!(text_of(&world.tg.calls("sendMessage")[1]), "⏳ Your finance report is already being built.");
    show_finance(&world.press_of(ADMIN), "7d").await.unwrap();
    assert_eq!(world.tg.calls("answerCallbackQuery")[0]["text"], "Your finance report is already being built.");
    world.idle().await;

    let edits = world.tg.calls("editMessageText");
    assert_eq!((edits.len(), &edits[0]["message_id"], &edits[0]["parse_mode"]), (1, &json!(1_001), &json!("HTML")));
    for part in [
        "Last 30 days",
        "Game fees earned: $0.40",
        "Game completion transactions: $0.00",
        "<b>Game fees claimable</b>\n0.4 USDC ≈ $0.40\n",
        "<b>Swap fees claimable</b>\n1 USDC ≈ $1.00\n",
        "Contract deposits: 0 SOL ≈ $0.00\n",
        "historical backfill has not started",
    ] {
        assert!(text_of(&edits[0]).contains(part), "{part} in {}", text_of(&edits[0]));
    }
    let buttons = json!([[
        { "text": "7 days", "callback_data": "finance:7d" },
        { "text": "30 days", "callback_data": "finance:30d" },
        { "text": "90 days", "callback_data": "finance:90d" },
    ]]);
    assert_eq!(edits[0]["reply_markup"]["inline_keyboard"], buttons);

    world.tg.refuse("editMessageText", 400, "Bad Request: message is not modified");
    show_finance(&world.press_of(ADMIN), "7d").await.unwrap();
    assert_eq!(world.tg.calls("answerCallbackQuery")[1]["text"], "Refreshing finance report…");
    world.idle().await;
    let edits = world.tg.calls("editMessageText");
    assert!(text_of(&edits[1]).contains("Last 7 days") && text_of(&edits[1]).contains("Game fees earned: $0.00"));
    assert_eq!(world.tg.calls("sendMessage").len(), 2);
}

#[tokio::test(start_paused = true)]
async fn nobody_else_sees_the_finances() {
    let world = world();
    finance(&world.message("/finance", false)).await.unwrap();
    let mut group = message(5, "/finance", true);
    group["from"]["id"] = json!(ADMIN);
    finance(&world.ctx(json!({ "update_id": 1, "message": group }))).await.unwrap();
    assert!(world.tg.methods().is_empty());
    show_finance(&world.press("finance:7d", false), "7d").await.unwrap();
    assert_eq!(world.tg.methods(), ["answerCallbackQuery"]);
    assert_eq!(world.tg.calls("answerCallbackQuery")[0]["text"], Value::Null);
    world.idle().await;
}

#[tokio::test(start_paused = true)]
async fn an_admin_hears_about_a_report_that_failed() {
    let world = world();
    world.tg.refuse("editMessageText", 400, "Bad Request: can't parse entities");
    finance(&world.command()).await.unwrap();
    world.idle().await;
    let edits = world.tg.calls("editMessageText");
    assert_eq!((edits.len(), text_of(&edits[1])), (2, FAILED));
    rusqlite::Connection::open(world.dir.path().join("transaction-history.sqlite"))
        .unwrap()
        .execute_batch("DROP TABLE finance_events")
        .unwrap();
    finance(&world.command()).await.unwrap();
    world.idle().await;
    assert_eq!(text_of(&world.tg.calls("editMessageText")[2]), FAILED);
    show_finance(&world.press_of(ADMIN), "90d").await.unwrap();
    world.idle().await;
    assert_eq!(text_of(&world.tg.calls("sendMessage")[2]), FAILED);
    world.tg.refuse("sendMessage", 403, "Forbidden: bot was blocked by the user");
    show_finance(&world.press_of(ADMIN), "90d").await.unwrap();
    world.idle().await;
    assert_eq!(world.tg.calls("sendMessage").len(), 4);
}
