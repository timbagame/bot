//! Games on the chain of the parity tool, which runs the Timba program of both contract versions.
//!
//! Its time is the paused clock of a test: let time pass with [`Table::wait`].

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use ed25519_dalek::{Signer, SigningKey};
use parity::cast::{address_of, made_up_key};
use parity::chain::ledger::{Ledger, TransactionError};
use parity::chain::message::ParsedTransaction;
use parity::chain::programs::ProgramError;
use parity::chain::rpc::{self, preflight_error};
use parity::chain::timba::waiting_for_oracle;
use parity::chain::token::MintSpec;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use timba_protocol::address::{TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::contracts::{
    ata, complete_game_instruction, find_game_pda, CompleteGameInput, ContractVersion, GameAccount, OracleAccount,
    PROGRAM_ID,
};
use timba_protocol::plans::create_associated_token_account_idempotent_instruction;
use timba_protocol::randomness::calculate_winner;
use timba_protocol::transaction::{LegacyMessage, Transaction};
use timba_protocol::{Address, Instruction};
use timba_runtime::solana::rpc::RpcError;
use timba_runtime::solana::Keypair;
use timba_runtime::time::now_ms;
use tokio::time::Instant;

use crate::config::Config;
use crate::http::{Request, Response};
use crate::testing::{test_app_with, TestApp};

/// A token with 6 decimals, which the default settings know as TIMBA.
pub const TIMBA: Address = Address::from_static("F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump");
/// One TIMBA in base units.
pub const ONE: u64 = 1_000_000;
pub const SOL: u64 = 1_000_000_000;
/// The seconds that only the oracle can finish a game.
pub const BUFFER: u64 = 3_600;

/// What happens to a transaction when it reaches the RPC for the first time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fate {
    /// The network drops it, also when the bot sends the same bytes again.
    Lost,
    /// It lands after this time.
    Late(Duration),
    /// It lands and fails with this error of the program.
    Fails(u32),
    /// It lands, and the answer of the RPC gets lost.
    Silent,
}

pub struct Chain {
    pub ledger: Ledger,
    pub settings: OracleAccount,
    /// The rules of the oracle API: the mint, whether it is enabled, and the minimum.
    pub policies: Vec<(Address, bool, u64)>,
    /// The next transactions that are not just landing.
    pub fates: VecDeque<Fate>,
    /// The oracle finishes a game when somebody asks it to.
    pub oracle_plays: bool,
    started: Instant,
    started_ms: i64,
    operator: SigningKey,
    secrets: HashMap<Address, [u8; 32]>,
    known: HashSet<String>,
    late: Vec<(Instant, ParsedTransaction)>,
    sent: Vec<String>,
}

impl Chain {
    pub fn now_ms(&self) -> i64 {
        self.started_ms + i64::try_from(self.started.elapsed().as_millis()).unwrap()
    }

    fn clock(&self) -> u64 {
        u64::try_from(self.now_ms()).unwrap()
    }

    fn land_late(&mut self) {
        let due = |at: &Instant| *at <= Instant::now();
        while let Some(index) = self.late.iter().position(|(at, _)| due(at)) {
            let (_, transaction) = self.late.remove(index);
            let now = self.clock();
            self.ledger.land(&transaction, now, None).unwrap();
        }
    }

    fn send(&mut self, params: &Value) -> Result<Value, RpcError> {
        let wire = params[0].as_str().unwrap();
        let transaction = ParsedTransaction::from_base64(wire).unwrap();
        assert!(transaction.signatures_are_valid(), "a transaction without all signatures");
        self.sent.push(wire.into());
        let (id, now) = (transaction.id(), self.clock());
        let refused =
            |error: rpc::RpcError| RpcError::json_rpc(error.code, &error.message).with_data(error.data.unwrap());
        if self.ledger.transactions.contains_key(&id) {
            return Ok(json!(id));
        }
        let is_checked = params[1]["skipPreflight"] == false;
        let (execution, _) = self.ledger.execute(&transaction, now).unwrap();
        if !self.ledger.blockhash_is_valid(&transaction.blockhash, now) {
            let error = TransactionError::BlockhashNotFound;
            return if is_checked { Err(refused(preflight_error(&execution, &error))) } else { Ok(json!(id)) };
        }
        if let Some(error) = execution.error.as_ref().filter(|_| is_checked && !self.known.contains(&id)) {
            return Err(refused(preflight_error(&execution, error)));
        }
        if !self.known.insert(id.clone()) {
            return Ok(json!(id));
        }
        match self.fates.pop_front() {
            None => drop(self.ledger.land(&transaction, now, None).unwrap()),
            Some(Fate::Lost) => {}
            Some(Fate::Late(after)) => self.late.push((Instant::now() + after, transaction)),
            Some(Fate::Fails(code)) => {
                let error = TransactionError::Instruction(0, ProgramError::Custom(code));
                self.ledger.land(&transaction, now, Some(error)).unwrap();
            }
            Some(Fate::Silent) => {
                self.ledger.land(&transaction, now, None).unwrap();
                return Err(RpcError::http(502, "", None));
            }
        }
        Ok(json!(id))
    }

