//! The oracle: random hashes, token policies, co-signatures and settled games.

use std::collections::HashMap;

use anyhow::{Context, Result};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use timba_protocol::contracts::{
    complete_game_instruction, find_game_pda, operator_close_game_instruction, CompleteGameInput, CreateGameArgs,
    GameAccount, OracleAccount, PROGRAM_ID,
};
use timba_protocol::plans::create_associated_token_account_idempotent_instruction;
use timba_protocol::randomness::calculate_winner;
use timba_protocol::transaction::Transaction;
use timba_protocol::{contracts::ata, Address, ContractVersion};

use super::{solana, Reply};
use crate::cast::address_of;
use crate::chain::describe::created_game;
use crate::chain::message::ParsedTransaction;
use crate::chain::timba::waiting_for_oracle;
use crate::sync::lock;
use crate::world::World;

pub const TOKEN: &str = "parity-made-up-oracle-token";
const START_TIME: &str = "2027-01-15T12:00:00.000Z";

pub struct Oracle {
    pub operator: SigningKey,
    pub settings: OracleAccount,
    /// Secret by game address.
    secrets: HashMap<Address, [u8; 32]>,
    policies: Vec<TokenPolicy>,
}

#[derive(Debug, Clone)]
pub struct TokenPolicy {
    pub mint: Address,
    pub enabled: bool,
    pub minimum: u64,
}

/// A game that the oracle settled.
pub struct Settled {
    pub game: Address,
    pub winner: Address,
    pub signature: String,
    pub pot: u64,
}

fn envelope(success: bool, fields: Value) -> Value {
    let mut out = Map::new();
    out.insert("success".into(), json!(success));
    out.insert("timestamp".into(), json!(START_TIME));
    out.insert(
        "service".into(),
        json!({ "name": "timba-oracle", "version": "1.0.0", "environment": "production", "uptime": 1 }),
    );
    if let Value::Object(fields) = fields {
        out.extend(fields);
    }
    Value::Object(out)
}

fn error(status: u16, text: &str) -> Reply {
    Reply::json(status, envelope(false, json!({ "error": text })))
}

impl Oracle {
    pub fn new(operator: SigningKey, version: ContractVersion) -> Self {
        let settings = OracleAccount {
            operator: address_of(&operator),
            fee_percentage: 2,
            oracle_buffer_time: if version == ContractVersion::V0_2_0 { 3_600 } else { 86_400 },
            max_tickets: 100,
            max_timeout: 86_400,
            min_timeout: 60,
        };
        Self { operator, settings, secrets: HashMap::new(), policies: Vec::new() }
    }

    pub fn set_policy(&mut self, policy: TokenPolicy) {
        self.policies.retain(|known| known.mint != policy.mint);
        self.policies.push(policy);
    }

    pub fn policy(&self, mint: &Address) -> Option<&TokenPolicy> {
        self.policies.iter().find(|policy| policy.mint == *mint)
    }

    /// The same secrets in every run, so that winners and game addresses are the same too.
    fn new_game(&mut self) -> ([u8; 32], Address) {
        let secret: [u8; 32] = Sha256::digest(format!("parity secret {}", self.secrets.len())).into();
        let hash: [u8; 32] = Sha256::digest(secret).into();
        let game = find_game_pda(&hash, &PROGRAM_ID);
        self.secrets.insert(game, secret);
        (hash, game)
    }

    fn policy_problem(&self, parsed: &ParsedTransaction) -> Option<Value> {
        let accounts = parsed.accounts(|_| None).ok()?;
        let instructions = parsed.instructions(&accounts).ok()?;
        let create = instructions.iter().find(|instruction| created_game(instruction).is_some())?;
        let mint = create.accounts.get(4)?.address;
        let amount = CreateGameArgs::decode(&create.data).ok()?.amount;
        let rejection = |code: &str, text: &str, policy: Option<&TokenPolicy>| {
            let mut out = json!({ "error": text, "code": code, "mint": mint.to_base58() });
            if let (Some(policy), Some(fields)) = (policy, out.as_object_mut()) {
                fields.insert("minimumAmountRaw".into(), json!(policy.minimum.to_string()));
                fields.insert("acceptedMinimumAmountRaw".into(), json!(policy.minimum.to_string()));
                fields.insert("revision".into(), json!(1));
            }
            Some(out)
        };
        match self.policy(&mint) {
            None => rejection("unsupported_mint", "Token is not supported", None),
            Some(policy) if !policy.enabled => rejection("token_disabled", "Token is disabled", Some(policy)),
            Some(policy) if amount < policy.minimum => {
                rejection("amount_below_minimum", "Amount is below the minimum", Some(policy))
            }
            Some(_) => None,
        }
    }

    fn sign(&self, body: &Value) -> Reply {
        let text = body.get("txBase64").and_then(Value::as_str).unwrap_or_default();
        let Ok(mut transaction) = Transaction::from_base64(text) else {
            return error(400, "Invalid transaction");
        };
        let parsed = ParsedTransaction::from_base64(text);
        if let Some(rejection) = parsed.ok().and_then(|parsed| self.policy_problem(&parsed)) {
            return Reply::json(422, envelope(false, rejection));
        }
        let signature = self.operator.sign(&transaction.message_bytes).to_bytes();
        if transaction.set_signature(&address_of(&self.operator), signature).is_err() {
            return error(400, "The operator is not a signer of this transaction");
        }
        Reply::json(200, envelope(true, json!({ "txBase64": transaction.to_base64() })))
    }

