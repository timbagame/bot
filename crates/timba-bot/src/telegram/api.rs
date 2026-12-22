//! Bot API transport: retries, rate limits and the outbound text guard for every method.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use frankenstein::types::{Message, User};
use frankenstein::AsyncTelegramApi;
use futures::future::BoxFuture;
use reqwest::multipart::{Form, Part};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Map, Value};
use timba_runtime::{http_client, warn, Shutdown};
use tokio::time::{timeout, Instant};

use super::error::TgError;
use super::guard::guard_payload;
use super::{parse, patience};

pub const OFFICIAL_API_ROOT: &str = "https://api.telegram.org";
const GET_MEMBER: &str = "getChatMember";
const GET_UPDATES: &str = "getUpdates";
/// How long one request waits for its answer.
const ANSWER_LIMIT: Duration = Duration::from_secs(20);
/// Longer than the 30 seconds a `getUpdates` call may stay open.
const UPDATES_LIMIT: Duration = Duration::from_secs(60);
/// How often a call waits out a rate limit, and the longest one that it waits for. Work that
/// others wait for stops waiting earlier, see [`patience`].
const MAX_RATE_LIMITS: u32 = 3;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);
const FIRST_BACKOFF: Duration = Duration::from_secs(3);
/// No request is repeated later than this after the start of an outage. With [`ANSWER_LIMIT`], a
/// call ends in less than a minute, because a payment must not start long after its command, and a
/// stop waits only 70 seconds.
const PATIENCE: Duration = Duration::from_secs(30);

/// The bot's own account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Me {
    pub id: u64,
    pub username: String,
}

type Wanted = Arc<dyn Fn() -> bool + Send + Sync>;

#[derive(Clone)]
pub struct Telegram {
    transport: Arc<dyn BotTransport>,
    me: Arc<OnceLock<Me>>,
    wanted: Option<Wanted>,
    shutdown: Shutdown,
}

/// A file to upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Upload {
    pub name: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Body {
    Json(Value),
    Form { fields: Map<String, Value>, files: Vec<(String, Upload)> },
}

/// Sends one request once. `Ok` holds Telegram's whole answer, including a refusal.
pub trait BotTransport: Send + Sync {
    fn send<'a>(&'a self, method: &'a str, body: &'a Body) -> BoxFuture<'a, Result<Value, TgError>>;
}

pub struct HttpBotTransport {
    client: reqwest::Client,
    /// `<root>/bot<token>`. Never log it.
    base: String,
}

impl HttpBotTransport {
    pub fn new(root: &str, token: &str) -> anyhow::Result<Self> {
        let client = http_client::client_builder().build()?;
        Ok(Self { client, base: format!("{}/bot{token}", root.trim_end_matches('/')) })
    }

    fn form(fields: &Map<String, Value>, files: &[(String, Upload)]) -> Form {
        let mut form = Form::new();
        for (key, value) in fields.iter().filter(|(key, _)| !files.iter().any(|(file, _)| file == *key)) {
            form = form.text(key.clone(), value.as_str().map_or_else(|| value.to_string(), str::to_string));
        }
        for (key, file) in files {
            form = form.part(key.clone(), Part::bytes(file.bytes.clone()).file_name(file.name.clone()));
        }
        form
    }
}

impl BotTransport for HttpBotTransport {
    fn send<'a>(&'a self, method: &'a str, body: &'a Body) -> BoxFuture<'a, Result<Value, TgError>> {
        Box::pin(async move {
            let no_answer = |error: reqwest::Error| TgError::NoAnswer {
                method: method.to_string(),
                reason: error.without_url().to_string(),
            };
            let limit = if method == GET_UPDATES { UPDATES_LIMIT } else { ANSWER_LIMIT };
            let request = self.client.post(format!("{}/{method}", self.base)).timeout(limit);
            let request = match body {
                Body::Json(params) => request.json(params),
                Body::Form { fields, files } => request.multipart(Self::form(fields, files)),
            };
            request.send().await.map_err(no_answer)?.json().await.map_err(no_answer)
        })
    }
}

impl Telegram {
    pub fn new(transport: Arc<dyn BotTransport>) -> Self {
        Self { transport, me: Arc::default(), wanted: None, shutdown: Shutdown::new() }
    }

