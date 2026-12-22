//! The nodes of the chain, over JSON-RPC.

use std::time::Duration;

use alloy_primitives::{Address, Bytes, U256};
use alloy_sol_types::{sol, SolCall};
use anyhow::{bail, Context};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use timba_protocol::evm::client::ContractTransaction;
use timba_protocol::games::ReceiptProgress;
use url::Url;

use super::transaction::Fees;
use crate::http::{Http, Request};

/// The next node gets the request after this time.
const TIMEOUT: Duration = Duration::from_secs(3);
/// The codes for a call that the contract reverts, and for a transaction that no node takes.
const FINAL_CODES: [i64; 2] = [3, -32003];

sol! {
    function balanceOf(address owner) returns (uint256);
    function allowance(address owner, address spender) returns (uint256);
    function transfer(address to, uint256 amount) returns (bool);
    /// A contract that signs, see ERC-1271.
    function isValidSignature(bytes32 hash, bytes signature) returns (bytes4);
}

pub struct Chain {
    pub http: Http,
    pub nodes: Vec<Url>,
    pub id: u64,
}

/// What the latest block says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Block {
    pub number: u64,
    /// In Unix seconds.
    pub timestamp: u64,
    /// Chains from before EIP-1559 have none.
    pub base_fee: Option<U256>,
}

#[derive(Deserialize)]
struct Answer {
    /// `null` is a result, too: no block has the transaction.
    #[serde(default, deserialize_with = "present")]
    result: Option<Value>,
    error: Option<Refusal>,
}

fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
struct Refusal {
    code: i64,
    #[serde(default)]
    message: String,
}

impl Refusal {
    /// Whether every other node says the same.
    fn is_final(&self) -> bool {
        let message = self.message.to_lowercase();
        FINAL_CODES.contains(&self.code)
            || ["execution reverted", "gas required exceeds allowance"].iter().any(|text| message.contains(text))
    }
}

fn number(value: &Value) -> anyhow::Result<U256> {
    let digits = value.as_str().and_then(|text| text.strip_prefix("0x")).context("a number is not hexadecimal")?;
    U256::from_str_radix(digits, 16).context("a number is not hexadecimal")
}

fn small_number(value: &Value) -> anyhow::Result<u64> {
    number(value)?.try_into().context("a number is too large")
}

impl Chain {
    /// Asks the nodes in their order. The error names the host at most, because the URLs can hold
    /// API keys and the message of a node can repeat them.
    async fn request(&self, method: &str, params: Value) -> anyhow::Result<Value> {
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let mut problem = String::new();
        for node in &self.nodes {
            problem = match self.http.send(Request::post_json(node.as_str(), &body, TIMEOUT)).await {
                Ok(response) => match response.json() {
                    Ok(Answer { error: Some(error), .. }) if error.is_final() => {
                        bail!("{method} is refused with code {}", error.code)
                    }
                    Ok(Answer { error: Some(error), .. }) => format!("code {}", error.code),
                    Ok(Answer { result: Some(result), .. }) if response.is_success() => return Ok(result),
                    _ => format!("status {}", response.status),
                },
                Err(error) => error.to_string(),
            };
        }
        bail!("no node answers {method}: {problem}")
    }

