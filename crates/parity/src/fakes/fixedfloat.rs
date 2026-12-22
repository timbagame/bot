//! FixedFloat: Lightning deposits that arrive as SOL.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use timba_protocol::plans::transfer_sol_instruction;
use timba_protocol::Address;

use super::{solana, Reply};
use crate::cast::{address_of, made_up_key};
use crate::scenario::units;
use crate::sync::lock;
use crate::world::World;

/// Made up. The fake refuses any other key, and a body that the secret did not sign.
pub const KEY: &str = "parity-made-up-fixedfloat-key";
pub const SECRET: &str = "parity-made-up-fixedfloat-secret";
const HASH_BLOCK: usize = 64;
const NONCE_SIZE: usize = 12;
const TAG_SIZE: usize = 16;
const SATS_PER_BTC: f64 = 1e8;
const BTC_USD: f64 = 100_000.0;
const MIN_BTC: &str = "0.00005000";
const MAX_BTC: &str = "0.10000000";

#[derive(Debug, Clone)]
struct Order {
    id: String,
    status: String,
    amount: String,
    receives: String,
    destination: String,
    expires: u64,
    paid: Option<String>,
}

#[derive(Default)]
pub struct FixedFloat {
    orders: Vec<Order>,
}

/// HMAC-SHA256 as hex. The secret must not be longer than one block, 64 bytes.
pub fn hmac_sha256(secret: &str, body: &[u8]) -> String {
    let mut block = secret.as_bytes().to_vec();
    block.resize(HASH_BLOCK, 0);
    let padded = |pad: u8| block.iter().map(|byte| byte ^ pad).collect::<Vec<u8>>();
    let inner = Sha256::new().chain_update(padded(0x36)).chain_update(body).finalize();
    hex::encode(Sha256::new().chain_update(padded(0x5c)).chain_update(inner).finalize())
}

/// Opens the order that the bot stores as `base64(nonce, tag, AES-256-GCM text)`. A bot that takes
/// over the database of another version must read this form.
pub fn open_stored_order(text: &str) -> Option<Value> {
    let bytes = STANDARD.decode(text).ok()?;
    let (nonce, rest) = bytes.split_at_checked(NONCE_SIZE)?;
    let (tag, sealed) = rest.split_at_checked(TAG_SIZE)?;
    let key = Sha256::digest(format!("timba-fixedfloat-v1:{SECRET}"));
    let cipher = Aes256Gcm::new_from_slice(&key).ok()?;
    let plain = cipher.decrypt(&Nonce::try_from(nonce).ok()?, [sealed, tag].concat().as_slice()).ok()?;
    serde_json::from_slice(&plain).ok()
}

pub fn is_authorized(key: Option<&str>, sign: &str, body: &[u8]) -> bool {
    key == Some(KEY) && sign == hmac_sha256(SECRET, body)
}

fn ok(data: Value) -> Reply {
    Reply::json(200, json!({ "code": 0, "msg": "OK", "data": data }))
}

/// SOL for this many BTC, less 1 percent, as FixedFloat writes it.
fn receives(world: &World, btc: f64) -> String {
    let sol = lock(&world.market).price(&timba_protocol::address::WRAPPED_SOL_MINT).unwrap_or(150.0);
    format!("{:.8}", btc * BTC_USD * 0.99 / sol)
}

impl Order {
    fn json(&self) -> Value {
        let paid = self.paid.as_ref().map(|_| self.receives.clone());
        // `invoiceMatchesSats` in the bot reads the amount in units of 10 sats (micro BTC / 10).
        let sats = (self.amount.parse::<f64>().unwrap_or(0.0) * SATS_PER_BTC).round() as u64;
        json!({
            "id": self.id, "type": "float", "status": self.status, "email": "",
            "time": { "reg": self.expires - 1800, "start": null, "finish": null, "update": null, "expiration": self.expires, "left": 1800 },
            "from": {
                "code": "BTCLN", "coin": "BTC", "network": "LN", "name": "Bitcoin (Lightning)", "amount": self.amount,
                "address": format!("lnbc{}n1parityinvoice{}", sats * 10, self.id.to_lowercase()),
                "tx": { "id": null, "amount": null },
            },
            "to": {
                "code": "SOL", "coin": "SOL", "network": "SOL", "name": "Solana", "amount": self.receives,
                "address": self.destination, "tx": { "id": self.paid, "amount": paid },
            },
        })
    }
}