    /// The same client, which repeats no request after this shutdown starts.
    pub fn until(self, shutdown: Shutdown) -> Self {
        Self { shutdown, ..self }
    }

    /// Asks Telegram who the bot is. Commands for `@botname` need it, so do it before polling.
    pub async fn identify(&self) -> Result<Me, TgError> {
        let method = "getMe";
        let user = self.call_raw(method, Map::new(), None).await?;
        let id = user.get("id").and_then(Value::as_u64).ok_or_else(|| TgError::decode(method, "no ID"))?;
        let username = user.get("username").and_then(Value::as_str).unwrap_or_default().to_string();
        Ok(self.me.get_or_init(|| Me { id, username }).clone())
    }

    /// The bot's account, once [`Telegram::identify`] has run.
    pub fn me(&self) -> Option<&Me> {
        self.me.get()
    }

    /// A client for messages that can become outdated while they wait. It checks `wanted` before
    /// every attempt, and repeats a request only after a rate limit, because then Telegram
    /// certainly did not send the message.
    pub fn while_wanted(&self, wanted: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        Self { wanted: Some(Arc::new(wanted)), ..self.clone() }
    }

    /// Sends a request, and repeats it after a rate limit and during a short outage. Who must reach
    /// Telegram later than that, or during a stop, keeps the work and calls again.
    async fn call(&self, method: &str, body: Body) -> Result<Value, TgError> {
        let mut rate_limits = 0;
        let (mut outage_start, mut backoff) = (Instant::now(), FIRST_BACKOFF);
        loop {
            if self.wanted.as_ref().is_some_and(|wanted| !wanted()) {
                return Err(TgError::Unwanted { method: method.to_string() });
            }
            let error = match self.transport.send(method, &body).await.and_then(|answer| result(method, answer)) {
                Err(error) => error,
                done => return done,
            };
            let wait = match error.retry_after() {
                Some(wait)
                    if wait <= MAX_RETRY_AFTER
                        && rate_limits < MAX_RATE_LIMITS
                        && (self.wanted.is_none() || error.is_rate_limited())
                        && patience::take(wait) =>
                {
                    rate_limits += 1;
                    (outage_start, backoff) = (Instant::now() + wait, FIRST_BACKOFF);
                    wait
                }
                _ if self.wanted.is_none() && error.is_outage() && outage_start.elapsed() + backoff <= PATIENCE => {
                    warn!("{error}; trying again in {}s", backoff.as_secs());
                    backoff *= 2;
                    backoff / 2
                }
                _ => return Err(error),
            };
            if timeout(wait, self.shutdown.wait()).await.is_ok() {
                return Err(error);
            }
        }
    }

    /// Asks for updates once. The polling loop decides about failures and waits.
    pub async fn updates(&self, params: Value) -> Result<Vec<Value>, TgError> {
        match result(GET_UPDATES, self.transport.send(GET_UPDATES, &Body::Json(params)).await?)? {
            Value::Array(updates) => Ok(updates),
            _ => Err(TgError::decode(GET_UPDATES, "the result is not a list")),
        }
    }

    /// Calls a method with raw parameters, and with a file to upload when there is one.
    pub(crate) async fn call_raw(
        &self,
        method: &str,
        fields: Map<String, Value>,
        file: Option<(&str, Upload)>,
    ) -> Result<Value, TgError> {
        let fields = guard_payload(Value::Object(fields));
        let body = match (fields, file) {
            (Value::Object(fields), Some((key, upload))) => {
                Body::Form { fields, files: vec![(key.to_string(), upload)] }
            }
            (fields, _) => Body::Json(fields),
        };
        self.call(method, body).await
    }

    /// Someone's account as Telegram knows it in this chat, even after they left. Only the account
    /// is read, so new kinds of members and rights cannot break it.
    pub async fn chat_member(&self, chat_id: i64, user_id: u64) -> Result<User, TgError> {
        let user = self.member(chat_id, user_id).await?.get_mut("user").map(Value::take).unwrap_or_default();
        serde_json::from_value(user).map_err(|error| TgError::decode(GET_MEMBER, error))
    }