    fn policies_json(&self) -> Value {
        self.policies
            .iter()
            .map(|policy| {
                json!({
                    "mint": policy.mint.to_base58(),
                    "enabled": policy.enabled,
                    "minimumAmountRaw": policy.minimum.to_string(),
                    "acceptedMinimumAmountRaw": policy.minimum.to_string(),
                    "revision": 1,
                    "effectiveAt": START_TIME,
                })
            })
            .collect()
    }
}

pub fn answer(world: &World, method: &str, path: &str, authorized: bool, body: &Value) -> Option<Reply> {
    if path == "/health" {
        return Some(Reply::json(200, envelope(true, json!({ "status": "healthy" }))));
    }
    if !authorized {
        return Some(error(401, "Unauthorized"));
    }
    let reply = match (method, path) {
        ("POST", "/generate-hash") => {
            let mut oracle = lock(&world.oracle);
            let (hash, game) = oracle.new_game();
            let operator = oracle.settings.operator.to_base58();
            let fields =
                json!({ "randomHash": hex::encode(hash), "gameAddress": game.to_base58(), "oracleOperator": operator });
            Reply::json(200, envelope(true, fields))
        }
        ("GET", "/token-policies") => {
            Reply::json(200, envelope(true, json!({ "policies": lock(&world.oracle).policies_json() })))
        }
        ("POST", "/sign-game-transaction") => lock(&world.oracle).sign(body),
        ("GET", "/stats") => {
            let total = lock(&world.oracle).secrets.len();
            let stats = json!({
                "totalSecrets": total, "usedSecrets": 0, "pendingGames": 0, "completedGames": 0, "cancelledGames": 0,
                "eventListening": true, "activeListeners": 1,
            });
            Reply::json(200, envelope(true, json!({ "stats": stats })))
        }
        ("POST", "/games/complete-now") => {
            let game = body.get("gameAddress").and_then(Value::as_str).and_then(|text| Address::parse(text).ok());
            let Some(game) = game else { return Some(error(400, "Invalid game address")) };
            let fields = match settle(world, &game) {
                Ok(Some(settled)) => json!({
                    "gameAddress": game.to_base58(), "status": "completed", "txHash": settled.signature,
                    "winnerAddress": settled.winner.to_base58(), "totalPot": settled.pot,
                }),
                Ok(None) => json!({ "gameAddress": game.to_base58(), "status": "not-ready" }),
                Err(problem) => {
                    world.recorder.problem(format!("oracle could not settle a game: {problem:#}"));
                    return Some(error(500, "Could not complete the game"));
                }
            };
            Reply::json(200, envelope(true, fields))
        }
        _ => return None,
    };
    Some(reply)
}

pub fn load_game(world: &World, game: &Address) -> Option<GameAccount> {
    let chain = lock(&world.chain);
    chain.ledger.accounts.get(game).and_then(|account| GameAccount::decode(&account.data).ok())
}

/// Pays out a game when the rules allow it.
pub fn settle(world: &World, address: &Address) -> Result<Option<Settled>> {
    let Some(game) = load_game(world, address) else { return Ok(None) };
    let (operator, settings, secret) = {
        let oracle = lock(&world.oracle);
        (oracle.operator.clone(), oracle.settings.clone(), oracle.secrets.get(address).copied())
    };
    if !waiting_for_oracle(&game, &settings, world.clock.now_secs()) {
        return Ok(None);
    }
    let secret = secret.context("the oracle does not know this game")?;
    let selection = calculate_winner(&secret, game.last_slot, u64::from(game.tickets_count))
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    let winner = *game.participants.get(selection.winner_index as usize).context("winner index")?;
    let operator_address = address_of(&operator);
    let mut instructions = Vec::new();
    for owner in [&winner, &operator_address] {
        instructions.push(create_associated_token_account_idempotent_instruction(
            &operator_address,
            &ata(owner, &game.token_mint),
            owner,
            &game.token_mint,
            &timba_protocol::address::TOKEN_PROGRAM_ID,
        ));
    }
    let version = lock(&world.chain).ledger.version;
    let input = CompleteGameInput {
        game: *address,
        token_mint: game.token_mint,
        oracle_operator: operator_address,
        winner,
        creator: game.creator,
        random_hash: Sha256::digest(secret).into(),
        secret_key: secret,
        winner_index: selection.winner_index,
    };
    instructions.push(complete_game_instruction(version, &input, &PROGRAM_ID));
    let signature = solana::outside(world, &operator, &[], &instructions, "oracle")?;
    Ok(Some(Settled { game: *address, winner, signature, pot: game.total_amount }))
}

/// Contract 0.3.0: the operator closes a game that nobody plays any more.
pub fn operator_close(world: &World, address: &Address) -> Result<()> {
    let game = load_game(world, address).context("no such game")?;
    let operator = lock(&world.oracle).operator.clone();
    let instruction =
        operator_close_game_instruction(address, &address_of(&operator), &game.token_mint, &game.creator, &PROGRAM_ID);
    solana::outside(world, &operator, &[], &[instruction], "oracle").map(drop)
}