    /// The nodes one by one, for answers that belong together: each node can be behind the others.
    fn each(&self) -> impl Iterator<Item = Self> + '_ {
        self.nodes.iter().map(|node| Self { http: self.http.clone(), nodes: vec![node.clone()], id: self.id })
    }

    /// Whether every node has another transaction with the nonce of this one in a block, and no
    /// receipt of this one. A node that does not answer is an error.
    pub async fn is_replaced(&self, owner: Address, nonce: u64, hash: &str) -> anyhow::Result<bool> {
        for node in self.each() {
            node.check().await?;
            let count = node.request("eth_getTransactionCount", json!([owner, "latest"])).await?;
            // The receipt comes after the count, so that the node knows at least the same blocks.
            if small_number(&count)? <= nonce || node.progress(hash).await?.is_some() {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Refuses nodes of another chain. Their nonces and balances would be wrong here.
    pub async fn check(&self) -> anyhow::Result<()> {
        if small_number(&self.request("eth_chainId", json!([])).await?)? != self.id {
            bail!("the node belongs to another chain");
        }
        Ok(())
    }

    pub async fn latest_block(&self) -> anyhow::Result<Block> {
        let block = self.request("eth_getBlockByNumber", json!(["latest", false])).await?;
        Ok(Block {
            number: small_number(&block["number"])?,
            timestamp: small_number(&block["timestamp"])?,
            base_fee: block.get("baseFeePerGas").map(number).transpose()?,
        })
    }

    /// Reads from a contract.
    pub async fn call<C: SolCall>(&self, contract: Address, call: C) -> anyhow::Result<C::Return> {
        let data = Bytes::from(call.abi_encode());
        let answer = self.request("eth_call", json!([{ "to": contract, "data": data }, "latest"])).await?;
        let answer: Bytes = serde_json::from_value(answer).context("an answer is not hexadecimal")?;
        C::abi_decode_returns(&answer).with_context(|| format!("{} answers something else", C::SIGNATURE))
    }

    pub async fn token_balance(&self, token: Address, owner: Address) -> anyhow::Result<U256> {
        self.call(token, balanceOfCall { owner }).await
    }

    /// The balance of the coin that pays the fees.
    pub async fn balance(&self, owner: Address) -> anyhow::Result<U256> {
        number(&self.request("eth_getBalance", json!([owner, "latest"])).await?)
    }

    /// The receipt of a transaction and the node that has it. `None` while no block has the
    /// transaction. One node can be behind, or can have deleted its old receipts, so the next one is
    /// asked, too. A node of another chain has no receipt for the hash, which covers the chain.
    pub async fn receipt(&self, hash: &str) -> anyhow::Result<Option<(ReceiptProgress, Self)>> {
        let (mut is_answered, mut trouble) = (false, Ok(None));
        for node in self.each() {
            match node.progress(hash).await {
                Ok(Some(receipt)) => return Ok(Some((receipt, node))),
                Ok(None) => is_answered = true,
                Err(error) => trouble = Err(error),
            }
        }
        if is_answered {
            Ok(None)
        } else {
            trouble
        }
    }

    /// The receipt that this node has, with the blocks that this node counts since then.
    async fn progress(&self, hash: &str) -> anyhow::Result<Option<ReceiptProgress>> {
        let receipt = self.request("eth_getTransactionReceipt", json!([hash])).await?;
        if receipt.is_null() {
            return Ok(None);
        }
        let (success, block) = (small_number(&receipt["status"])? == 1, small_number(&receipt["blockNumber"])?);
        let head = self.latest_block().await?.number;
        Ok(Some(ReceiptProgress { success, confirmations: i128::from(head) - i128::from(block) + 1 }))
    }

    /// The nonce after the last transaction of a wallet that a node knows.
    pub async fn next_nonce(&self, owner: Address) -> anyhow::Result<u64> {
        small_number(&self.request("eth_getTransactionCount", json!([owner, "pending"])).await?)
    }

    /// Fees that still pay for a block when the base fee doubles. The network returns what a block
    /// does not take. A chain without a base fee takes the whole price, so its reserve is a fifth.
    pub async fn fees(&self) -> anyhow::Result<Fees> {
        let Some(base) = self.latest_block().await?.base_fee else {
            let price = self.gas_price().await?.saturating_mul(U256::from(12)) / U256::from(10);
            return Ok(Fees::Legacy { price });
        };
        let priority = match self.request("eth_maxPriorityFeePerGas", json!([])).await {
            Ok(fee) => number(&fee)?,
            // Not every node knows this method.
            Err(_) => self.gas_price().await?.saturating_sub(base),
        };
        Ok(Fees::Market { most: base.saturating_mul(U256::from(2)).saturating_add(priority), priority })
    }

    async fn gas_price(&self) -> anyhow::Result<U256> {
        number(&self.request("eth_gasPrice", json!([])).await?)
    }

    /// Runs the transaction on the node without sending it. A transaction that would fail, or that
    /// the wallet cannot pay, has no estimate.
    pub async fn estimate_gas(
        &self,
        from: Address,
        nonce: u64,
        fees: &Fees,
        call: &ContractTransaction,
    ) -> anyhow::Result<u64> {
        let mut transaction = json!({
            "from": from, "to": call.to, "data": call.data, "value": call.value, "nonce": U256::from(nonce),
        });
        match fees {
            Fees::Legacy { price } => transaction["gasPrice"] = json!(price),
            Fees::Market { most, priority } => {
                transaction["maxFeePerGas"] = json!(most);
                transaction["maxPriorityFeePerGas"] = json!(priority);
            }
        }
        small_number(&self.request("eth_estimateGas", json!([transaction])).await?)
    }

    /// Gives a signed transaction to the network. The same bytes can be sent again: the network
    /// takes them once.
    pub async fn send(&self, raw: &str) -> anyhow::Result<()> {
        self.request("eth_sendRawTransaction", json!([raw])).await.map(drop)
    }
}