    /// Whether someone is in a chat now.
    pub async fn is_chat_member(&self, chat_id: i64, user_id: u64) -> Result<bool, TgError> {
        let member = self.member(chat_id, user_id).await?;
        Ok(match member["status"].as_str() {
            Some("member" | "administrator" | "creator") => true,
            // They keep the restriction after they left.
            Some("restricted") => member["is_member"] == true,
            _ => false,
        })
    }

    /// Whether someone is the owner or an admin of a group.
    pub async fn is_chat_admin(&self, chat_id: i64, user_id: u64) -> Result<bool, TgError> {
        let member = self.member(chat_id, user_id).await?;
        Ok(matches!(member["status"].as_str(), Some("administrator" | "creator")))
    }

    async fn member(&self, chat_id: i64, user_id: u64) -> Result<Value, TgError> {
        let fields = Map::from_iter([("chat_id".to_string(), json!(chat_id)), ("user_id".to_string(), json!(user_id))]);
        self.call_raw(GET_MEMBER, fields, None).await
    }

    /// Calls a method that answers with the message it sent.
    pub(super) async fn call_for_message(
        &self,
        method: &str,
        fields: Map<String, Value>,
        file: Option<(&str, Upload)>,
    ) -> Result<Message, TgError> {
        let sent = self.call_raw(method, fields, file).await?;
        parse::message(sent).map_err(|error| TgError::decode(method, error))
    }
}

/// The result in Telegram's answer, or what Telegram refused.
fn result(method: &str, mut answer: Value) -> Result<Value, TgError> {
    if answer.get("ok") == Some(&Value::Bool(true)) {
        return Ok(answer.get_mut("result").map(Value::take).unwrap_or_default());
    }
    let Some(code) = answer.get("error_code").and_then(Value::as_u64) else {
        return Err(TgError::decode(method, "neither a result nor an error"));
    };
    let parameter = |name: &str| answer.get("parameters").and_then(|parameters| parameters.get(name));
    Err(TgError::Refused {
        method: method.to_string(),
        code,
        description: answer.get("description").and_then(Value::as_str).unwrap_or_default().to_string(),
        retry_after: parameter("retry_after").and_then(Value::as_u64),
        migrate_to_chat_id: parameter("migrate_to_chat_id").and_then(Value::as_i64),
    })
}

/// The typed methods of `frankenstein`, for calls without a helper in this module.
#[async_trait::async_trait]
impl AsyncTelegramApi for Telegram {
    type Error = TgError;

    async fn request<Params, Output>(&self, method: &str, params: Option<Params>) -> Result<Output, TgError>
    where
        Params: Serialize + std::fmt::Debug + Send,
        Output: DeserializeOwned,
    {
        let decode = |error: serde_json::Error| TgError::decode(method, error);
        let params = params.map(serde_json::to_value).transpose().map_err(decode)?;
        let body = Body::Json(guard_payload(params.unwrap_or_else(|| json!({}))));
        let result = self.call(method, body).await?;
        serde_json::from_value(json!({ "ok": true, "result": result })).map_err(decode)
    }

