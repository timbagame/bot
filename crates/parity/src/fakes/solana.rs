//! The Solana nodes: JSON-RPC, log subscriptions, and what happens to a transaction after sending.

use std::collections::{BTreeSet, HashSet, VecDeque};

use anyhow::{Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signer, SigningKey};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use timba_protocol::transaction::{LegacyMessage, Transaction};
use timba_protocol::{Address, Instruction};
use tokio::net::TcpStream;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio_tungstenite::tungstenite::Message;

use crate::cast::address_of;
use crate::chain::describe;
use crate::chain::ledger::{Execution, Ledger, TransactionError};
use crate::chain::message::ParsedTransaction;
use crate::chain::programs::ProgramError;
use crate::chain::rpc::{self, preflight_error, RpcError};
use crate::record::Event;
use crate::scenario::Fate;
use crate::sync::lock;
use crate::world::World;

struct Subscription {
    id: u64,
    kind: Kind,
    /// Address that a transaction has to mention, or the signature to wait for.
    wanted: String,
    out: UnboundedSender<Message>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Logs,
    Signature,
}

pub struct Chain {
    pub ledger: Ledger,
    subscriptions: Vec<Subscription>,
    sockets: Vec<UnboundedSender<Message>>,
    /// Notifications that a node sends a moment after the block, never before the answer to the
    /// request that sent the transaction.
    notices: Vec<(UnboundedSender<Message>, Message)>,
    next_subscription: u64,
    fates: VecDeque<Fate>,
    waiting: Vec<(ParsedTransaction, String)>,
    /// Signatures that a node accepted. A resend is not a new event.
    accepted: HashSet<String>,
    /// Refused transactions that are in the transcript already.
    refused: BTreeSet<String>,
    /// Game addresses in the order of their creation.
    pub games: Vec<Address>,
}

impl Chain {
    pub fn new(ledger: Ledger) -> Self {
        Self {
            ledger,
            subscriptions: Vec::new(),
            sockets: Vec::new(),
            notices: Vec::new(),
            next_subscription: 1,
            fates: VecDeque::new(),
            waiting: Vec::new(),
            accepted: HashSet::new(),
            refused: BTreeSet::new(),
            games: Vec::new(),
        }
    }

    pub fn plan(&mut self, fate: Fate) {
        self.fates.push_back(fate);
    }

    pub fn drop_sockets(&mut self) {
        self.subscriptions.clear();
        self.notices.clear();
        for socket in self.sockets.drain(..) {
            // A socket that is closed already needs nothing more.
            let _ = socket.send(Message::Close(None));
        }
    }

    /// Sends the notices that wait. Returns false when there is none.
    ///
    /// They wait until the bot is idle. If a notice came together with the answer to the transaction,
    /// or with a call of the oracle, chance would decide which one the bot handles first.
    pub fn notify(&mut self) -> bool {
        let any = !self.notices.is_empty();
        for (out, notice) in self.notices.drain(..) {
            // The socket task ends when the bot closes the connection.
            let _ = out.send(notice);
        }
        any
    }

    fn describe(&self, transaction: &ParsedTransaction, execution: &Execution, result: String, via: &str) -> Value {
        let version = self.ledger.version;
        let instructions: Vec<Value> =
            execution.instructions.iter().map(|instruction| describe::instruction(instruction, version)).collect();
        let mut out = json!({
            "transaction": transaction.id(),
            "result": result,
            "via": via,
            "signers": transaction.signers().iter().map(Address::to_base58).collect::<Vec<_>>(),
            "instructions": instructions,
        });
        if let Some(fields) = out.as_object_mut() {
            let events = describe::events(&execution.logs);
            if !events.is_empty() && execution.error.is_none() {
                fields.insert("events".into(), json!(events));
            }
            if result.starts_with("landed") {
                fields.insert("fee".into(), json!(execution.fee));
                fields.insert("balances".into(), describe::balance_changes(execution));
            }
        }
        out
    }

