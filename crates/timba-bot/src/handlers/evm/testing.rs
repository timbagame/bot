//! The EVM games on a made-up chain.

use std::collections::BTreeMap;
use std::ops::Deref;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use alloy_primitives::{Address, B256, U256};
use parity::evm::Evm as FakeEvm;
use serde_json::{json, Value};
use timba_runtime::time::now_secs;
use timba_runtime::Shutdown;

use super::{cards, journal, open, Evm};
use crate::app::App;
use crate::http::{HttpError, Request, Response};
use crate::store::evm::{Action, ActionPhase};
use crate::telegram::{Ctx, Telegram};
use crate::testing::{alice, test_app_with, test_config, TestApp};
use crate::wallet::testing::write_secret;

pub const VALUES: &str = include_str!("../../../fixtures/evm/values.json");
pub const CONTRACT: Address = Address::repeat_byte(0x11);
/// One whole token.
pub const ONE: u64 = 1_000_000;
/// The first message that the bot sends in a test.
pub const FIRST: i64 = 1001;
pub const GROUP: i64 = -100;
/// The hosts of the configuration.
pub const NODE: &str = "http://node.invalid/";
pub const ORACLE: &str = "http://oracle.invalid/";

/// The files that `EVM_BOT_CONFIG_FILE` leads to, with other settings.
pub fn configure(test: &TestApp, change: impl FnOnce(&mut Value)) -> PathBuf {
    let path = |name: &str| test.dir.path().join(name);
    write_secret(&path("token"), "oracle token");
    let mut settings = crate::testing::section(VALUES, "settings").remove(0);
    settings["oracleTokenFile"] = json!(path("token"));
    settings["database"] = json!(path("evm.sqlite"));
    change(&mut settings);
    std::fs::write(path("evm.json"), settings.to_string()).unwrap();
    path("evm.json")
}

/// An app with the EVM games. The wallets of users 7 and 8 have 1 ETH and 20 TEST each.
pub struct TestEvm {
    pub test: TestApp,
    chain: Arc<Mutex<FakeEvm>>,
    /// The token of 6 decimals with the symbol TEST and a minimum of 0.1.
    pub token: Address,
    /// The methods of nodes and the paths of the oracle that fail now, with their answers. The path
    /// of a node before a method means only this node.
    trouble: Arc<Mutex<BTreeMap<String, Trouble>>>,
}

#[derive(Debug, Clone)]
pub enum Trouble {
    /// No answer at all.
    Silence,
    /// Another answer: the whole body.
    Answer(u16, Value),
}

impl Deref for TestEvm {
    type Target = TestApp;

    fn deref(&self) -> &TestApp {
        &self.test
    }
}

pub fn evm() -> TestEvm {
    evm_with(|_| ())
}

/// The last part of a URL, or the method of a request to a node.
fn name_of(request: &Request, body: &Value) -> String {
    match body["method"].as_str() {
        Some(method) => method.into(),
        None => format!("/{}", request.url.strip_prefix(ORACLE).unwrap_or_default()),
    }
}

pub fn evm_with(change: impl FnOnce(&mut Value)) -> TestEvm {
    let test = before_start(change);
    open(&test.app, test.app.config.evm_file.as_ref().unwrap()).unwrap();
    test
}

/// An app with the configuration of the EVM games, before they start.
pub fn before_start(change: impl FnOnce(&mut Value)) -> TestEvm {
    let test = test_app_with(|config| config.evm_file = Some(config.database_dir.join("evm.json")));
    let mut chain = FakeEvm::new(31337, CONTRACT, now_secs().unsigned_abs()).unwrap();
    let token = chain.add_token("TEST", 6, U256::from(ONE / 10));
    for user in [7, 8] {
        let owner = test.app.wallet.evm_signer(user).unwrap().address();
        chain.state.coins.insert(owner, U256::from(10).pow(U256::from(18)));
        chain.state.give(token, owner, U256::from(20 * ONE));
    }
    let chain = Arc::new(Mutex::new(chain));
    let trouble: Arc<Mutex<BTreeMap<String, Trouble>>> = Arc::default();
    let (node, problems) = (chain.clone(), trouble.clone());
    test.http.on(move |request| {
        if !request.url.starts_with(NODE) && !request.url.starts_with(ORACLE) {
            return None;
        }
        let body: Value = request.body.as_deref().map_or(Value::Null, |body| serde_json::from_slice(body).unwrap());
        let name = name_of(request, &body);
        let node_name = format!("{} {name}", request.url.strip_prefix(NODE).unwrap_or_default());
        let problem = [&node_name, &name].iter().find_map(|name| problems.lock().unwrap().get(*name).cloned());
        let (status, answer) = match problem {
            Some(Trouble::Silence) => return Some(Err(HttpError::Timeout { host: "node.invalid".into() })),
            Some(Trouble::Answer(status, answer)) => (status, answer),
            None if request.url.starts_with(NODE) => (200, node.lock().unwrap().rpc(&body)),
            None => node.lock().unwrap().oracle(request.method.as_str(), &name, &body).unwrap(),
        };
        Some(Ok(Response { status, headers: Vec::new(), body: answer.to_string().into_bytes() }))
    });
    configure(&test, change);
    TestEvm { test, chain, token, trouble }
}

