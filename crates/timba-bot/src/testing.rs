//! In-memory services for unit tests. No sockets, so tests can pause the clock.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::future::BoxFuture;
use serde_json::{json, Value};

use crate::app::App;
use crate::config::Config;
use crate::http::{HttpError, HttpTransport, Request, Response};
use crate::telegram::api::{Body, BotTransport};
use crate::telegram::{parse_update, Ctx, Telegram, TgError, Upload};
use crate::tokens::registry::USDC_MINT;
use crate::wallet::testing::FakeChain;

/// How a message shows somebody or something with the name `ERROR`: with an invisible character
/// between the letters, so that nobody takes the message for a leaked error.
pub const ERROR_SHOWN: &str = "E\u{2060}R\u{2060}R\u{2060}O\u{2060}R";

/// Stands for no answer at all, see [`FakeTelegram::hang`].
const HANG: &str = "hang";

/// A Telegram server that records every call. Answers come from [`FakeTelegram::answer`], or
/// are what Telegram sends for a request that worked.
#[derive(Default)]
pub struct FakeTelegram {
    calls: Mutex<Vec<(String, Value)>>,
    answers: Mutex<HashMap<String, VecDeque<Result<Value, TgError>>>>,
    delays: Mutex<HashMap<String, VecDeque<Duration>>>,
    last_message_id: Mutex<i64>,
    /// The files of every call, with the names of their fields.
    pub uploads: Mutex<Vec<(String, Upload)>>,
}

impl FakeTelegram {
    /// Queues the next answer to a method: `{"ok": ...}` as Telegram sends it, or no answer.
    pub fn answer(&self, method: &str, answer: Result<Value, TgError>) {
        self.answers.lock().unwrap().entry(method.into()).or_default().push_back(answer);
    }

    /// Telegram is too busy for the next call to a method.
    pub fn limit(&self, method: &str, seconds: u64) {
        let parameters = json!({ "retry_after": seconds });
        let answer =
            json!({ "ok": false, "error_code": 429, "description": "Too Many Requests", "parameters": parameters });
        self.answer(method, Ok(answer));
    }

    pub fn refuse(&self, method: &str, code: u64, description: &str) {
        self.answer(method, Ok(json!({ "ok": false, "error_code": code, "description": description })));
    }

    /// Telegram works again: it forgets the queued answers and delays.
    pub fn recover(&self) {
        self.answers.lock().unwrap().clear();
        self.delays.lock().unwrap().clear();
    }

    /// The next call to a method never gets an answer.
    pub fn hang(&self, method: &str) {
        self.answer(method, Err(TgError::Unwanted { method: HANG.into() }));
    }

    /// The next answer to a method takes this long.
    pub fn delay(&self, method: &str, delay: Duration) {
        self.delays.lock().unwrap().entry(method.into()).or_default().push_back(delay);
    }

    /// The parameters of every call to a method.
    pub fn calls(&self, method: &str) -> Vec<Value> {
        let calls = self.calls.lock().unwrap();
        calls.iter().filter(|(name, _)| name == method).map(|(_, params)| params.clone()).collect()
    }

    /// The calls since the last time, with their parameters. The other functions forget them.
    pub fn take_calls(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut self.calls.lock().unwrap())
    }

    /// The names of all calls, in order.
    pub fn methods(&self) -> Vec<String> {
        self.calls.lock().unwrap().iter().map(|(name, _)| name.clone()).collect()
    }

    fn default_answer(&self, method: &str, params: &Value) -> Value {
        let result = match method {
            "getUpdates" => json!([]),
            "getMe" => json!({ "id": 99, "is_bot": true, "first_name": "Timba", "username": "timba_bot" }),
            _ if method.starts_with("send") || method.starts_with("editMessage") => {
                let id = params.get("message_id").cloned().unwrap_or_else(|| {
                    let mut last = self.last_message_id.lock().unwrap();
                    *last += 1;
                    json!(1000 + *last)
                });
                let chat = params.get("chat_id").cloned().unwrap_or(json!(1));
                let kind = if chat.as_i64().is_some_and(|id| id < 0) { "supergroup" } else { "private" };
                json!({
                    "message_id": id, "date": 1, "chat": { "id": chat, "type": kind },
                    "text": params.get("text").cloned().unwrap_or(json!("")),
                })
            }
            _ => json!(true),
        };
        json!({ "ok": true, "result": result })
    }
}

impl BotTransport for FakeTelegram {
    fn send<'a>(&'a self, method: &'a str, body: &'a Body) -> BoxFuture<'a, Result<Value, TgError>> {
        let params = match body {
            Body::Json(params) => params.clone(),
            Body::Form { fields, files } => {
                self.uploads.lock().unwrap().extend(files.iter().cloned());
                Value::Object(fields.clone())
            }
        };
        self.calls.lock().unwrap().push((method.to_string(), params.clone()));
        let queued = self.answers.lock().unwrap().get_mut(method).and_then(VecDeque::pop_front);
        let answer = queued.unwrap_or_else(|| Ok(self.default_answer(method, &params)));
        let delay = self.delays.lock().unwrap().get_mut(method).and_then(VecDeque::pop_front);
        Box::pin(async move {
            if let Some(delay) = delay {
                tokio::time::sleep(delay).await;
            }
            match answer {
                Err(TgError::Unwanted { method }) if method == HANG => std::future::pending().await,
                answer => answer,
            }
        })
    }
}

