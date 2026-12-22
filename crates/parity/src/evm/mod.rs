//! An EVM chain in memory, with its tokens, the Timba contract, and the oracle for its games.
//!
//! It knows only what the bot uses. [`node`] answers JSON-RPC, and [`oracle`] the HTTP routes.

pub mod contract;
pub mod describe;
pub mod node;
pub mod oracle;
pub mod transaction;

#[cfg(test)]
mod tests;

use std::collections::HashMap;

use alloy_primitives::{keccak256, Address, Signature, B256, U256};
use anyhow::{Context, Result};
use bip32::{DerivationPath, XPrv};
use k256::ecdsa::{RecoveryId, Signature as EcdsaSignature, SigningKey, VerifyingKey};
use timba_protocol::evm::client::{EvmDeployment, EVM_CONTRACT_VERSION};

use contract::{Call, State};
use transaction::Transaction;

use crate::cast::wallet_seed;

/// Seconds between two blocks.
pub const BLOCK_TIME: u64 = 2;
const GWEI: u64 = 1_000_000_000;

/// A token that the oracle takes for games.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    pub address: Address,
    pub symbol: String,
    pub decimals: u8,
    /// The smallest stake, in base units.
    pub minimum: U256,
}

/// What happens to a transaction that a node takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Fate {
    /// The next block has it.
    #[default]
    Land,
    /// The next block has it, but it fails there.
    Fail,
    /// It waits until [`Evm::release`].
    Wait,
    /// The node forgets it.
    Drop,
}

/// A transaction in a block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Receipt {
    pub block: u64,
    pub success: bool,
}

struct Pending {
    transaction: Transaction,
    fate: Fate,
}

pub struct Evm {
    pub deployment: EvmDeployment,
    /// What the oracle says about tokens.
    pub tokens: Vec<Token>,
    /// The contract and the balances after the latest block.
    pub state: State,
    pub block: u64,
    /// The time of the latest block, in Unix seconds.
    pub time: u64,
    /// The fee of the latest block. `None` for a chain from before EIP-1559.
    pub base_fee: Option<u64>,
    /// The node does not know `eth_maxPriorityFeePerGas`.
    pub no_priority_method: bool,
    /// The operator of the contract is a contract itself, see ERC-1271.
    pub operator_is_contract: bool,
    /// The oracle did not read the end of the games yet.
    pub results_are_late: bool,
    /// What happens to the next transactions.
    pub fates: Vec<Fate>,
    /// Every transaction that a node took, also the ones that it forgot.
    pub sent: Vec<Transaction>,
    pub receipts: HashMap<B256, Receipt>,
    pending: Vec<Pending>,
    operator: SigningKey,
}

fn address_of(key: &VerifyingKey) -> Address {
    let point = key.to_sec1_point(false);
    Address::from_word(keccak256(point.as_bytes().get(1..).unwrap_or_default()))
}

/// Who signed this hash.
fn signer_of(hash: &B256, signature: &Signature) -> Option<Address> {
    let (r, s) = (B256::from(signature.r()), B256::from(signature.s()));
    let scalars = EcdsaSignature::from_scalars(r.0, s.0).ok()?;
    let recovery = RecoveryId::new(signature.v(), false);
    VerifyingKey::recover_from_prehash(hash.as_slice(), &scalars, recovery).ok().map(|key| address_of(&key))
}

/// The custodial wallet of a user on EVM chains, see BIP-44.
pub fn wallet_of(telegram_id: i64) -> Result<Address> {
    let path: DerivationPath = "m/44'/60'/0'/0/0".parse().ok().context("the path of a wallet")?;
    let key = XPrv::derive_from_path(&wallet_seed(telegram_id)?, &path).ok().context("the key of a wallet")?;
    Ok(address_of(key.private_key().verifying_key()))
}

/// The address of a role or a place, such as a token.
pub fn made_up_address(name: &str) -> Address {
    Address::from_word(keccak256(format!("parity {name}")))
}