    fn land(&mut self, transaction: &ParsedTransaction, now_ms: u64, via: &str, fail: bool) -> Result<Value> {
        let forced = fail.then_some(TransactionError::Instruction(0, ProgramError::Custom(1)));
        let landed = self.ledger.land(transaction, now_ms, forced)?.clone();
        let result = match &landed.execution.error {
            None => "landed".to_owned(),
            Some(error) => format!("landed with an error: {}", error.text()),
        };
        if landed.execution.error.is_none() {
            self.games.extend(landed.execution.instructions.iter().filter_map(describe::created_game));
        }
        let signature = transaction.id();
        let error = landed.execution.error.as_ref().map(TransactionError::to_json);
        for subscription in &self.subscriptions {
            let mentioned =
                landed.execution.accounts.iter().any(|meta| meta.address.to_base58() == subscription.wanted);
            let (method, value) = match subscription.kind {
                Kind::Logs if mentioned => {
                    ("logsNotification", json!({ "signature": signature, "err": error, "logs": landed.execution.logs }))
                }
                Kind::Signature if subscription.wanted == signature => {
                    ("signatureNotification", json!({ "err": error }))
                }
                _ => continue,
            };
            let notice = json!({
                "jsonrpc": "2.0", "method": method,
                "params": { "result": { "context": { "slot": landed.slot }, "value": value }, "subscription": subscription.id },
            });
            self.notices.push((subscription.out.clone(), Message::text(notice.to_string())));
        }
        Ok(self.describe(transaction, &landed.execution, result, via))
    }
}

fn send(world: &World, encoded: &str, options: &Value, via: &str) -> std::result::Result<String, RpcError> {
    let invalid = |error: anyhow::Error| RpcError::new(-32602, format!("failed to deserialize transaction: {error:#}"));
    let transaction = if options.get("encoding").and_then(Value::as_str) == Some("base64") {
        ParsedTransaction::from_base64(encoded)
    } else {
        bs58::decode(encoded).into_vec().map_err(anyhow::Error::from).and_then(|bytes| ParsedTransaction::parse(&bytes))
    }
    .map_err(invalid)?;
    submit(world, &transaction, options.get("skipPreflight") == Some(&Value::Bool(true)), via)
}

/// Takes a signed transaction like a node does and decides what happens to it.
pub fn submit(
    world: &World,
    transaction: &ParsedTransaction,
    skip_preflight: bool,
    via: &str,
) -> std::result::Result<String, RpcError> {
    let now_ms = world.clock.now_ms();
    let signature = transaction.id();
    let mut chain = lock(&world.chain);
    let internal = |error: anyhow::Error| RpcError::new(-32603, format!("{error:#}"));
    let (execution, _) = chain.ledger.execute(transaction, now_ms).map_err(internal)?;
    let problem = if !transaction.signatures_are_valid() {
        world.recorder.problem(format!("transaction {signature} has a bad signature"));
        return Err(RpcError::new(-32003, "Transaction signature verification failure"));
    } else if chain.ledger.transactions.contains_key(&signature) {
        Some(TransactionError::AlreadyProcessed)
    } else if !chain.ledger.blockhash_is_valid(&transaction.blockhash, now_ms) {
        Some(TransactionError::BlockhashNotFound)
    } else {
        execution.error.clone()
    };
    if let Some(error) = problem {
        let known = chain.accepted.contains(&signature);
        if !known && chain.refused.insert(signature.clone()) {
            let entry = chain.describe(transaction, &execution, format!("refused: {}", error.text()), via);
            world.recorder.add(Event::Transaction(entry));
        }
        if !skip_preflight {
            return Err(preflight_error(&execution, &error));
        }
        if known || error == TransactionError::BlockhashNotFound {
            return Ok(signature);
        }
    }
    if !chain.accepted.insert(signature.clone()) {
        return Ok(signature);
    }
    let entry = match chain.fates.pop_front() {
        Some(Fate::Drop) => chain.describe(transaction, &execution, "accepted, but never lands".into(), via),
        Some(Fate::Wait) => {
            chain.waiting.push((transaction.clone(), via.to_owned()));
            chain.describe(transaction, &execution, "accepted, waits".into(), via)
        }
        fate => chain.land(transaction, now_ms, via, fate == Some(Fate::Fail)).map_err(internal)?,
    };
    drop(chain);
    world.recorder.add(Event::Transaction(entry));
    Ok(signature)
}

/// Lands the transactions that a scenario held back.
pub fn land_waiting(world: &World) -> Result<()> {
    let mut chain = lock(&world.chain);
    for (transaction, via) in std::mem::take(&mut chain.waiting) {
        let entry = chain.land(&transaction, world.clock.now_ms(), &via, false)?;
        world.recorder.add(Event::Transaction(entry));
    }
    Ok(())
}

