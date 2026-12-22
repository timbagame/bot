//! A small fake chain behind a wallet, for the tests of everything that pays.
//!
//! Its blocks follow the clock, 400 ms each, so pause the clock and let time pass. Use
//! `chain.rpc.on(...)` to change single answers, for example for one RPC.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use timba_protocol::address::SYSTEM_PROGRAM_ID;
use timba_protocol::transaction::Transaction;
use timba_protocol::Address;
use timba_runtime::solana::message::{transaction_signature, MessageV0};
use timba_runtime::solana::pool::testing::FakeTransport;
use timba_runtime::solana::pool::{RpcPool, MAINNET_GENESIS_HASH};
use timba_runtime::solana::rpc::{AccountInfo, RpcError};
use timba_runtime::solana::token::TokenProgram;
use tokio::time::Instant;

use super::{FeePolicy, Mnemonic, Wallet, WalletSettings};
use crate::testing::FakeHttp;

/// A public test phrase, which holds nothing.
pub const PHRASE: &str =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
/// The RPC of the wallet, and one of another provider that can confirm what it says.
pub const OWN_RPC: &str = "https://rpc.own.example";
pub const OTHER_RPC: &str = "https://rpc.other-provider.example";

const FIRST_HEIGHT: u64 = 1_000;
const FIRST_SLOT: u64 = 5_000;

struct Chain {
    started: Instant,
    accounts: HashMap<String, Value>,
    /// The accounts that a simulated transaction changes, as it leaves them.
    simulated: HashMap<String, Value>,
    /// Token accounts by owner and program, as the node parses them.
    holdings: HashMap<(String, String), Vec<Value>>,
    /// When each signature gets its status.
    statuses: HashMap<String, (Instant, Value)>,
    sent: Vec<String>,
    settings: ChainSettings,
}

/// How the chain behaves.
#[derive(Clone)]
pub struct ChainSettings {
    /// What happens to a new transaction: its status, and after how long. `None` loses it.
    pub landing: Option<(Duration, Value)>,
    /// Always this blockhash, instead of a new one for each block.
    pub blockhash: Option<Address>,
    /// Blocks until a new blockhash expires. 150 on mainnet, which is a minute.
    pub blockhash_life: u64,
    pub fee: Option<u64>,
    /// Compute units in simulations. `None` makes them fail.
    pub units: Option<u64>,
    /// Only some providers have this estimate.
    pub priority_fee: Option<f64>,
}

#[derive(Clone)]
pub struct FakeChain {
    pub rpc: Arc<FakeTransport>,
    pub http: Arc<FakeHttp>,
    chain: Arc<Mutex<Chain>>,
}

/// A status as the RPC reports it.
pub fn status(level: &str, failure: Value) -> Value {
    json!({ "slot": FIRST_SLOT, "confirmations": 1, "err": failure, "confirmationStatus": level })
}

/// The refusal of a node that simulated a transaction.
pub fn refusal(failure: Value, logs: &[&str]) -> RpcError {
    RpcError::json_rpc(-32002, "Transaction simulation failed").with_data(json!({ "err": failure, "logs": logs }))
}

fn account(owner: &Address, lamports: u64, data: &[u8]) -> Value {
    let data = base64::engine::general_purpose::STANDARD.encode(data);
    json!({ "owner": owner.to_base58(), "lamports": lamports, "data": [data, "base64"] })
}

/// The message of a sent transaction.
pub fn message(wire: &str) -> MessageV0 {
    MessageV0::decode(&Transaction::from_base64(wire).unwrap().message_bytes).unwrap()
}

