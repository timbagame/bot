//! Bot API transport: retries, rate limits and the outbound text guard for every method.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use frankenstein::response::ErrorResponse;
use frankenstein::AsyncTelegramApi;
use futures::future::BoxFuture;
use reqwest::multipart::{Form, Part};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use timba_runtime::{http_client, warn};

use super::guard::guard_payload;

pub const OFFICIAL_API_ROOT: &str = "https://api.telegram.org";
/// Longer than the 30 seconds a `getUpdates` call may stay open.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_RETRIES: u32 = 3;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);
const FIRST_BACKOFF: Duration = Duration::from_secs(3);
const MAX_BACKOFF: Duration = Duration::from_secs(3600);

/// A failed Bot API call. The text never contains the request URL, which holds the bot token.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TgError {
    /// Telegram answered and refused the request.
    #[error("Telegram refused {method}: {description} ({code})")]
    Refused {
        method: String,
        code: u64,
        description: String,
        retry_after: Option<u64>,
        migrate_to_chat_id: Option<i64>,
    },
    /// No answer arrived, so the request may still have worked.
    #[error("Telegram did not answer {method}: {reason}")]
    NoAnswer { method: String, reason: String },
    #[error("Telegram sent an unexpected answer to {method}: {reason}")]
    Decode { method: String, reason: String },
}

impl TgError {
    pub fn code(&self) -> Option<u64> {
        match self {
            Self::Refused { code, .. } => Some(*code),
            _ => None,
        }
    }

    /// What Telegram said about a refused request, or an empty text.
    pub fn description(&self) -> &str {
        match self {
            Self::Refused { description, .. } => description,
            _ => "",
        }
    }

    pub fn retry_after(&self) -> Option<Duration> {
        match self {
            Self::Refused { retry_after, .. } => retry_after.map(Duration::from_secs),
            _ => None,
        }
    }

    /// Whether the description contains one of these lowercase phrases.
    pub fn mentions(&self, phrases: &[&str]) -> bool {
        let description = self.description().to_lowercase();
        phrases.iter().any(|phrase| description.contains(phrase))
    }
}

#[derive(Clone)]
pub struct Telegram {
    transport: Arc<dyn BotTransport>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Body {
    Json(Value),
    Form { fields: serde_json::Map<String, Value>, files: Vec<(String, PathBuf)> },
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
        let client = http_client::client_builder().timeout(REQUEST_TIMEOUT).build()?;
        Ok(Self { client, base: format!("{}/bot{token}", root.trim_end_matches('/')) })
    }

    fn form(
        method: &str,
        fields: &serde_json::Map<String, Value>,
        files: &[(String, PathBuf)],
    ) -> Result<Form, TgError> {
        let mut form = Form::new();
        for (key, value) in fields.iter().filter(|(key, _)| !files.iter().any(|(file, _)| file == *key)) {
            form = form.text(key.clone(), value.as_str().map_or_else(|| value.to_string(), str::to_string));
        }
        for (key, path) in files {
            let bytes = std::fs::read(path)
                .map_err(|error| TgError::Decode { method: method.to_string(), reason: error.to_string() })?;
            let name = path.file_name().map_or_else(String::new, |name| name.to_string_lossy().into_owned());
            form = form.part(key.clone(), Part::bytes(bytes).file_name(name));
        }
        Ok(form)
    }
}

impl BotTransport for HttpBotTransport {
    fn send<'a>(&'a self, method: &'a str, body: &'a Body) -> BoxFuture<'a, Result<Value, TgError>> {
        Box::pin(async move {
            let no_answer = |error: reqwest::Error| TgError::NoAnswer {
                method: method.to_string(),
                reason: error.without_url().to_string(),
            };
            let request = self.client.post(format!("{}/{method}", self.base));
            let request = match body {
                Body::Json(params) => request.json(params),
                Body::Form { fields, files } => request.multipart(Self::form(method, fields, files)?),
            };
            request.send().await.map_err(no_answer)?.json().await.map_err(no_answer)
        })
    }
}

impl Telegram {
    pub fn new(transport: Arc<dyn BotTransport>) -> Self {
        Self { transport }
    }

    /// Sends a request and repeats it like grammY's auto-retry with 3 attempts and 60 seconds:
    /// after a rate limit, a Telegram server error, or no answer at all.
    async fn call(&self, method: &str, body: Body) -> Result<Value, TgError> {
        let mut retries = MAX_RETRIES;
        let mut backoff = FIRST_BACKOFF;
        loop {
            let answer = match self.transport.send(method, &body).await {
                Ok(answer) => answer,
                // Polling has its own retry loop, and a stop must not wait for this one.
                Err(error @ TgError::NoAnswer { .. }) if method != "getUpdates" => {
                    warn!("{error}; trying again in {}s", backoff.as_secs());
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                    continue;
                }
                Err(error) => return Err(error),
            };
            if answer.get("ok") == Some(&Value::Bool(true)) {
                return Ok(answer);
            }
            let refused = refusal(method, answer)?;
            let wait = match (refused.retry_after(), refused.code()) {
                (Some(wait), _) if wait <= MAX_RETRY_AFTER => wait,
                (_, Some(500..)) => backoff,
                _ => return Err(refused),
            };
            if retries == 0 {
                return Err(refused);
            }
            retries -= 1;
            backoff = if refused.retry_after().is_some() { FIRST_BACKOFF } else { (backoff * 2).min(MAX_BACKOFF) };
            tokio::time::sleep(wait).await;
        }
    }