/// Builds, signs and lands a transaction that does not come from the bot.
pub fn outside(
    world: &World,
    payer: &SigningKey,
    others: &[&SigningKey],
    instructions: &[Instruction],
    via: &str,
) -> Result<String> {
    let (blockhash, _) = lock(&world.chain).ledger.latest_blockhash(world.clock.now_ms());
    let message = LegacyMessage::compile(&address_of(payer), &Address(blockhash), instructions)?;
    let mut transaction = Transaction::from_message(&message);
    for key in std::iter::once(payer).chain(others.iter().copied()) {
        let signature = key.sign(&transaction.message_bytes).to_bytes();
        transaction.set_signature(&address_of(key), signature)?;
    }
    let parsed = ParsedTransaction::parse(&transaction.encode())?;
    let mut chain = lock(&world.chain);
    let entry = chain.land(&parsed, world.clock.now_ms(), via, false)?;
    let failed = entry.get("result").and_then(Value::as_str).is_some_and(|result| result != "landed");
    drop(chain);
    anyhow::ensure!(!failed, "the transaction of the scenario failed: {entry}");
    world.recorder.add(Event::Transaction(entry));
    Ok(parsed.id())
}

/// Answers one JSON-RPC request object.
pub fn answer(world: &World, node: &str, request: &Value) -> Value {
    let id = request.get("id").cloned().unwrap_or_default();
    let method = request.get("method").and_then(Value::as_str).unwrap_or_default();
    // Helius takes an object for its own methods.
    let empty = json!([]);
    let params = request.get("params").unwrap_or(&empty);
    let result = if method == "sendTransaction" {
        let text = params.get(0).and_then(Value::as_str).unwrap_or_default();
        send(world, text, params.get(1).unwrap_or(&Value::Null), "rpc").map(Value::String)
    } else {
        let answer = rpc::read(&mut lock(&world.chain).ledger, method, params, world.clock.now_ms());
        answer.unwrap_or_else(|| {
            world.recorder.problem(format!("RPC method {method} is unknown to the {node} node"));
            Err(RpcError::new(-32601, "Method not found"))
        })
    };
    match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": error.to_json() }),
    }
}

/// Serves one WebSocket connection until either side closes it.
pub async fn serve_socket(world: &World, stream: TcpStream) -> Result<()> {
    let socket = tokio_tungstenite::accept_async(stream).await.context("WebSocket handshake")?;
    let (mut sink, mut source) = socket.split();
    let (out, mut queue) = unbounded_channel::<Message>();
    lock(&world.chain).sockets.push(out.clone());
    loop {
        tokio::select! {
            message = queue.recv() => {
                let Some(message) = message else { return Ok(()) };
                let closes = matches!(message, Message::Close(_));
                sink.send(message).await?;
                if closes {
                    return Ok(());
                }
            }
            message = source.next() => {
                let Some(message) = message else { return Ok(()) };
                let Message::Text(text) = message? else { continue };
                let request: Value = serde_json::from_str(&text).context("subscription request is not JSON")?;
                world.recorder.debug(world.clock.now_ms(), "ws", &request);
                let requests = request.as_array().cloned().unwrap_or_else(|| vec![request]);
                for request in requests {
                    let reply = subscribe(world, &request, &out);
                    sink.send(Message::text(reply.to_string())).await?;
                }
            }
        }
    }
}

fn subscribe(world: &World, request: &Value, out: &UnboundedSender<Message>) -> Value {
    let id = request.get("id").cloned().unwrap_or_default();
    let method = request.get("method").and_then(Value::as_str).unwrap_or_default();
    let mut chain = lock(&world.chain);
    let (kind, wanted) = match method {
        "logsSubscribe" => (Kind::Logs, request.pointer("/params/0/mentions/0")),
        "signatureSubscribe" => (Kind::Signature, request.pointer("/params/0")),
        _ if method.ends_with("Unsubscribe") => {
            let gone = request.pointer("/params/0").and_then(Value::as_u64);
            chain.subscriptions.retain(|subscription| Some(subscription.id) != gone);
            return json!({ "jsonrpc": "2.0", "id": id, "result": true });
        }
        "ping" => return json!({ "jsonrpc": "2.0", "id": id, "result": "pong" }),
        _ => {
            world.recorder.problem(format!("WebSocket method {method} is unknown"));
            return json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Method not found" } });
        }
    };
    let subscription = chain.next_subscription;
    chain.next_subscription += 1;
    let wanted = wanted.and_then(Value::as_str).unwrap_or_default().to_owned();
    chain.subscriptions.push(Subscription { id: subscription, kind, wanted, out: out.clone() });
    json!({ "jsonrpc": "2.0", "id": id, "result": subscription })
}

pub fn encode(transaction: &Transaction) -> String {
    STANDARD.encode(transaction.encode())
}