impl Evm {
    /// A chain without games and money. `time` is the time of its first block, in Unix seconds.
    pub fn new(chain_id: u64, address: Address, time: u64) -> Result<Self> {
        let operator = SigningKey::from_slice(keccak256("parity key evm operator").as_slice());
        Ok(Self {
            deployment: EvmDeployment { chain_id, address, version: EVM_CONTRACT_VERSION.into() },
            tokens: Vec::new(),
            state: State::default(),
            block: 100,
            time,
            base_fee: Some(10 * GWEI),
            no_priority_method: false,
            operator_is_contract: false,
            results_are_late: false,
            fates: Vec::new(),
            sent: Vec::new(),
            receipts: HashMap::new(),
            pending: Vec::new(),
            operator: operator.ok().context("the key of the operator")?,
        })
    }

    /// Lists a token, which needs a name of its own.
    pub fn add_token(&mut self, symbol: &str, decimals: u8, minimum: U256) -> Address {
        let address = made_up_address(&format!("token {symbol}"));
        self.tokens.push(Token { address, symbol: symbol.into(), decimals, minimum });
        address
    }

    pub fn newest_game(&self) -> Option<B256> {
        self.state.games.last().map(|(id, _)| *id)
    }

    fn operator(&self) -> Address {
        if self.operator_is_contract {
            return made_up_address("operator contract");
        }
        address_of(self.operator.verifying_key())
    }

    fn sign(&self, hash: &B256) -> Signature {
        let (signature, recovery) = self.operator.sign_prehash_recoverable(hash.as_slice());
        let (r, s) = signature.split_bytes();
        Signature::from_scalars_and_parity(B256::from_slice(&r), B256::from_slice(&s), recovery.is_y_odd())
    }

    /// Whether the operator signed this hash.
    fn is_from_operator(&self, hash: &B256, signature: &[u8]) -> bool {
        let signer = Signature::from_raw(signature).ok().and_then(|signature| signer_of(hash, &signature));
        signer == Some(address_of(self.operator.verifying_key()))
    }

    /// Makes blocks until this time.
    pub fn move_to(&mut self, time: u64) {
        while self.pending.iter().any(|pending| pending.fate != Fate::Wait) && self.time + BLOCK_TIME <= time {
            self.mine(1);
        }
        let empty = time.saturating_sub(self.time) / BLOCK_TIME;
        self.block += empty;
        self.time += empty * BLOCK_TIME;
    }

    /// Makes blocks. The first one has every transaction that does not wait.
    pub fn mine(&mut self, blocks: u64) {
        for _ in 0..blocks {
            self.block += 1;
            self.time += BLOCK_TIME;
            for Pending { transaction, fate } in std::mem::take(&mut self.pending) {
                match fate {
                    Fate::Wait => self.pending.push(Pending { transaction, fate }),
                    _ => self.land(&transaction, fate),
                }
            }
        }
    }

    /// Lets the transactions that wait into the next block.
    pub fn release(&mut self) {
        self.pending.iter_mut().filter(|pending| pending.fate == Fate::Wait).for_each(|pending| {
            pending.fate = Fate::Land;
        });
    }

    /// The nodes forget every transaction without a block.
    pub fn forget_pending(&mut self) {
        self.pending.clear();
    }

    fn land(&mut self, transaction: &Transaction, fate: Fate) {
        let Transaction { from, to, value, data, hash, .. } = transaction;
        // Another transaction with this nonce was faster.
        if self.state.nonce(from) != transaction.nonce {
            return;
        }
        self.state.nonces.insert(*from, transaction.nonce + 1);
        let fee = transaction.fee(self.base_fee.unwrap_or_default());
        self.state.coins.insert(*from, self.state.coins(from).saturating_sub(fee));
        let result = match fate {
            Fate::Fail => None,
            _ => self.run(&Call { from: *from, to: *to, value: *value, data: data.clone() }).ok(),
        };
        let success = result.is_some();
        if let Some((state, _)) = result {
            self.state = state;
        }
        self.receipts.insert(*hash, Receipt { block: self.block, success });
    }
}