    /// Calls a method with raw JSON, for answers that must not fail as a whole.
    pub async fn call_raw(&self, method: &str, params: Value) -> Result<Value, TgError> {
        let mut answer = self.call(method, Body::Json(guard_payload(params))).await?;
        Ok(answer.get_mut("result").map(Value::take).unwrap_or_default())
    }
}

fn refusal(method: &str, answer: Value) -> Result<TgError, TgError> {
    let error: ErrorResponse = serde_json::from_value(answer)
        .map_err(|error| TgError::Decode { method: method.to_string(), reason: error.to_string() })?;
    let parameters = error.parameters;
    Ok(TgError::Refused {
        method: method.to_string(),
        code: error.error_code,
        description: error.description,
        retry_after: parameters.and_then(|parameters| parameters.retry_after).map(u64::from),
        migrate_to_chat_id: parameters.and_then(|parameters| parameters.migrate_to_chat_id),
    })
}

#[async_trait::async_trait]
impl AsyncTelegramApi for Telegram {
    type Error = TgError;

    async fn request<Params, Output>(&self, method: &str, params: Option<Params>) -> Result<Output, TgError>
    where
        Params: Serialize + std::fmt::Debug + Send,
        Output: DeserializeOwned,
    {
        let decode = |error: serde_json::Error| TgError::Decode { method: method.into(), reason: error.to_string() };
        let params = params.map(serde_json::to_value).transpose().map_err(decode)?;
        let body = Body::Json(guard_payload(params.unwrap_or_else(|| Value::Object(Default::default()))));
        serde_json::from_value(self.call(method, body).await?).map_err(decode)
    }

    async fn request_with_form_data<Params, Output>(
        &self,
        method: &str,
        params: Params,
        files: Vec<(&str, PathBuf)>,
    ) -> Result<Output, TgError>
    where
        Params: Serialize + std::fmt::Debug + Send,
        Output: DeserializeOwned,
    {
        let decode = |error: serde_json::Error| TgError::Decode { method: method.into(), reason: error.to_string() };
        let fields = match guard_payload(serde_json::to_value(params).map_err(decode)?) {
            Value::Object(fields) => fields,
            _ => Default::default(),
        };
        let files = files.into_iter().map(|(name, path)| (name.to_string(), path)).collect();
        serde_json::from_value(self.call(method, Body::Form { fields, files }).await?).map_err(decode)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::FakeTelegram;
    use serde_json::json;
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
        fake.answer("sendMessage", Ok(limited(7)));
        let start = Instant::now();
        tg.send(5, "hi").await.unwrap();
        assert_eq!(start.elapsed().as_secs(), 7);
        assert_eq!(fake.calls("sendMessage"), vec![json!({ "chat_id": 5, "text": "hi" }); 2]);
    }

    #[tokio::test(start_paused = true)]
    async fn gives_up_after_three_retries_or_a_long_wait() {
        let (tg, fake) = telegram();
        (0..4).for_each(|_| fake.answer("sendMessage", Ok(limited(1))));
        assert_eq!(tg.send(5, "hi").await.unwrap_err().code(), Some(429));
        assert_eq!(fake.calls("sendMessage").len(), 4);
        fake.answer("sendMessage", Ok(limited(61)));
        let error = tg.send(5, "hi").await.unwrap_err();
        assert_eq!(error.retry_after(), Some(Duration::from_secs(61)));
        assert_eq!(fake.calls("sendMessage").len(), 5);
    }

    #[tokio::test(start_paused = true)]
    async fn backs_off_after_server_errors_and_lost_answers() {
        let (tg, fake) = telegram();
        fake.refuse("sendMessage", 502, "Bad Gateway");
        fake.answer("sendMessage", Err(lost()));
        fake.answer("sendMessage", Err(lost()));
        let start = Instant::now();
        tg.send(5, "hi").await.unwrap();
        assert_eq!(start.elapsed().as_secs(), 3 + 6 + 12);
    }

    #[tokio::test]
    async fn refusals_keep_what_telegram_said() {
        let (tg, fake) = telegram();
        fake.refuse("sendMessage", 400, "Bad Request: MESSAGE is too long");
        let error = tg.send(5, "hi").await.unwrap_err();
        assert!(error.mentions(&["other", "message is too long"]));
        assert!(!error.mentions(&["blocked"]));
        assert_eq!(error.to_string(), "Telegram refused sendMessage: Bad Request: MESSAGE is too long (400)");
        assert_eq!((lost().code(), lost().description(), lost().retry_after()), (None, "", None));
    }

    #[tokio::test]
    async fn a_missing_reply_target_does_not_stop_a_message() {
        let (tg, fake) = telegram();
        fake.refuse("sendMessage", 400, "Bad Request: message to be replied not found");
        tg.send(5, super::super::Outgoing::text("hi").reply_to(3)).await.unwrap();
        let calls = fake.calls("sendMessage");
        assert_eq!(calls[0]["reply_parameters"], json!({ "message_id": 3 }));
        assert_eq!(calls[1], json!({ "chat_id": 5, "text": "hi" }));
    }
}
