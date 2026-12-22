//! Reads signed transactions as a node does.

use alloy_primitives::{keccak256, Address, Bytes, Signature, B256, U256};
use alloy_rlp::{Decodable, Encodable, Header};
use anyhow::{ensure, Context, Result};

use super::signer_of;

/// The first byte of a transaction with a fee for the block and one for its maker, see EIP-1559.
const MARKET_TYPE: u8 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transaction {
    pub hash: B256,
    pub from: Address,
    pub chain_id: u64,
    pub nonce: u64,
    pub to: Address,
    pub value: U256,
    pub data: Bytes,
    pub gas: u64,
    /// The most that a unit of gas can cost.
    pub max_fee: U256,
    /// For who makes the block. The whole price of a legacy transaction.
    pub priority_fee: U256,
    pub is_legacy: bool,
}

fn field<T: Decodable>(bytes: &mut &[u8], name: &str) -> Result<T> {
    T::decode(bytes).with_context(|| format!("the {name} of a transaction"))
}

/// A list of these encoded fields.
fn list(kind: Option<u8>, fields: &[u8]) -> Vec<u8> {
    let mut bytes: Vec<u8> = kind.into_iter().collect();
    Header { list: true, payload_length: fields.len() }.encode(&mut bytes);
    bytes.extend_from_slice(fields);
    bytes
}

impl Transaction {
    pub fn decode(raw: &[u8]) -> Result<Self> {
        let hash = keccak256(raw);
        let is_legacy = raw.first() != Some(&MARKET_TYPE);
        let mut rest = if is_legacy { raw } else { raw.get(1..).unwrap_or_default() };
        let header = Header::decode(&mut rest).context("the list of a transaction")?;
        ensure!(header.list && header.payload_length == rest.len(), "a transaction is not one list");
        let fields = rest;
        let after = |rest: &[u8]| fields.get(..fields.len() - rest.len()).unwrap_or_default().to_vec();
        let bytes = &mut rest;
        if is_legacy {
            let nonce = field(bytes, "nonce")?;
            let price = field(bytes, "price")?;
            let gas = field(bytes, "gas")?;
            let (to, value, data) = (field(bytes, "target")?, field(bytes, "value")?, field(bytes, "data")?);
            let mut unsigned = after(bytes);
            let v: u64 = field(bytes, "recovery")?;
            let (r, s) = (field(bytes, "r")?, field(bytes, "s")?);
            ensure!(bytes.is_empty(), "a transaction has too many fields");
            let chain_id = v.checked_sub(35).context("a transaction is for every chain")? / 2;
            chain_id.encode(&mut unsigned);
            unsigned.extend_from_slice(&[0x80, 0x80]);
            let signature = Signature::new(r, s, (v - 35) % 2 == 1);
            let from = signer_of(&keccak256(list(None, &unsigned)), &signature).context("a signature is not valid")?;
            let (max_fee, priority_fee) = (price, price);
            return Ok(Self { hash, from, chain_id, nonce, to, value, data, gas, max_fee, priority_fee, is_legacy });
        }
        let (chain_id, nonce) = (field(bytes, "chain")?, field(bytes, "nonce")?);
        let (priority_fee, max_fee) = (field(bytes, "priority fee")?, field(bytes, "highest fee")?);
        let gas = field(bytes, "gas")?;
        let (to, value, data) = (field(bytes, "target")?, field(bytes, "value")?, field(bytes, "data")?);
        let access: Vec<Address> = field(bytes, "access list")?;
        ensure!(access.is_empty(), "the bot uses no access lists");
        let unsigned = after(bytes);
        let (odd, r, s) = (field(bytes, "recovery")?, field(bytes, "r")?, field(bytes, "s")?);
        ensure!(bytes.is_empty(), "a transaction has too many fields");
        let hash_to_sign = keccak256(list(Some(MARKET_TYPE), &unsigned));
        let from = signer_of(&hash_to_sign, &Signature::new(r, s, odd)).context("a signature is not valid")?;
        Ok(Self { hash, from, chain_id, nonce, to, value, data, gas, max_fee, priority_fee, is_legacy })
    }

    /// The most that a wallet needs for this transaction.
    pub fn cost(&self) -> U256 {
        self.value.saturating_add(self.max_fee.saturating_mul(U256::from(self.gas)))
    }

    /// The fee in a block with this base fee. The fake chain uses all the gas.
    pub fn fee(&self, base_fee: u64) -> U256 {
        let price = self.max_fee.min(self.priority_fee.saturating_add(U256::from(base_fee)));
        price.saturating_mul(U256::from(self.gas))
    }
}