impl Chain {
    fn blocks(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis() / 400).unwrap()
    }

    fn account(&self, address: &Value, simulated: bool) -> Value {
        let address = address.as_str().unwrap_or_default();
        let after = self.simulated.get(address).filter(|_| simulated);
        after.or_else(|| self.accounts.get(address)).cloned().unwrap_or(Value::Null)
    }

    fn answer(&mut self, method: &str, params: &Value) -> Option<Result<Value, RpcError>> {
        let (height, slot) = (FIRST_HEIGHT + self.blocks(), FIRST_SLOT + self.blocks());
        let with_slot = |value: Value| json!({ "context": { "slot": slot }, "value": value });
        let key = || params[0].as_str().unwrap_or_default().to_string();
        let answer = match method {
            "getGenesisHash" => json!(MAINNET_GENESIS_HASH),
            "getSlot" => json!(slot),
            "getEpochInfo" => json!({ "absoluteSlot": slot, "blockHeight": height }),
            "getLatestBlockhash" => {
                let mut hash = Address([7; 32]);
                hash.0[..8].copy_from_slice(&height.to_le_bytes());
                let hash = self.settings.blockhash.unwrap_or(hash);
                with_slot(
                    json!({ "blockhash": hash.to_base58(), "lastValidBlockHeight": height + self.settings.blockhash_life }),
                )
            }
            "getAccountInfo" => with_slot(self.accounts.get(&key()).cloned().unwrap_or(Value::Null)),
            "getBalance" => {
                with_slot(self.accounts.get(&key()).map_or(json!(0), |account| account["lamports"].clone()))
            }
            "getTokenAccountsByOwner" => {
                let program = params[1]["programId"].as_str().unwrap_or_default().to_string();
                with_slot(json!(self.holdings.get(&(key(), program)).cloned().unwrap_or_default()))
            }
            "getFeeForMessage" => with_slot(json!(self.settings.fee)),
            "getMinimumBalanceForRentExemption" => json!((128 + params[0].as_u64().unwrap_or_default()) * 6_960),
            "getMultipleAccounts" => {
                let addresses = params[0].as_array().into_iter().flatten();
                with_slot(addresses.map(|address| self.account(address, false)).collect())
            }
            "simulateTransaction" => match self.settings.units {
                Some(units) => {
                    let addresses = params[1]["accounts"]["addresses"].as_array().into_iter().flatten();
                    let accounts: Vec<Value> = addresses.map(|address| self.account(address, true)).collect();
                    with_slot(json!({ "err": null, "logs": [], "unitsConsumed": units, "accounts": accounts }))
                }
                None => with_slot(json!({ "err": "AccountNotFound", "logs": [], "unitsConsumed": 5 })),
            },
            "getPriorityFeeEstimate" => match self.settings.priority_fee {
                Some(fee) => json!({ "priorityFeeEstimate": fee }),
                None => return Some(Err(RpcError::json_rpc(-32601, "Method not found"))),
            },
            "getSignatureStatuses" => {
                let signature = params[0][0].as_str().unwrap_or_default();
                let status = self.statuses.get(signature).filter(|(at, _)| *at <= Instant::now());
                with_slot(json!([status.map(|(_, status)| status)]))
            }
            "getTransaction" => {
                let status = self.statuses.get(&key()).filter(|(at, _)| *at <= Instant::now());
                let status = status.filter(|(_, status)| status["confirmationStatus"] != "processed");
                status.map_or(
                    Value::Null,
                    |(_, status)| json!({ "slot": slot, "meta": { "err": status["err"], "fee": self.settings.fee } }),
                )
            }
            "sendTransaction" => {
                let signature = transaction_signature(&Transaction::from_base64(&key()).unwrap()).unwrap();
                self.sent.push(key());
                if let Some((after, status)) = &self.settings.landing {
                    self.statuses.entry(signature.clone()).or_insert((Instant::now() + *after, status.clone()));
                }
                json!(signature)
            }
            _ => return None,
        };
        Some(Ok(answer))
    }
}

impl Default for FakeChain {
    /// A chain where every transaction is confirmed at once.
    fn default() -> Self {
        let chain = Arc::new(Mutex::new(Chain {
            started: Instant::now(),
            accounts: HashMap::new(),
            simulated: HashMap::new(),
            holdings: HashMap::new(),
            statuses: HashMap::new(),
            sent: Vec::new(),
            settings: ChainSettings {
                landing: Some((Duration::ZERO, status("confirmed", Value::Null))),
                blockhash: None,
                blockhash_life: 150,
                fee: Some(5_000),
                units: Some(450),
                priority_fee: None,
            },
        }));
        let rpc = FakeTransport::new();
        let answers = chain.clone();
        rpc.on(move |_, method, params| answers.lock().unwrap().answer(method, params));
        Self { rpc, http: Arc::default(), chain }
    }
}

