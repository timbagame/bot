//! The servers that the bot talks to. Every host of the bot ends here.

pub mod evm;
pub mod exchange;
pub mod fixedfloat;
pub mod form;
pub mod html;
pub mod market;
pub mod oracle;
pub mod solana;
pub mod telegram;

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use axum::body::{to_bytes, Body, Bytes};
use hyper::service::service_fn;
use hyper::{header, Request, Response};
use hyper_util::rt::TokioIo;
use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

use crate::faults::{Effect, Lost, Refusal};
use crate::record::{Event, OpenRequest};
use crate::sync::lock;
use crate::world::World;

const MAX_BODY: usize = 60 * 1024 * 1024;
/// Hosts that the bot reaches over plain HTTP, set in its environment.
pub const TELEGRAM_HOST: &str = "telegram.parity.test";
pub const ORACLE_HOST: &str = "oracle.parity.test";
pub const ALPHA_HOST: &str = "rpc.alpha-node.test";
pub const BETA_HOST: &str = "rpc.beta-node.test";
/// Only for scenarios with an EVM chain.
pub const EVM_ALPHA_HOST: &str = "rpc.evm-alpha.test";
pub const EVM_BETA_HOST: &str = "rpc.evm-beta.test";
/// Hosts that are fixed in the code of the bot. They need TLS.
pub const TLS_HOSTS: &[(&str, &str)] = &[
    ("api.jup.ag", "jupiter"),
    ("api.geckoterminal.com", "geckoterminal"),
    ("api.dexscreener.com", "dexscreener"),
    ("ff.io", "fixedfloat"),
    ("api.mainnet-beta.solana.com", "mainnet"),
];
pub const PLAIN_HOSTS: &[(&str, &str)] = &[
    (TELEGRAM_HOST, "telegram"),
    (ORACLE_HOST, "oracle"),
    (ALPHA_HOST, "alpha"),
    (BETA_HOST, "beta"),
    (EVM_ALPHA_HOST, "evm-alpha"),
    (EVM_BETA_HOST, "evm-beta"),
];

pub struct Reply {
    status: u16,
    body: Value,
    retry_after: Option<u64>,
}

impl Reply {
    pub fn json(status: u16, body: Value) -> Self {
        Self { status, body, retry_after: None }
    }
}

struct Incoming {
    service: &'static str,
    method: String,
    path: String,
    query_text: String,
    query: IndexMap<String, String>,
    content_type: String,
    authorization: String,
    api_key: Option<String>,
    api_sign: String,
    body: Bytes,
}

impl Incoming {
    async fn read(request: Request<hyper::body::Incoming>) -> Result<Self> {
        let (parts, body) = request.into_parts();
        let text =
            |name: &str| parts.headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
        let host = text(header::HOST.as_str());
        let host = host.split(':').next().unwrap_or_default();
        let known = PLAIN_HOSTS.iter().chain(TLS_HOSTS).find(|(name, _)| *name == host);
        let (_, service) = known.with_context(|| format!("request for unknown host {host:?}"))?;
        let query_text = parts.uri.query().unwrap_or_default().to_owned();
        Ok(Self {
            service,
            method: parts.method.to_string(),
            path: parts.uri.path().to_owned(),
            query: url::form_urlencoded::parse(query_text.as_bytes()).into_owned().collect(),
            query_text,
            content_type: text("content-type"),
            authorization: text("authorization"),
            api_key: parts.headers.get("x-api-key").map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned()),
            api_sign: text("x-api-sign"),
            body: to_bytes(Body::new(body), MAX_BODY).await.context("read request body")?,
        })
    }

    fn json_body(&self) -> Result<Value> {
        if self.body.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&self.body)
            .with_context(|| format!("{} {} sent a body that is not JSON", self.service, self.path))
    }
}

/// Serves plain connections, or TLS when an acceptor is given.
pub async fn serve_http(world: Arc<World>, listener: TcpListener, tls: Option<TlsAcceptor>) -> Result<Infallible> {
    loop {
        let (stream, _) = listener.accept().await.context("accept a connection")?;
        // Without this, the kernel can hold back the end of an answer for 40 ms, and the bot looks idle.
        stream.set_nodelay(true)?;
        world.recorder.touch();
        let (world, tls) = (world.clone(), tls.clone());
        tokio::spawn(async move {
            match tls {
                None => serve_connection(world, stream).await,
                Some(acceptor) => match acceptor.accept(stream).await {
                    Ok(stream) => serve_connection(world, stream).await,
                    Err(error) => world.recorder.problem(format!("TLS handshake failed: {error}")),
                },
            }
        });
    }
}