pub fn answer(world: &World, path: &str, body: &Value) -> Option<Reply> {
    let text = |name: &str| body.get(name).and_then(Value::as_str).unwrap_or_default().to_owned();
    let amount = body.get("amount").map(|amount| amount.as_str().map_or_else(|| amount.to_string(), str::to_owned));
    let amount = amount.unwrap_or_default();
    let btc: f64 = amount.parse().unwrap_or(0.0);
    Some(match path.strip_prefix("/api/v2/")? {
        "ccies" => ok(json!([
            { "code": "BTCLN", "coin": "BTC", "network": "LN", "name": "Bitcoin (Lightning)", "recv": 1, "send": 1 },
            { "code": "SOL", "coin": "SOL", "network": "SOL", "name": "Solana", "recv": 1, "send": 1 },
        ])),
        "price" => {
            let mut errors = Vec::new();
            if btc < MIN_BTC.parse().unwrap_or(0.0) {
                errors.push("LIMIT_MIN");
            }
            if btc > MAX_BTC.parse().unwrap_or(1.0) {
                errors.push("LIMIT_MAX");
            }
            ok(json!({
                "from": {
                    "code": "BTCLN", "coin": "BTC", "network": "LN", "amount": amount, "min": MIN_BTC, "max": MAX_BTC,
                    "usd": format!("{:.2}", btc * BTC_USD),
                },
                "to": {
                    "code": "SOL", "coin": "SOL", "network": "SOL", "amount": receives(world, btc),
                    "usd": format!("{:.2}", btc * BTC_USD * 0.99),
                },
                "errors": errors,
            }))
        }
        "create" => {
            let receives = receives(world, btc);
            let mut provider = lock(&world.fixedfloat);
            let id = format!("PAR{:03}", provider.orders.len() + 1);
            let order = Order {
                id: id.clone(),
                status: "NEW".into(),
                amount,
                receives,
                destination: text("toAddress"),
                expires: world.clock.now_secs() + 1800,
                paid: None,
            };
            let mut data = order.json();
            if let Some(fields) = data.as_object_mut() {
                fields.insert("token".into(), json!(format!("made-up-order-token-{id}")));
            }
            provider.orders.push(order);
            ok(data)
        }
        "order" => match lock(&world.fixedfloat).orders.iter().find(|order| order.id == text("id")) {
            Some(order) => ok(order.json()),
            None => Reply::json(200, json!({ "code": 301, "msg": "Order not found", "data": null })),
        },
        _ => return None,
    })
}

pub fn set_status(world: &World, status: &str) -> Result<()> {
    lock(&world.fixedfloat).orders.last_mut().context("no Lightning order yet")?.status = status.into();
    Ok(())
}

/// Sends the SOL of the newest order to its destination.
pub fn pay(world: &World) -> Result<()> {
    let order = lock(&world.fixedfloat).orders.last().context("no Lightning order yet")?.clone();
    let payer = made_up_key("exchange treasury");
    let transfer =
        transfer_sol_instruction(&address_of(&payer), &Address::parse(&order.destination)?, units(&order.receives, 9)?);
    let signature = solana::outside(world, &payer, &[], &[transfer], "fixedfloat")?;
    if let Some(order) = lock(&world.fixedfloat).orders.last_mut() {
        order.paid = Some(signature);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_right_signature_passes() {
        // printf '{"id":"PAR001"}' | openssl dgst -sha256 -hmac parity-made-up-fixedfloat-secret
        let sign = "cf39a6d03e5cdef063a12e05ce1e28fc2a1aab49426241866e76472007303d0b";
        assert!(is_authorized(Some(KEY), sign, br#"{"id":"PAR001"}"#));
        assert!(!is_authorized(Some(KEY), sign, br#"{"id":"PAR002"}"#));
        assert!(!is_authorized(None, sign, br#"{"id":"PAR001"}"#));
    }
}
