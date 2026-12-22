//! JSON-RPC, with the methods that the bot uses.

use alloy_primitives::{hex, keccak256, Address, Bytes, B256, U256};
use alloy_sol_types::SolValue;
use serde_json::{json, Value};

use super::contract::Call;
use super::transaction::Transaction;
use super::{Evm, Fate, Pending, Receipt, GWEI};

/// The codes of nodes for a call that a contract stops, for a method that they do not know, and for
/// everything else.
const REVERTED: i64 = 3;
const UNKNOWN_METHOD: i64 = -32601;
const REFUSED: i64 = -32000;
const PRIORITY_FEE: u64 = GWEI;
/// The size of an address, a hash and a signature of 65 bytes as arguments of a contract.
const SIGNATURE_CHECK: usize = 7 * 32;

struct Problem {
    code: i64,
    message: String,
}

fn refused(message: &str) -> Problem {
    Problem { code: REFUSED, message: message.into() }
}

fn number(value: impl TryInto<U256>) -> Value {
    json!(value.try_into().unwrap_or(U256::MAX))
}

fn amount(value: &Value) -> U256 {
    value.as_str().and_then(|text| U256::from_str_radix(text.trim_start_matches("0x"), 16).ok()).unwrap_or_default()
}

fn address(value: &Value) -> Result<Address, Problem> {
    serde_json::from_value(value.clone()).map_err(|_| refused("invalid address"))
}

impl Evm {
    /// Answers one request.
    pub fn rpc(&mut self, request: &Value) -> Value {
        let method = request["method"].as_str().unwrap_or_default();
        let mut answer = json!({ "jsonrpc": "2.0", "id": request["id"] });
        match self.answer(method, &request["params"]) {
            Ok(result) => answer["result"] = result,
            Err(Problem { code, message }) => answer["error"] = json!({ "code": code, "message": message }),
        }
        answer
    }

    fn answer(&mut self, method: &str, params: &Value) -> Result<Value, Problem> {
        let first = &params[0];
        Ok(match method {
            "eth_chainId" => number(self.deployment.chain_id),
            "eth_blockNumber" => number(self.block),
            "eth_getBlockByNumber" => {
                let hash = |number: u64| keccak256(number.to_string());
                let mut block = json!({
                    "number": number(self.block), "hash": hash(self.block), "parentHash": hash(self.block - 1),
                    "timestamp": number(self.time), "gasLimit": "0x1c9c380", "gasUsed": "0x0", "transactions": [],
                });
                if let Some(fee) = self.base_fee {
                    block["baseFeePerGas"] = number(fee);
                }
                block
            }
            "eth_gasPrice" => number(self.base_fee.unwrap_or(20 * GWEI) + PRIORITY_FEE),
            "eth_maxPriorityFeePerGas" if !self.no_priority_method => number(PRIORITY_FEE),
            "eth_getBalance" => json!(self.state.coins(&address(first)?)),
            "eth_getTransactionCount" => {
                let owner = address(first)?;
                let mined = self.state.nonce(&owner);
                let waiting = self.pending.iter().filter(|pending| pending.transaction.from == owner).count();
                number(if params[1] == "pending" { mined + waiting as u64 } else { mined })
            }
            "eth_call" if first["to"].is_null() => json!(self.check_signature(&first["data"])?),
            "eth_call" => json!(self.simulate(first)?),
            "eth_estimateGas" => {
                self.simulate(first)?;
                let gas = estimate(&first["data"]);
                let price = [&first["maxFeePerGas"], &first["gasPrice"]].map(amount).into_iter().max();
                let cost = price.unwrap_or_default().saturating_mul(U256::from(gas));
                if self.state.coins(&address(&first["from"])?) < cost.saturating_add(amount(&first["value"])) {
                    return Err(refused("insufficient funds for gas * price + value"));
                }
                number(gas)
            }
            "eth_sendRawTransaction" => {
                let raw: Bytes = serde_json::from_value(first.clone()).map_err(|_| refused("invalid bytes"))?;
                let transaction = Transaction::decode(&raw).map_err(|error| refused(&format!("{error:#}")))?;
                json!(self.take(transaction)?)
            }
            "eth_getTransactionReceipt" => {
                let hash: B256 = serde_json::from_value(first.clone()).map_err(|_| refused("invalid hash"))?;
                let sent = self.sent.iter().find(|transaction| transaction.hash == hash);
                sent.zip(self.receipts.get(&hash)).map_or(Value::Null, |(sent, receipt)| receipt_json(sent, *receipt))
            }
            _ => {
                let message = format!("the method {method} does not exist/is not available");
                return Err(Problem { code: UNKNOWN_METHOD, message });
            }
        })
    }