pub async fn serve_sockets(world: Arc<World>, listener: TcpListener) -> Result<Infallible> {
    loop {
        let (stream, _) = listener.accept().await.context("accept a WebSocket connection")?;
        stream.set_nodelay(true)?;
        let world = world.clone();
        tokio::spawn(async move {
            if let Err(error) = solana::serve_socket(&world, stream).await {
                // A bot that stops closes its sockets without a goodbye.
                world.recorder.debug(world.clock.now_ms(), "ws closed", &json!(format!("{error:#}")));
            }
        });
    }
}

async fn serve_connection(world: Arc<World>, stream: impl AsyncRead + AsyncWrite + Unpin) {
    let service = service_fn(|request| {
        let world = world.clone();
        async move { handle(&world, request).await }
    });
    // An error here is a connection that a fault or the bot closed. The recorder has the request.
    let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
}

/// An error closes the connection without an answer.
async fn handle(world: &World, request: Request<hyper::body::Incoming>) -> Result<Response<Body>> {
    let incoming = match Incoming::read(request).await {
        Ok(incoming) => incoming,
        Err(error) => {
            world.recorder.problem(format!("{error:#}"));
            return Err(error);
        }
    };
    let polling = incoming.service == "telegram" && incoming.path.ends_with("/getUpdates");
    if polling {
        return respond(get_updates(world, &incoming).await?);
    }
    let open = world.recorder.begin(!is_background(&incoming));
    let result = with_faults(world, &incoming, open).await;
    match result {
        Ok(reply) => respond(reply),
        Err(error) => {
            world.recorder.debug(world.clock.now_ms(), "closed", &json!(format!("{error:#}")));
            Err(error)
        }
    }
}

/// Requests of timers that run all the time. They do not show that the bot is busy.
fn is_background(incoming: &Incoming) -> bool {
    match incoming.service {
        "geckoterminal" | "dexscreener" | "evm-alpha" | "evm-beta" => true,
        "oracle" => incoming.method == "GET" && incoming.path.starts_with(evm::ORACLE_PATH),
        _ => false,
    }
}

/// The services that speak JSON-RPC.
fn is_node(service: &str) -> bool {
    matches!(service, "alpha" | "beta" | "mainnet" | "evm-alpha" | "evm-beta")
}

fn respond(reply: Reply) -> Result<Response<Body>> {
    let mut response = Response::builder().status(reply.status).header(header::CONTENT_TYPE, "application/json");
    if let Some(seconds) = reply.retry_after {
        response = response.header(header::RETRY_AFTER, seconds);
    }
    Ok(response.body(Body::from(reply.body.to_string()))?)
}

fn refusal(service: &str, refusal: &Refusal, id: Value) -> Reply {
    let status = refusal.status.unwrap_or(500);
    let text = refusal.text.clone().unwrap_or_else(|| match status {
        429 => "Too Many Requests".into(),
        403 => "Forbidden".into(),
        _ => "Internal Server Error".into(),
    });
    let is_node = is_node(service);
    let body = if let Some(body) = &refusal.body {
        body.clone()
    } else if service == "telegram" {
        let text = refusal.retry_after.map_or(text.clone(), |seconds| format!("{text}: retry after {seconds}"));
        let mut body = json!({ "ok": false, "error_code": status, "description": text });
        if let (Some(seconds), Some(fields)) = (refusal.retry_after, body.as_object_mut()) {
            fields.insert("parameters".into(), json!({ "retry_after": seconds }));
        }
        body
    } else if is_node {
        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": refusal.code.unwrap_or(-32000), "message": text } })
    } else {
        json!({ "success": false, "error": text })
    };
    // An error code inside JSON-RPC comes with HTTP status 200.
    let status = if is_node && refusal.code.is_some() { 200 } else { status };
    Reply { status, body, retry_after: refusal.retry_after }
}