    fn answer(&mut self, method: &str, params: &Value) -> Option<Result<Value, RpcError>> {
        self.land_late();
        if method == "sendTransaction" {
            return Some(self.send(params));
        }
        let now = self.clock();
        let answer = rpc::read(&mut self.ledger, method, params, now)?;
        Some(answer.map_err(|error| RpcError::json_rpc(error.code, &error.message)))
    }

    /// Lands a transaction that does not come from the bot. Returns its signature.
    fn outside(&mut self, payer: &SigningKey, instructions: &[Instruction]) -> String {
        let now = self.clock();
        let (blockhash, _) = self.ledger.latest_blockhash(now);
        let message = LegacyMessage::compile(&address_of(payer), &Address(blockhash), instructions).unwrap();
        let mut transaction = Transaction::from_message(&message);
        let signature = payer.sign(&transaction.message_bytes).to_bytes();
        transaction.set_signature(&address_of(payer), signature).unwrap();
        let transaction = ParsedTransaction::from_base64(&transaction.to_base64()).unwrap();
        let landed = self.ledger.land(&transaction, now, None).unwrap();
        assert_eq!(landed.execution.error, None, "{:?}", landed.execution.logs);
        transaction.id()
    }

    pub fn game(&self, address: &Address) -> Option<GameAccount> {
        self.ledger.accounts.get(address).and_then(|account| GameAccount::decode(&account.data).ok())
    }

    /// The oracle pays out a game, when the rules allow it. Returns the winner and the signature.
    pub fn settle(&mut self, address: &Address) -> Option<(Address, String)> {
        let game = self.game(address)?;
        if !waiting_for_oracle(&game, &self.settings, self.clock() / 1000) {
            return None;
        }
        let secret = self.secrets[address];
        let selection = calculate_winner(&secret, game.last_slot, u64::from(game.tickets_count)).unwrap();
        let (winner, operator) = (game.participants[selection.winner_index as usize], address_of(&self.operator));
        let mut instructions = vec![open_account(&operator, &winner, &game.token_mint)];
        instructions.push(open_account(&operator, &operator, &game.token_mint));
        let input = CompleteGameInput {
            game: *address,
            token_mint: game.token_mint,
            oracle_operator: operator,
            winner,
            creator: game.creator,
            random_hash: Sha256::digest(secret).into(),
            secret_key: secret,
            winner_index: selection.winner_index,
        };
        instructions.push(complete_game_instruction(self.ledger.version, &input, &PROGRAM_ID));
        Some((winner, self.outside(&self.operator.clone(), &instructions)))
    }

    fn policies_json(&self) -> Value {
        let policies = self.policies.iter().map(|(mint, enabled, minimum)| {
            json!({
                "mint": mint.to_base58(), "enabled": enabled, "minimumAmountRaw": minimum.to_string(),
                "acceptedMinimumAmountRaw": minimum.to_string(), "revision": 1, "effectiveAt": "2026-01-01T00:00:00.000Z",
            })
        });
        policies.collect()
    }

    /// The HTTP API of the oracle.
    fn oracle(&mut self, path: &str, body: &Value) -> Value {
        match path {
            "/health" => json!({ "status": "healthy" }),
            "/token-policies" => json!({ "policies": self.policies_json() }),
            "/generate-hash" => {
                assert_eq!(*body, json!({}));
                let secret: [u8; 32] = Sha256::digest(format!("secret {}", self.secrets.len())).into();
                let hash: [u8; 32] = Sha256::digest(secret).into();
                let game = find_game_pda(&hash, &PROGRAM_ID);
                self.secrets.insert(game, secret);
                json!({
                    "randomHash": hex::encode(hash), "gameAddress": game.to_base58(),
                    "oracleOperator": address_of(&self.operator).to_base58(),
                })
            }
            "/sign-game-transaction" => {
                let mut transaction = Transaction::from_base64(body["txBase64"].as_str().unwrap()).unwrap();
                let signature = self.operator.sign(&transaction.message_bytes).to_bytes();
                transaction.set_signature(&address_of(&self.operator), signature).unwrap();
                json!({ "txBase64": transaction.to_base64() })
            }
            "/games/complete-now" => {
                let game = Address::parse(body["gameAddress"].as_str().unwrap()).unwrap();
                let settled = if self.oracle_plays { self.settle(&game) } else { None };
                let status = if settled.is_some() { "completed" } else { "not-ready" };
                json!({ "gameAddress": game.to_base58(), "status": status })
            }
            "/stats" => json!({ "stats": {
                "totalSecrets": 9, "usedSecrets": 4, "pendingGames": 3, "completedGames": 2, "cancelledGames": 1,
                "eventListening": true, "activeListeners": 1,
            }}),
            _ => panic!("the oracle has no {path}"),
        }
    }
}

fn open_account(payer: &Address, owner: &Address, mint: &Address) -> Instruction {
    create_associated_token_account_idempotent_instruction(payer, &ata(owner, mint), owner, mint, &TOKEN_PROGRAM_ID)
}

