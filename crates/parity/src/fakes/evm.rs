//! The EVM chain of a scenario: its nodes, the routes of the oracle for it, and its names.

use alloy_primitives::{Address, U256};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use timba_protocol::amounts::parse_token_amount;

use super::{Reply, EVM_ALPHA_HOST, EVM_BETA_HOST, ORACLE_HOST};
use crate::cast::Cast;
use crate::evm::{made_up_address, wallet_of, Evm};
use crate::record::Event;
use crate::scenario::EvmChain;
use crate::sync::lock;
use crate::world::World;

pub const ORACLE_PATH: &str = "/evm/";
/// The bots ask for this all the time, and how often is their own business.
pub const METADATA_PATH: &str = "/evm/config";
const CHAIN_ID: u64 = 31_337;
const COIN: &str = "ETH";
const COIN_DECIMALS: u8 = 18;
/// Ticker, decimals, and the smallest stake. Both chains have USDC.
const TOKENS: [(&str, u8, &str); 2] = [("GOLD", 18, "0.5"), ("USDC", 6, "0.1")];

fn contract() -> Address {
    made_up_address("timba contract")
}

/// The file that `EVM_BOT_CONFIG_FILE` names.
pub fn configuration() -> Value {
    json!({
        "chainId": CHAIN_ID, "address": contract().to_string(), "version": "0.1.0", "name": "Parity Chain",
        "rpcUrls": [format!("http://{EVM_ALPHA_HOST}"), format!("http://{EVM_BETA_HOST}")],
        "oracleUrl": format!("http://{ORACLE_HOST}"), "oracleTokenFile": "/parity/oracle-token",
        "database": "/state/evm.sqlite", "webUrl": "https://play.parity.test/", "confirmations": 2,
    })
}

fn units(amount: &str, decimals: u8) -> Result<U256> {
    let units = parse_token_amount(amount, u32::from(decimals));
    let units = units.map_err(|error| anyhow::anyhow!("bad amount {amount:?}: {error}"))?;
    units.to_string().parse().with_context(|| format!("amount {amount:?}"))
}

pub fn chain(settings: &EvmChain, cast: &Cast, time: u64) -> Result<Evm> {
    let mut evm = Evm::new(CHAIN_ID, contract(), time)?;
    evm.operator_is_contract = settings.operator_is_contract;
    if settings.old_fees {
        evm.base_fee = None;
    }
    for (symbol, decimals, minimum) in TOKENS {
        evm.add_token(symbol, decimals, units(minimum, decimals)?);
    }
    for (person, money) in &settings.wallets {
        let owner = wallet_of(cast.user(person)?.id)?;
        for (symbol, amount) in money {
            if symbol == COIN {
                evm.state.coins.insert(owner, units(amount, COIN_DECIMALS)?);
                continue;
            }
            let token = evm.tokens.iter().find(|token| token.symbol == *symbol);
            let (address, decimals) = token
                .map(|token| (token.address, token.decimals))
                .with_context(|| format!("unknown token {symbol}"))?;
            evm.state.give(address, owner, units(amount, decimals)?);
        }
    }
    Ok(evm)
}

/// Readable names, by lower-case address or hash.
pub fn names(evm: &Evm, cast: &Cast) -> Result<Vec<(String, String)>> {
    let mut names = vec![
        (evm.deployment.address, "evm contract".to_owned()),
        (made_up_address("outside wallet"), "outside evm wallet".to_owned()),
        (Address::ZERO, "zero address".to_owned()),
    ];
    names.extend(evm.tokens.iter().map(|token| (token.address, format!("evm {}", token.symbol))));
    for user in cast.users.values() {
        names.push((wallet_of(user.id)?, format!("{}'s evm wallet", user.key)));
    }
    Ok(names.into_iter().map(|(address, name)| (format!("{address:#x}"), name)).collect())
}

/// What the transcript shows of the chain at the end, and the names of its games and transactions.
pub fn summary(evm: &Evm, cast: &Cast) -> Result<(Value, Vec<(String, String)>)> {
    let mut wallets = cast.users.values().map(|user| wallet_of(user.id)).collect::<Result<Vec<_>>>()?;
    wallets.push(made_up_address("outside wallet"));
    let games = evm.state.games.keys().enumerate();
    let mut names: Vec<_> = games.map(|(index, id)| (id.to_string(), format!("evm game {}", index + 1))).collect();
    let sent = evm.sent.iter().enumerate();
    names.extend(sent.map(|(index, sent)| (sent.hash.to_string(), format!("evm tx {}", index + 1))));
    Ok((evm.summary(&wallets), names))
}

/// Answers a request to a node. New transactions are part of the transcript, like on Solana.
pub fn answer(world: &World, request: &Value) -> Result<Value> {
    let mut evm = lock(world.evm.as_ref().context("the scenario has no EVM chain")?);
    evm.move_to(world.clock.now_secs());
    let known = evm.sent.len();
    let answer = evm.rpc(request);
    for transaction in evm.sent.iter().skip(known) {
        // A bot sends one that waits again and again, so only the first time shows that it is busy.
        drop(world.recorder.begin(true));
        world.recorder.add(Event::Transaction(evm.describe(transaction)));
    }
    Ok(answer)
}

pub fn oracle(world: &World, method: &str, path: &str, authorized: bool, body: &Value) -> Option<Reply> {
    if !authorized {
        return Some(Reply::json(401, json!({ "error": "Unauthorized" })));
    }
    let mut evm = lock(world.evm.as_ref()?);
    evm.move_to(world.clock.now_secs());
    evm.oracle(method, path, body).map(|(status, body)| Reply::json(status, body))
}
