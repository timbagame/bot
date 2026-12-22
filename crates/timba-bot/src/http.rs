//! HTTP to other services (Jupiter, prices, the oracle, FixedFloat). Services take an
//! [`Http`], so tests answer from memory and can pause the clock.

use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use reqwest::redirect::Policy;
use reqwest::Method;
use serde::de::DeserializeOwned;
use timba_runtime::http_client;

#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    pub method: Method,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub timeout: Duration,
}

impl Request {
    pub fn get(url: impl Into<String>, timeout: Duration) -> Self {
        Self { method: Method::GET, url: url.into(), headers: Vec::new(), body: None, timeout }
    }

    pub fn post_json(url: impl Into<String>, body: &serde_json::Value, timeout: Duration) -> Self {
        let request =
            Self { method: Method::POST, body: Some(body.to_string().into_bytes()), ..Self::get(url, timeout) };
        request.header("content-type", "application/json")
    }

    pub fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_lowercase(), value.into()));
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }

    pub fn json<T: DeserializeOwned>(&self) -> Result<T, HttpError> {
        serde_json::from_slice(&self.body).map_err(|error| HttpError::Decode(error.to_string()))
    }
}

/// The text names the host at most, because URLs and headers can hold API keys.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum HttpError {
    #[error("{host} did not answer in time")]
    Timeout { host: String },
    #[error("{host} could not be reached: {reason}")]
    Unreachable { host: String, reason: String },
    #[error("unexpected response body: {0}")]
    Decode(String),
}

pub trait HttpTransport: Send + Sync {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, HttpError>>;
}

pub type Http = Arc<dyn HttpTransport>;

/// The real network.
pub struct Network(reqwest::Client);

impl Network {
    pub fn new() -> anyhow::Result<Self> {
        // The headers can hold an API key, so no other server gets the request.
        let same_server = Policy::custom(|attempt| {
            let from = attempt.previous().last().map(|url| url.origin());
            if from == Some(attempt.url().origin()) {
                Policy::default().redirect(attempt)
            } else {
                attempt.stop()
            }
        });
        Ok(Self(http_client::client_builder().redirect(same_server).build()?))
    }
}

impl HttpTransport for Network {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, HttpError>> {
        Box::pin(async move {
            let host = reqwest::Url::parse(&request.url)
                .ok()
                .and_then(|url| url.host_str().map(str::to_string))
                .unwrap_or_default();
            let failed = |error: reqwest::Error| {
                if error.is_timeout() {
                    HttpError::Timeout { host: host.clone() }
                } else {
                    HttpError::Unreachable { host: host.clone(), reason: error.without_url().to_string() }
                }
            };
            let mut builder = self.0.request(request.method, &request.url).timeout(request.timeout);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            if let Some(body) = request.body {
                builder = builder.body(body);
            }
            let response = builder.send().await.map_err(failed)?;
            let status = response.status().as_u16();
            let headers = response
                .headers()
                .iter()
                .map(|(name, value)| (name.to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned()))
                .collect();
            let body = response.bytes().await.map_err(failed)?.to_vec();
            Ok(Response { status, headers, body })
        })
    }
}