/// An answer of the oracle with the fields that all its answers have.
pub fn envelope(fields: Value) -> Value {
    let service = json!({ "name": "timba-oracle", "version": "1.0.0", "environment": "test", "uptime": 1 });
    let mut answer = json!({ "success": true, "timestamp": "2026-01-01T00:00:00.000Z", "service": service });
    answer.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
    answer
}

/// The body of a request to a fake service.
pub fn body(request: &Request) -> Value {
    request.body.as_deref().map_or(Value::Null, |body| serde_json::from_slice(body).unwrap())
}

/// An app whose chain has the Timba program and whose oracle works.
pub struct Table {
    pub test: TestApp,
    chain: Arc<Mutex<Chain>>,
}

pub fn table() -> Table {
    table_with(ContractVersion::V0_2_0, |_| ())
}

pub fn table_with(version: ContractVersion, change: impl FnOnce(&mut Config)) -> Table {
    let test = test_app_with(|config| {
        config.contract_version = version;
        config.oracle_url = "https://oracle.example/".into();
        config.oracle_token = Some("oracle-token".into());
        change(config);
    });
    let operator = made_up_key("oracle");
    let settings = OracleAccount {
        operator: address_of(&operator),
        fee_percentage: 2,
        oracle_buffer_time: BUFFER,
        max_tickets: 40,
        max_timeout: 86_400,
        min_timeout: 60,
    };
    let started_ms = now_ms();
    let mut ledger = Ledger::new(version, u64::try_from(started_ms).unwrap()).unwrap();
    ledger.put_oracle(&settings);
    ledger.put_wallet(settings.operator, 10 * SOL);
    for (mint, decimals, minimum) in [(TIMBA, 6, ONE), (WRAPPED_SOL_MINT, 9, SOL / 1_000)] {
        ledger.put_mint(mint, &MintSpec { decimals, ..MintSpec::default() });
        ledger.put_game_token(&mint, minimum, true).unwrap();
    }
    test.app.wallet.set_operator(Keypair::from_bytes(&operator.to_keypair_bytes()).unwrap());
    let chain = Arc::new(Mutex::new(Chain {
        ledger,
        settings,
        policies: vec![(TIMBA, true, ONE), (WRAPPED_SOL_MINT, true, SOL / 1_000)],
        fates: VecDeque::new(),
        oracle_plays: false,
        started: Instant::now(),
        started_ms,
        operator,
        secrets: HashMap::new(),
        known: HashSet::new(),
        late: Vec::new(),
        sent: Vec::new(),
    }));
    let answers = chain.clone();
    test.chain.rpc.on(move |_, method, params| answers.lock().unwrap().answer(method, params));
    let answers = chain.clone();
    test.http.on(move |request| {
        let path = request.url.strip_prefix("https://oracle.example")?;
        let is_open = path == "/health";
        let token = request.headers.iter().find(|(name, _)| name == "authorization").map(|(_, value)| value.as_str());
        assert_eq!(token, (!is_open).then_some("Bearer oracle-token"), "{path}");
        let answer = envelope(answers.lock().unwrap().oracle(path, &body(request)));
        Some(Ok(Response { status: 200, headers: Vec::new(), body: answer.to_string().into_bytes() }))
    });
    Table { test, chain }
}

impl Table {
    pub fn chain(&self) -> MutexGuard<'_, Chain> {
        self.chain.lock().unwrap()
    }

    /// The wallet of a user of the bot, with this much SOL and TIMBA.
    pub fn user(&self, id: u64, lamports: u64, tokens: u64) -> Address {
        let address = self.test.app.wallet.address(id).unwrap();
        let mut chain = self.chain();
        chain.ledger.put_wallet(address, lamports);
        chain.ledger.put_tokens(&address, &TIMBA, tokens).unwrap();
        address
    }

    /// The tokens in the main account of a wallet.
    pub fn tokens(&self, owner: &Address, mint: &Address) -> u64 {
        let chain = self.chain();
        let account = chain.ledger.accounts.get(&ata(owner, mint));
        account.map_or(0, |account| parity::chain::token::decode_token_account(&account.data).unwrap().amount)
    }

    pub fn sol(&self, owner: &Address) -> u64 {
        self.chain().ledger.accounts.get(owner).map_or(0, |account| account.lamports)
    }

    pub fn now_ms(&self) -> i64 {
        self.chain().now_ms()
    }

    pub async fn wait(&self, time: Duration) {
        tokio::time::advance(time).await;
    }

    /// The different transactions of the bot that reached an RPC, in order.
    pub fn payments(&self) -> Vec<ParsedTransaction> {
        let mut seen = HashSet::new();
        let mut wires = self.chain().sent.clone();
        wires.retain(|wire| seen.insert(wire.clone()));
        wires.iter().map(|wire| ParsedTransaction::from_base64(wire).unwrap()).collect()
    }

    /// The requests that reached an endpoint of the oracle.
    pub fn oracle_requests(&self, path: &str) -> Vec<Value> {
        let requests = self.test.http.requests.lock().unwrap();
        let url = format!("https://oracle.example{path}");
        requests.iter().filter(|request| request.url == url).map(body).collect()
    }
}
