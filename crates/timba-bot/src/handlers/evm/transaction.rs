//! The bytes of a signed transaction.

use alloy_primitives::{hex, keccak256, Address, U256};
use alloy_rlp::{encode_list, Encodable};
use timba_protocol::evm::client::ContractTransaction;

use crate::wallet::EvmSigner;

/// What a unit of gas costs at most.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fees {
    /// One price, for chains from before EIP-1559.
    Legacy { price: U256 },
    /// The fee of the block and `priority`, up to `most`.
    Market { most: U256, priority: U256 },
}

/// The type of a transaction with [`Fees::Market`], which is its first byte.
const MARKET_TYPE: u8 = 2;

/// A signed transaction as the database stores it: hexadecimal text with `0x`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signed {
    pub raw: String,
    pub hash: String,
}

fn list(kind: Option<u8>, fields: &[&dyn Encodable]) -> Vec<u8> {
    let mut bytes: Vec<u8> = kind.into_iter().collect();
    encode_list::<_, dyn Encodable>(fields, &mut bytes);
    bytes
}

pub fn sign(signer: &EvmSigner, nonce: u64, gas: u64, fees: &Fees, call: &ContractTransaction) -> Signed {
    let ContractTransaction { chain_id, to, data, value } = call;
    let raw = match fees {
        Fees::Legacy { price } => {
            let payment: [&dyn Encodable; 6] = [&nonce, price, &gas, to, value, data];
            // The chain takes the place of the signature, so that no other chain accepts it.
            let unsigned = list(None, &[&payment[..], &[chain_id, &0u8, &0u8]].concat());
            let signature = signer.sign_hash(&keccak256(unsigned));
            let v = U256::from(*chain_id) * U256::from(2) + U256::from(35 + u8::from(signature.v()));
            list(None, &[&payment[..], &[&v, &signature.r(), &signature.s()]].concat())
        }
        Fees::Market { most, priority } => {
            let no_access_list = Vec::<Address>::new();
            let payment: [&dyn Encodable; 9] =
                [chain_id, &nonce, priority, most, &gas, to, value, data, &no_access_list];
            let signature = signer.sign_hash(&keccak256(list(Some(MARKET_TYPE), &payment)));
            list(Some(MARKET_TYPE), &[&payment[..], &[&signature.v(), &signature.r(), &signature.s()]].concat())
        }
    };
    Signed { hash: keccak256(&raw).to_string(), raw: hex::encode_prefixed(raw) }
}