type Handler = Box<dyn Fn(&Request) -> Option<Result<Response, HttpError>> + Send + Sync>;

/// HTTP services that answer from handlers, the newest first. A request without a handler panics.
#[derive(Default)]
pub struct FakeHttp {
    handlers: Mutex<Vec<Handler>>,
    pub requests: Mutex<Vec<Request>>,
    /// Whether each answer comes in the last moment of its limit.
    pub is_slow: AtomicBool,
}

impl FakeHttp {
    pub fn on(&self, handler: impl Fn(&Request) -> Option<Result<Response, HttpError>> + Send + Sync + 'static) {
        self.handlers.lock().unwrap().insert(0, Box::new(handler));
    }

    /// Answers requests whose URL contains `part` with this JSON.
    pub fn json(&self, part: &str, status: u16, body: Value) {
        let part = part.to_string();
        self.on(move |request| {
            let body = body.to_string().into_bytes();
            request.url.contains(&part).then(|| Ok(Response { status, headers: Vec::new(), body }))
        });
    }
}

impl HttpTransport for FakeHttp {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, HttpError>> {
        let answer = self.handlers.lock().unwrap().iter().find_map(|handler| handler(&request));
        let answer = answer.unwrap_or_else(|| panic!("no fake answer for {} {}", request.method, request.url));
        let delay = if self.is_slow.load(Ordering::SeqCst) { request.timeout } else { Duration::ZERO };
        self.requests.lock().unwrap().push(request);
        Box::pin(async move {
            tokio::time::sleep(delay).await;
            answer
        })
    }
}

/// An app on fakes, with its databases in a directory that lives as long as this value.
pub struct TestApp {
    pub app: Arc<App>,
    pub tg: Arc<FakeTelegram>,
    pub http: Arc<FakeHttp>,
    /// Solana, behind the wallet.
    pub chain: FakeChain,
    pub dir: tempfile::TempDir,
}

pub fn test_config(database_dir: PathBuf) -> Config {
    Config {
        database_dir,
        solana_endpoints: Some("http://rpc.invalid".into()),
        // Nothing listens there, so the connection fails at once.
        solana_websocket: Some("ws://127.0.0.1:1".into()),
        ..Config::for_tests()
    }
}

pub fn test_app() -> TestApp {
    test_app_with(|_| ())
}

/// An app with other settings. Jupiter answers, but knows no prices and no names of tokens.
pub fn test_app_with(change: impl FnOnce(&mut Config)) -> TestApp {
    let dir = tempfile::tempdir().unwrap();
    let (tg, chain) = (Arc::new(FakeTelegram::default()), FakeChain::default());
    let http = chain.http.clone();
    http.json("/tokens/v2/tag?query=verified", 200, json!([{ "id": USDC_MINT, "symbol": "USDC" }]));
    http.json("/price/v3", 200, json!({}));
    http.json("/tokens/v2/search", 200, json!([]));
    let mut config = test_config(dir.path().into());
    change(&mut config);
    let app = App::with_transports(config, Telegram::new(tg.clone()), http.clone(), chain.wallet()).unwrap();
    TestApp { app: Arc::new(app), tg, http, chain, dir }
}

impl TestApp {
    /// Starts a new app on the same files, as after a crash.
    pub fn restart(&mut self) {
        let (config, tg) = (self.app.config.clone(), Telegram::new(self.tg.clone()));
        self.app = Arc::new(App::with_transports(config, tg, self.http.clone(), self.chain.wallet()).unwrap());
    }

    /// Runs SQL on a database file of the bot, as another program would.
    pub fn sql(&self, file: &str, sql: &str) {
        rusqlite::Connection::open(self.dir.path().join(file)).unwrap().execute_batch(sql).unwrap();
    }

    /// An update as Telegram sends it.
    pub fn ctx(&self, update: Value) -> Ctx {
        Ctx::new(self.app.clone(), parse_update(update).unwrap())
    }

    /// A message from user 7 (`@alice`) in a private chat, or in group -100 when `group`.
    pub fn message(&self, text: &str, group: bool) -> Ctx {
        self.ctx(json!({ "update_id": 1, "message": message(5, text, group) }))
    }

    /// A press on a button under message 5.
    pub fn press(&self, data: &str, group: bool) -> Ctx {
        self.ctx(json!({ "update_id": 1, "callback_query": {
            "id": "cb1", "from": alice(), "chat_instance": "1", "data": data, "message": message(5, "menu", group),
        }}))
    }
}

pub fn alice() -> Value {
    json!({ "id": 7, "is_bot": false, "first_name": "Alice", "username": "alice" })
}

pub fn message(id: i64, text: &str, group: bool) -> Value {
    let chat = if group {
        json!({ "id": -100, "type": "supergroup", "title": "Group" })
    } else {
        json!({ "id": 7, "type": "private", "first_name": "Alice" })
    };
    json!({ "message_id": id, "date": timba_runtime::time::now_secs(), "from": alice(), "chat": chat, "text": text })
}

/// The rows of one section of a fixture that the TypeScript bot wrote, see `fixtures/`.
pub fn section(fixture: &str, name: &str) -> Vec<Value> {
    let fixture: Value = serde_json::from_str(fixture).unwrap();
    fixture[name].as_array().unwrap().clone()
}