/// Closes the request in the recorder at the end, or earlier when it never gets an answer.
async fn with_faults(world: &World, incoming: &Incoming, open: OpenRequest<'_>) -> Result<Reply> {
    let node = is_node(incoming.service);
    let body = String::from_utf8_lossy(&incoming.body);
    let request = if node { incoming.json_body()? } else { Value::Null };
    let call = if node {
        // A batch counts as its first method: the bot sends no mixed batches.
        let first = request.get(0).unwrap_or(&request);
        first.get("method").and_then(Value::as_str).unwrap_or_default().to_owned()
    } else if incoming.service == "telegram" {
        incoming.path.rsplit('/').next().unwrap_or_default().to_owned()
    } else {
        incoming.path.clone()
    };
    let searchable = format!("{}?{}\n{body}", incoming.path, incoming.query_text);
    let effect = world.faults.take(incoming.service, &call, &searchable);
    let now = world.clock.now_ms();
    world.recorder.debug(
        now,
        "request",
        &json!({ "service": incoming.service, "call": call, "query": incoming.query_text,
                 "body": body.get(..4000).unwrap_or(&body), "fault": effect.as_ref().map(|effect| format!("{effect:?}")) }),
    );
    let id = request.get("id").cloned().unwrap_or_default();
    match &effect {
        Some(Effect::Refuse(refused)) => {
            record_refused(world, incoming, &call, refused)?;
            return Ok(refusal(incoming.service, refused, id));
        }
        Some(Effect::Lose(Lost::Request)) => bail!("the scenario lost this request"),
        Some(Effect::Hang) => {
            drop(open);
            return std::future::pending().await;
        }
        Some(Effect::Kill(Lost::Request)) => {
            world.kill_bot().await?;
            bail!("the scenario killed the bot");
        }
        _ => {}
    }
    let reply = answer(world, incoming, &call, &request)?;
    world.recorder.debug(world.clock.now_ms(), "answer", &json!({ "call": call, "body": reply.body }));
    match effect {
        Some(Effect::Lose(Lost::Answer)) => bail!("the scenario lost this answer"),
        Some(Effect::Kill(Lost::Answer)) => {
            world.kill_bot().await?;
            bail!("the scenario killed the bot");
        }
        _ => {}
    }
    Ok(reply)
}

/// A refused Telegram call is part of the transcript, like one that worked.
fn record_refused(world: &World, incoming: &Incoming, call: &str, refused: &Refusal) -> Result<()> {
    if incoming.service == "telegram" {
        let params = form::parse(&incoming.content_type, &incoming.query_text, &incoming.body)?;
        let text =
            format!("{} {}", refused.status.unwrap_or(500), refused.text.as_deref().unwrap_or("by the scenario"));
        world.recorder.add(Event::Telegram { method: call.into(), params: Value::Object(params), refused: Some(text) });
    }
    Ok(())
}

fn answer(world: &World, incoming: &Incoming, call: &str, request: &Value) -> Result<Reply> {
    let service = incoming.service;
    let method = incoming.method.as_str();
    let path = incoming.path.as_str();
    let reply = match service {
        "telegram" => return telegram_call(world, incoming, call),
        "alpha" | "beta" | "mainnet" => {
            let body = match request.as_array() {
                Some(batch) => batch.iter().map(|request| solana::answer(world, service, request)).collect(),
                None => solana::answer(world, service, request),
            };
            return Ok(Reply::json(200, body));
        }
        "evm-alpha" | "evm-beta" => return Ok(Reply::json(200, evm::answer(world, request)?)),
        "oracle" => {
            let authorized = incoming.authorization == format!("Bearer {}", oracle::TOKEN);
            if path.starts_with(evm::ORACLE_PATH) {
                evm::oracle(world, method, path, authorized, &incoming.json_body()?)
            } else {
                oracle::answer(world, method, path, authorized, &incoming.json_body()?)
            }
        }
        "jupiter" if incoming.api_key.as_deref() != Some(crate::bot::JUPITER_KEY) => {
            Some(Reply::json(401, json!({ "error": "Unauthorized" })))
        }
        "jupiter" => {
            let market = lock(&world.market).jupiter(path, &incoming.query);
            match market {
                Some(reply) => Some(reply),
                None => exchange::answer(world, method, path, &incoming.query, &incoming.json_body()?),
            }
        }
        "geckoterminal" => lock(&world.market).geckoterminal(path),
        "dexscreener" => lock(&world.market).dexscreener(path),
        "fixedfloat" if !fixedfloat::is_authorized(incoming.api_key.as_deref(), &incoming.api_sign, &incoming.body) => {
            Some(Reply::json(200, json!({ "code": 401, "msg": "Unauthorized", "data": null })))
        }
        "fixedfloat" => fixedfloat::answer(world, path, &incoming.json_body()?),
        _ => None,
    };
    if path != evm::METADATA_PATH {
        record_service(world, incoming)?;
    }
    Ok(reply.unwrap_or_else(|| {
        world.recorder.problem(format!("{service} does not know {method} {path}"));
        Reply::json(404, json!({ "error": "Not found" }))
    }))
}