    /// Some libraries check a signature with a call that creates a contract. That contract knows
    /// ERC-1271, and it answers 1 or 0. Its arguments are at the end of the data.
    fn check_signature(&self, data: &Value) -> Result<Bytes, Problem> {
        let data: Bytes = serde_json::from_value(data.clone()).map_err(|_| refused("invalid bytes"))?;
        let arguments = data.len().checked_sub(SIGNATURE_CHECK).and_then(|start| data.get(start..));
        let decoded = arguments.and_then(|bytes| <(Address, B256, Bytes)>::abi_decode_params(bytes).ok());
        let (signer, hash, signature) = decoded.ok_or_else(|| refused("contract creation is not supported"))?;
        let is_valid = signer == self.operator() && self.is_from_operator(&hash, &signature);
        Ok(vec![u8::from(is_valid)].into())
    }

    fn simulate(&self, call: &Value) -> Result<Bytes, Problem> {
        let from = if call["from"].is_null() { Address::ZERO } else { address(&call["from"])? };
        let data = &call["data"];
        let data = if data.is_null() { Ok(Bytes::new()) } else { serde_json::from_value(data.clone()) };
        let data = data.map_err(|_| refused("invalid bytes"))?;
        let call = Call { from, to: address(&call["to"])?, value: amount(&call["value"]), data };
        let done = self.run(&call).map(|(_, answer)| answer);
        done.map_err(|revert| Problem { code: REVERTED, message: format!("execution reverted: {}", revert.0) })
    }

    fn take(&mut self, transaction: Transaction) -> Result<B256, Problem> {
        let Transaction { hash, from, nonce, .. } = transaction;
        if transaction.chain_id != self.deployment.chain_id {
            return Err(refused("invalid chain id for signer"));
        }
        if self.pending.iter().any(|pending| pending.transaction.hash == hash) || self.receipts.contains_key(&hash) {
            return Err(refused("already known"));
        }
        if nonce < self.state.nonce(&from) {
            return Err(refused("nonce too low"));
        }
        let has_nonce = |pending: &Pending| pending.transaction.from == from && pending.transaction.nonce == nonce;
        if self.pending.iter().any(has_nonce) {
            return Err(refused("replacement transaction underpriced"));
        }
        if self.state.coins(&from) < transaction.cost() {
            return Err(refused("insufficient funds for gas * price + value"));
        }
        let fate = if self.fates.is_empty() { Fate::Land } else { self.fates.remove(0) };
        if !self.sent.contains(&transaction) {
            self.sent.push(transaction.clone());
        }
        if fate != Fate::Drop {
            self.pending.push(Pending { transaction, fate });
        }
        Ok(hash)
    }

    /// Another program sends a transaction with the next nonce of a wallet, and it is in a block at
    /// once. The one of the bot with this nonce never gets into a block.
    pub fn replace(&mut self, owner: Address) {
        *self.state.nonces.entry(owner).or_default() += 1;
        self.pending.retain(|pending| pending.transaction.from != owner);
    }
}

/// Gas that depends only on the size of the call, so that every run has the same.
fn estimate(data: &Value) -> u64 {
    let bytes = data.as_str().and_then(|text| hex::decode(text).ok()).unwrap_or_default();
    21_000 + 100 * bytes.len() as u64
}

fn receipt_json(sent: &Transaction, receipt: Receipt) -> Value {
    json!({
        "transactionHash": sent.hash, "transactionIndex": "0x0", "blockHash": keccak256(receipt.block.to_string()),
        "blockNumber": number(receipt.block), "from": sent.from, "to": sent.to, "contractAddress": null,
        "gasUsed": number(sent.gas), "cumulativeGasUsed": number(sent.gas), "effectiveGasPrice": json!(sent.max_fee),
        "logs": [], "logsBloom": format!("0x{}", "00".repeat(256)), "type": if sent.is_legacy { "0x0" } else { "0x2" },
        "status": if receipt.success { "0x1" } else { "0x0" },
    })
}