    async fn request_with_form_data<Params, Output>(
        &self,
        method: &str,
        _params: Params,
        _files: Vec<(&str, PathBuf)>,
    ) -> Result<Output, TgError>
    where
        Params: Serialize + std::fmt::Debug + Send,
        Output: DeserializeOwned,
    {
        // Files come from memory, through [`super::Media::PhotoFile`].
        Err(TgError::decode(method, "uploads from a path are not supported"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telegram::Outgoing;
    use crate::testing::FakeTelegram;
    use frankenstein::methods::SendPhotoParams;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::time::Instant;

    fn telegram() -> (Telegram, Arc<FakeTelegram>) {
        let fake = Arc::new(FakeTelegram::default());
        (Telegram::new(fake.clone()), fake)
    }

    fn limited(seconds: u64) -> Value {
        json!({
            "ok": false, "error_code": 429, "description": "Too Many Requests",
            "parameters": { "retry_after": seconds },
        })
    }

    fn lost() -> TgError {
        TgError::NoAnswer { method: "sendMessage".into(), reason: "connection reset".into() }
    }

    #[tokio::test(start_paused = true)]
    async fn waits_as_long_as_telegram_asks() {
        let (tg, fake) = telegram();
        fake.answer("sendMessage", Ok(limited(60)));
        let start = Instant::now();
        tg.send(5, "hi").await.unwrap();
        assert_eq!(start.elapsed().as_secs(), 60);
        assert_eq!(fake.calls("sendMessage"), vec![json!({ "chat_id": 5, "text": "hi" }); 2]);
    }

    #[tokio::test(start_paused = true)]
    async fn gives_up_after_three_retries_or_a_long_wait() {
        let (tg, fake) = telegram();
        (0..4).for_each(|_| fake.answer("sendMessage", Ok(limited(1))));
        let start = Instant::now();
        assert_eq!(tg.send(5, "hi").await.unwrap_err().code(), Some(429));
        assert_eq!((fake.calls("sendMessage").len(), start.elapsed().as_secs()), (4, 3));
        // Longer than 16 bits can count, as Telegram does for repeated floods.
        fake.answer("sendMessage", Ok(limited(86_400)));
        let error = tg.send(5, "hi").await.unwrap_err();
        assert_eq!(error.retry_after(), Some(Duration::from_secs(86_400)));
        assert_eq!(fake.calls("sendMessage").len(), 5);
    }

    #[tokio::test(start_paused = true)]
    async fn backs_off_after_server_errors_and_lost_answers() {
        let (tg, fake) = telegram();
        fake.refuse("sendMessage", 502, "Bad Gateway");
        fake.answer("sendMessage", Err(lost()));
        fake.answer("sendMessage", Err(lost()));
        fake.answer("sendMessage", Ok(limited(1)));
        fake.refuse("sendMessage", 500, "Internal");
        let start = Instant::now();
        tg.send(5, "hi").await.unwrap();
        assert_eq!(start.elapsed().as_secs(), 3 + 6 + 12 + 1 + 3, "a rate limit starts the backoff again");
    }

    #[tokio::test(start_paused = true)]
    async fn gives_up_when_telegram_stays_silent() {
        let (tg, fake) = telegram();
        (0..5).for_each(|_| fake.answer("sendMessage", Err(lost())));
        let start = Instant::now();
        assert_eq!(tg.send(5, "hi").await.unwrap_err(), lost());
        assert_eq!((fake.calls("sendMessage").len(), start.elapsed().as_secs()), (4, 3 + 6 + 12));
    }

    #[tokio::test(start_paused = true)]
    async fn repeats_nothing_half_a_minute_after_the_start_of_an_outage() {
        for (seconds, calls) in [(27, 2), (28, 1)] {
            let (tg, fake) = telegram();
            fake.delay("sendMessage", Duration::from_secs(seconds));
            fake.answer("sendMessage", Err(lost()));
            assert_eq!(tg.send(5, "hi").await.is_ok(), calls == 2);
            assert_eq!(fake.calls("sendMessage").len(), calls);
        }
        let (tg, fake) = telegram();
        fake.answer("sendMessage", Ok(limited(60)));
        fake.answer("sendMessage", Err(lost()));
        tg.send(5, "hi").await.unwrap();
        assert_eq!(fake.calls("sendMessage").len(), 3, "the wait for Telegram is no outage");
    }

    #[tokio::test(start_paused = true)]
    async fn repeats_nothing_after_a_stop() {
        for answer in [Ok(limited(50)), Err(lost())] {
            let (tg, fake) = telegram();
            let shutdown = Shutdown::new();
            let tg = tg.until(shutdown.clone());
            (0..2).for_each(|_| fake.answer("sendMessage", answer.clone()));
            let start = Instant::now();
            let stop = async {
                tokio::time::sleep(Duration::from_secs(2)).await;
                shutdown.trigger();
            };
            let (sent, ()) = tokio::join!(tg.send(5, "hi"), stop);
            assert!(sent.is_err());
            assert!(tg.send(5, "hi").await.is_err());
            assert_eq!((fake.calls("sendMessage").len(), start.elapsed().as_secs()), (2, 2));
            tg.send(5, "hi").await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_unwanted_message_is_not_sent_again() {
        let (tg, fake) = telegram();
        let wanted = Arc::new(AtomicBool::new(true));
        let while_wanted = tg.while_wanted({
            let wanted = wanted.clone();
            move || wanted.load(Ordering::Relaxed)
        });
        fake.answer("sendMessage", Ok(limited(9)));
        while_wanted.send(5, "hi").await.unwrap();
        assert_eq!(fake.calls("sendMessage").len(), 2, "Telegram did not send the first one");
        fake.answer("sendMessage", Err(lost()));
        assert_eq!(while_wanted.send(5, "hi").await.unwrap_err(), lost(), "it may have arrived");
        fake.refuse("sendMessage", 502, "Bad Gateway");
        assert_eq!(while_wanted.send(5, "hi").await.unwrap_err().code(), Some(502));
        let odd = json!({ "ok": false, "error_code": 400, "description": "", "parameters": { "retry_after": 1 } });
        fake.answer("sendMessage", Ok(odd));
        assert_eq!(while_wanted.send(5, "hi").await.unwrap_err().code(), Some(400));
        wanted.store(false, Ordering::Relaxed);
        let error = while_wanted.send(5, "hi").await.unwrap_err();
        assert_eq!(error, TgError::Unwanted { method: "sendMessage".into() });
        assert_eq!(fake.calls("sendMessage").len(), 5);
    }

    #[tokio::test]
    async fn answers_without_a_result_are_errors() {
        let (tg, fake) = telegram();
        fake.answer("sendMessage", Ok(json!({ "surprise": 1 })));
        assert!(matches!(tg.send(5, "hi").await, Err(TgError::Decode { .. })));
        fake.answer("sendMessage", Ok(json!({ "ok": true, "result": true })));
        assert!(matches!(tg.send(5, "hi").await, Err(TgError::Decode { .. })));
        fake.answer("getMe", Ok(json!({ "ok": true })));
        assert!(matches!(tg.identify().await, Err(TgError::Decode { .. })));
        fake.answer("getUpdates", Ok(json!({ "ok": true, "result": {} })));
        assert!(matches!(tg.updates(json!({})).await, Err(TgError::Decode { .. })));
        let migrated = json!({
            "ok": false, "error_code": 400, "description": "group upgraded", "parameters": { "migrate_to_chat_id": -100 },
        });
        fake.answer("sendMessage", Ok(migrated));
        let error = tg.send(5, "hi").await.unwrap_err();
        assert!(matches!(error, TgError::Refused { migrate_to_chat_id: Some(-100), .. }), "{error:?}");
    }

    #[tokio::test]
    async fn knows_itself_after_asking() {
        let (tg, _) = telegram();
        assert_eq!(tg.me(), None);
        tg.identify().await.unwrap();
        assert_eq!(tg.clone().me(), Some(&Me { id: 99, username: "timba_bot".into() }));
    }

    #[tokio::test]
    async fn typed_calls_are_guarded_and_cannot_upload() {
        let (tg, fake) = telegram();
        let photo = |photo: frankenstein::input_file::FileUpload| {
            SendPhotoParams::builder().chat_id(5).photo(photo).caption("HTTP 500").build()
        };
        tg.send_photo(&photo("file".to_string().into())).await.unwrap();
        assert_eq!(fake.calls("sendPhoto")[0]["caption"], crate::error::GENERIC_ERROR);
        assert!(tg.send_photo(&photo(PathBuf::from("/x.png").into())).await.is_err());
        assert!(matches!(tg.get_me().await, Err(TgError::Decode { .. })), "a call without parameters");
        assert_eq!(fake.calls("getMe"), [json!({})]);
    }

    #[tokio::test]
    async fn uploads_go_as_a_form() {
        let (tg, fake) = telegram();
        let upload = Upload { name: "card.png".into(), bytes: vec![1, 2] };
        tg.send(5, Outgoing::text("HTTP 500").photo_file(upload.clone())).await.unwrap();
        let guarded = json!({ "chat_id": 5, "caption": crate::error::GENERIC_ERROR });
        assert_eq!(fake.calls("sendPhoto"), [guarded]);
        assert_eq!(*fake.uploads.lock().unwrap(), [("photo".to_string(), upload)]);
    }
}