impl FakeChain {
    fn chain(&self) -> MutexGuard<'_, Chain> {
        self.chain.lock().unwrap()
    }

    /// A wallet on this chain, whose RPC and witness are [`OWN_RPC`] and [`OTHER_RPC`].
    pub fn wallet(&self) -> Wallet {
        self.wallet_on(&[OWN_RPC])
    }

    pub fn wallet_on(&self, endpoints: &[&str]) -> Wallet {
        let endpoints: Vec<String> = endpoints.iter().map(|endpoint| endpoint.to_string()).collect();
        let rpc = RpcPool::with_transport(&endpoints, self.rpc.clone()).unwrap().with_mainnet_fallback(OTHER_RPC);
        let settings = WalletSettings {
            jupiter: "https://jupiter.example".into(),
            jupiter_key: Some("jupiter-key".into()),
            balance_life: Duration::from_secs(20),
            fees: FeePolicy::default(),
        };
        Wallet::new(Arc::new(rpc), self.http.clone(), Mnemonic::parse(PHRASE).unwrap(), settings)
    }

    pub fn change(&self, change: impl FnOnce(&mut ChainSettings)) {
        change(&mut self.chain().settings);
    }

    /// Transactions sent from now on get this status after this time.
    pub fn land(&self, after: Duration, status: Value) {
        self.change(|settings| settings.landing = Some((after, status)));
    }

    /// Transactions sent from now on get lost.
    pub fn lose(&self) {
        self.change(|settings| settings.landing = None);
    }

    pub fn set_status(&self, signature: &str, status: Value) {
        self.set_status_after(Duration::ZERO, signature, status);
    }

    pub fn set_status_after(&self, after: Duration, signature: &str, status: Value) {
        self.chain().statuses.insert(signature.into(), (Instant::now() + after, status));
    }

    pub fn set_account(&self, address: &Address, owner: &Address, lamports: u64, data: &[u8]) {
        self.chain().accounts.insert(address.to_base58(), account(owner, lamports, data));
    }

    /// Simulated transactions leave this account so. `None` closes it.
    pub fn simulate_account(&self, address: &Address, after: Option<(&Address, u64, &[u8])>) {
        let after = after.map_or(Value::Null, |(owner, lamports, data)| account(owner, lamports, data));
        self.chain().simulated.insert(address.to_base58(), after);
    }

    pub fn account_info(&self, address: &Address) -> Option<AccountInfo> {
        AccountInfo::from_value(&self.chain().account(&json!(address.to_base58()), false)).unwrap()
    }

    pub fn remove_account(&self, address: &Address) {
        self.chain().accounts.remove(&address.to_base58());
    }

    pub fn fund(&self, address: &Address, lamports: u64) {
        self.set_account(address, &SYSTEM_PROGRAM_ID, lamports, &[]);
    }

    /// Adds the token account that payments use to the list of its owner.
    pub fn hold(&self, owner: &Address, program: &Address, mint: &Address, amount: u64, decimals: u8) {
        let account = TokenProgram::of(program).unwrap().account_of(owner, mint);
        self.hold_in(&account, "initialized", owner, program, mint, (amount, decimals));
    }

    /// Adds a token account in this state (`initialized` or `frozen`) to the list of its owner.
    pub fn hold_in(
        &self,
        account: &Address,
        state: &str,
        owner: &Address,
        program: &Address,
        mint: &Address,
        (amount, decimals): (u64, u8),
    ) {
        let amount = json!({ "amount": amount.to_string(), "decimals": decimals });
        let info = json!({ "mint": mint.to_base58(), "tokenAmount": amount, "state": state });
        let account = json!({ "pubkey": account.to_base58(), "account": { "data": { "parsed": { "info": info } } } });
        let key = (owner.to_base58(), program.to_base58());
        self.chain().holdings.entry(key).or_default().push(account);
    }

    /// Every transaction that reached an RPC, with repeats.
    pub fn sent(&self) -> Vec<String> {
        self.chain().sent.clone()
    }

    /// The different transactions that reached an RPC, in order.
    pub fn payments(&self) -> Vec<String> {
        let mut wires = self.sent();
        let mut seen = std::collections::HashSet::new();
        wires.retain(|wire| seen.insert(wire.clone()));
        wires
    }
}

/// Runs `test` again in a process of its own, with these variables and this directory. Returns
/// true in that process, where the test does its work. Threads share the environment, so a
/// test cannot change it for itself.
pub fn in_child(test: &str, directory: &std::path::Path, variables: &[(&str, &str)]) -> bool {
    child_log(test, directory, variables).is_none()
}

/// Like [`in_child`], but returns everything that the other process wrote, or nothing in that process.
pub fn child_log(test: &str, directory: &std::path::Path, variables: &[(&str, &str)]) -> Option<String> {
    if std::env::var_os("TIMBA_CHILD").is_some() {
        return None;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture"])
        .env("TIMBA_CHILD", "1")
        .env_remove("LOG_SILENT")
        .env_remove("LOG_LEVEL")
        .envs(variables.iter().copied())
        .current_dir(directory)
        .output()
        .unwrap();
    let text = [output.stdout, output.stderr].map(|text| String::from_utf8_lossy(&text).into_owned()).concat();
    assert!(output.status.success() && text.contains("1 passed"), "{text}");
    Some(text)
}

/// Writes a file that only its owner can read.
#[cfg(unix)]
pub fn write_secret(path: &std::path::Path, content: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, content).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

/// A token account without extensions. `rent` marks wrapped SOL.
pub fn token_data(mint: &Address, owner: &Address, amount: u64, rent: Option<u64>) -> Vec<u8> {
    let mut data = [&mint.0[..], &owner.0, &amount.to_le_bytes(), &[0; 36], &[1]].concat();
    data.extend(u32::from(rent.is_some()).to_le_bytes());
    data.extend(rent.unwrap_or_default().to_le_bytes());
    data.extend([0; 44]);
    data
}

/// The same account after its issuer froze it.
pub fn frozen(mut token_account: Vec<u8>) -> Vec<u8> {
    token_account[108] = 2;
    token_account
}

/// A mint without extensions.
pub fn mint_data(decimals: u8) -> Vec<u8> {
    [&[0; 44][..], &[decimals, 1], &[0; 36]].concat()
}
