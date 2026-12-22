//! Turns transactions and the chain into readable JSON for the transcript.

use alloy_primitives::{Address, Bytes, U256};
use alloy_sol_types::SolInterface;
use serde_json::{json, Map, Value};
use timba_protocol::evm::abi::{CreateRequest, Game, TimbaCalls};

use super::contract::Erc20::Erc20Calls;
use super::contract::{CLOSED, COMPLETED, OPEN};
use super::transaction::Transaction;
use super::{Evm, Fate, Pending};

fn create(request: &CreateRequest, signature: &Bytes, creator_plays: bool) -> Value {
    json!({
        "creator": request.creator, "token": request.token, "type": request.gameType,
        "amount": request.amount.to_string(), "min players": request.minPlayers, "max players": request.maxPlayers,
        "timeout": request.timeout, "private": request.isPrivate, "commitment": request.commitment,
        "nonce": request.nonce.to_string(), "deadline": request.deadline.to_string(), "signature": signature,
        "creator plays": creator_plays,
    })
}

fn game_call(data: &[u8]) -> Option<Value> {
    Some(match TimbaCalls::abi_decode(data).ok()? {
        TimbaCalls::createGame(call) => {
            json!({ "create game": create(&call.request, &call.signature, call.joinCreator) })
        }
        TimbaCalls::joinGame(call) => json!({ "join game": {
            "game": call.gameId, "deadline": call.deadline.to_string(), "signature": call.signature,
        }}),
        TimbaCalls::refundPlayer(call) => json!({ "refund player": { "game": call.gameId, "player": call.player } }),
        TimbaCalls::closeGame(call) => json!({ "close game": { "game": call.gameId } }),
        _ => return None,
    })
}

fn token_call(data: &[u8]) -> Option<Value> {
    Some(match Erc20Calls::abi_decode(data).ok()? {
        Erc20Calls::approve(call) => {
            json!({ "approve": { "spender": call.spender, "amount": call.amount.to_string() } })
        }
        Erc20Calls::transfer(call) => json!({ "transfer": { "to": call.to, "amount": call.amount.to_string() } }),
        _ => return None,
    })
}

fn game(game: &Game) -> Value {
    let status = match game.status {
        OPEN => "open",
        COMPLETED => "completed",
        CLOSED => "closed",
        _ => "unknown",
    };
    json!({ "status": status, "players": game.participants, "pot": game.totalAmount.to_string() })
}

impl Evm {
    fn result(&self, transaction: &Transaction) -> &'static str {
        let is_this = |pending: &&Pending| pending.transaction.hash == transaction.hash;
        match (self.receipts.get(&transaction.hash), self.pending.iter().find(is_this)) {
            (Some(receipt), _) if receipt.success => "landed",
            (Some(_), _) => "failed",
            (None, Some(Pending { fate: Fate::Wait, .. })) => "waits",
            (None, Some(_)) => "accepted",
            (None, None) => "in no block",
        }
    }

    /// What a wallet signed, and what became of it so far.
    pub fn describe(&self, transaction: &Transaction) -> Value {
        let Transaction { from, to, value, data, .. } = transaction;
        let call = game_call(data).or_else(|| token_call(data));
        let call = call.unwrap_or_else(|| if data.is_empty() { json!("payment") } else { json!(data) });
        json!({
            "via": "evm", "transaction": transaction.hash, "from": from, "to": to, "value": value.to_string(),
            "call": call, "nonce": transaction.nonce, "gas": transaction.gas,
            "highest fee": transaction.max_fee.to_string(), "priority fee": transaction.priority_fee.to_string(),
            "result": self.result(transaction),
        })
    }

    /// The money of these wallets, every game, and what became of the transactions of the bot.
    pub fn summary(&self, wallets: &[Address]) -> Value {
        let balances = wallets.iter().chain([&self.deployment.address]).map(|owner| {
            let mut money = Map::new();
            let mut add = |name: String, amount: U256| {
                if !amount.is_zero() {
                    money.insert(name, json!(amount.to_string()));
                }
            };
            add("coins".into(), self.state.coins(owner));
            for token in &self.tokens {
                add(token.symbol.clone(), self.state.balance(token.address, *owner));
                add(
                    format!("{} that the contract may take", token.symbol),
                    self.state.allowance(token.address, *owner),
                );
            }
            (owner.to_string(), Value::Object(money))
        });
        let games = self.state.games.iter().map(|(id, terms)| (id.to_string(), game(terms)));
        let sent = self.sent.iter().map(|sent| (sent.hash.to_string(), json!(self.result(sent))));
        json!({
            "balances": balances.collect::<Map<_, _>>(), "games": games.collect::<Map<_, _>>(),
            "transactions": sent.collect::<Map<_, _>>(),
        })
    }
}