fn record_service(world: &World, incoming: &Incoming) -> Result<()> {
    let mut request = Map::new();
    if !incoming.query.is_empty() {
        request.insert("query".into(), json!(incoming.query));
    }
    let body = incoming.json_body()?;
    if !body.is_null() {
        request.insert("body".into(), body);
    }
    // FixedFloat uses POST for everything. Only `create` changes something there.
    let writes = match incoming.service {
        "fixedfloat" => incoming.path.ends_with("/create"),
        _ => incoming.method == "POST",
    };
    world.recorder.add(Event::Service {
        service: incoming.service.into(),
        call: format!("{} {}", incoming.method, incoming.path),
        request: Value::Object(request),
        writes,
    });
    Ok(())
}

fn telegram_reply(result: std::result::Result<Value, telegram::Refused>) -> Reply {
    match result {
        Ok(result) => Reply::json(200, json!({ "ok": true, "result": result })),
        Err(refused) => {
            Reply::json(refused.code, json!({ "ok": false, "error_code": refused.code, "description": refused.text }))
        }
    }
}

fn telegram_params(incoming: &Incoming) -> Result<Map<String, Value>> {
    if !incoming.path.starts_with(&format!("/bot{}/", telegram::TOKEN)) {
        bail!("wrong bot token in {}", incoming.path);
    }
    form::parse(&incoming.content_type, &incoming.query_text, &incoming.body)
}

fn telegram_call(world: &World, incoming: &Incoming, method: &str) -> Result<Reply> {
    let params = telegram_params(incoming)?;
    let result = lock(&world.telegram).call(method, &params, world.clock.now_secs());
    let Some(result) = result else {
        world.recorder.problem(format!("Telegram method {method} is unknown"));
        return Ok(telegram_reply(Err(telegram::Refused { code: 404, text: "Not Found".into() })));
    };
    let refused = result.as_ref().err().map(|refused| format!("{} {}", refused.code, refused.text));
    world.recorder.add(Event::Telegram { method: method.into(), params: Value::Object(params), refused });
    Ok(telegram_reply(result))
}

async fn get_updates(world: &World, incoming: &Incoming) -> Result<Reply> {
    let params = telegram_params(incoming)?;
    let effect = world.faults.take("telegram", "getUpdates", "");
    if let Some(Effect::Refuse(refused)) = &effect {
        world.recorder.debug(world.clock.now_ms(), "updates refused", &json!(refused.status));
        return Ok(refusal("telegram", refused, Value::Null));
    }
    if world.first_poll() {
        let mut shown = params.clone();
        shown.remove("offset");
        let event = Event::Telegram { method: "getUpdates".into(), params: Value::Object(shown), refused: None };
        world.recorder.add(event);
    }
    let number = |name: &str| params.get(name).and_then(Value::as_i64);
    let (offset, limit) = (number("offset").unwrap_or(0), number("limit").unwrap_or(100));
    let limit = usize::try_from(limit).unwrap_or(100);
    let until = world.clock.passed() + Duration::from_secs(params.get("timeout").and_then(Value::as_u64).unwrap_or(0));
    let mut wake = world.subscribe();
    let updates = loop {
        let seen = *wake.borrow_and_update();
        let updates = lock(&world.telegram).updates(offset, limit);
        if !updates.is_empty() || world.clock.passed() >= until {
            break updates;
        }
        world.poll_waits(seen);
        // The harness wakes this when it moved the clock or somebody wrote.
        wake.changed().await?;
    };
    if let Some(Effect::Lose(_)) = effect {
        bail!("the scenario lost this answer");
    }
    if !updates.is_empty() {
        world.recorder.debug(world.clock.now_ms(), "updates", &json!(updates));
    }
    Ok(Reply::json(200, json!({ "ok": true, "result": updates })))
}