impl TestEvm {
    pub fn chain(&self) -> MutexGuard<'_, FakeEvm> {
        self.chain.lock().unwrap()
    }

    pub fn evm(&self) -> &Evm {
        self.app.states.evm.evm.get().unwrap()
    }

    pub fn wallet_of(&self, user: u64) -> Address {
        self.app.wallet.evm_signer(user).unwrap().address()
    }

    /// The tokens of a wallet.
    pub fn balance(&self, user: u64) -> u64 {
        self.chain().state.balance(self.token, self.wallet_of(user)).to()
    }

    /// Requests with this name fail until [`Self::repair`].
    pub fn break_down(&self, name: &str, trouble: Trouble) {
        self.trouble.lock().unwrap().insert(name.into(), trouble);
    }

    pub fn repair(&self) {
        self.trouble.lock().unwrap().clear();
    }

    /// The process ends, and another one starts with the same databases.
    pub fn restart(&mut self) {
        let (tg, http) = (Telegram::new(self.tg.clone()), self.http.clone());
        let config = test_config(self.dir.path().into());
        let app = App::with_transports(config, tg, http, self.test.chain.wallet()).unwrap();
        open(&app, &self.dir.path().join("evm.json")).unwrap();
        self.test.app = Arc::new(app);
    }

    /// One turn of the transactions.
    pub async fn sign(&self) {
        journal::run(self.app.clone(), Shutdown::default()).await.unwrap();
    }

    /// One turn of the messages, with a look at every game.
    pub async fn show(&self) {
        self.sql("evm.sqlite", "UPDATE game_messages SET next_check = 0");
        cards::run(self.app.clone(), Shutdown::default()).await.unwrap();
    }

    /// Everything that an action still needs, block after block.
    pub async fn settle(&self) {
        for _ in 0..8 {
            self.sign().await;
            self.chain().mine(2);
        }
        self.show().await;
    }

    /// A message that a person sends.
    pub fn said(&self, update: u64, user: u64, chat: i64, text: &str) -> Ctx {
        self.ctx(json!({ "update_id": update, "message": message(update, user, chat, text) }))
    }

    /// Sends a command, and returns whether the EVM games took it.
    pub async fn say(&self, update: u64, user: u64, chat: i64, text: &str) -> bool {
        super::message(&self.said(update, user, chat, text)).await.unwrap()
    }

    /// Presses a button below the message `at`.
    pub async fn press(&self, update: u64, user: u64, at: (i64, i64), data: &str) {
        let (chat, menu) = at;
        let ctx = self.ctx(json!({ "update_id": update, "callback_query": {
            "id": update.to_string(), "from": person(user), "chat_instance": "1", "data": data,
            "message": message_of(menu, 99, chat, "menu"),
        }}));
        super::press(&ctx, data).await.unwrap();
    }

    /// The texts of all calls to a method.
    pub fn texts(&self, method: &str) -> Vec<String> {
        self.tg.calls(method).iter().map(|call| call["text"].as_str().unwrap_or_default().into()).collect()
    }

    /// What the user got last with this method.
    pub fn last(&self, method: &str) -> String {
        self.texts(method).pop().unwrap_or_default()
    }

    pub fn action(&self, id: &str) -> Action {
        self.evm().store.action(id).unwrap().unwrap()
    }

    pub fn phase(&self, id: &str) -> ActionPhase {
        self.action(id).phase
    }

    /// The only game of the chain.
    pub fn game_id(&self) -> B256 {
        *self.chain().state.games.keys().next().unwrap()
    }

    /// Makes an action as old as this, in milliseconds.
    pub fn age(&self, id: &str, age: i64) {
        let created_at = timba_runtime::time::now_ms() - age;
        let sql = format!("UPDATE actions SET body = json_set(body, '$.createdAt', {created_at}) WHERE id = '{id}'");
        self.sql("evm.sqlite", &sql);
    }
}

pub fn person(id: u64) -> Value {
    match id {
        7 => alice(),
        _ => json!({ "id": id, "is_bot": id == 99, "first_name": "Bob", "username": format!("user{id}") }),
    }
}

pub fn message_of(id: i64, from: u64, chat: i64, text: &str) -> Value {
    let kind = if chat < 0 { "supergroup" } else { "private" };
    json!({
        "message_id": id, "date": now_secs(), "from": person(from), "text": text,
        "chat": { "id": chat, "type": kind, "title": "Group", "first_name": "Someone" },
    })
}

/// A message with the mark that Telegram gives to a command.
pub fn message(id: u64, from: u64, chat: i64, text: &str) -> Value {
    let mut message = message_of(id as i64, from, chat, text);
    if text.starts_with('/') {
        let length = text.split(' ').next().unwrap().len();
        message["entities"] = json!([{ "type": "bot_command", "offset": 0, "length": length }]);
    }
    message
}
