//! Building and signing transactions.

use std::sync::Arc;
use std::time::Duration;

use timba_protocol::address::COMPUTE_BUDGET_PROGRAM_ID;
use timba_protocol::transaction::Transaction;
use timba_protocol::{Address, Instruction};
use timba_runtime::solana::instructions::{set_compute_unit_limit, set_compute_unit_price};
use timba_runtime::solana::message::{sign, transaction_signature, wire, MessageV0};
use timba_runtime::solana::rpc::LatestBlockhash;
use timba_runtime::solana::Keypair;

use super::{Wallet, WalletError};

const BLOCKHASH_LIFE: Duration = Duration::from_secs(10);
/// Blockhash requests are paced under this key, which no wallet has.
const BLOCKHASH_PACE: Address = Address([0; 32]);
/// The network makes a new blockhash about every 400 ms, and requests are 500 ms apart.
const BLOCKHASH_TRIES: usize = 5;
const SIGNATURE_LIFE: Duration = Duration::from_secs(180);

const MIN_UNIT_PRICE: u64 = 10_000;
const MAX_UNIT_PRICE: u64 = 500_000;
/// The most a priority fee costs in one transaction, whatever the estimate.
const MAX_PRIORITY_LAMPORTS: u64 = 10_000;
const MICRO_LAMPORTS: u64 = 1_000_000;
const PRICE_ESTIMATE_LIMIT: Duration = Duration::from_millis(1_500);
/// The two compute budget instructions themselves.
const BUDGET_OVERHEAD_UNITS: u64 = 1_000;
const MAX_UNITS: u64 = 1_400_000;

/// Instructions, and the keys that pay for and approve them.
#[derive(Clone)]
pub struct Payment {
    /// Names the payment in the logs.
    pub label: &'static str,
    pub instructions: Vec<Instruction>,
    /// Pays the network fee.
    pub payer: Arc<Keypair>,
    pub cosigners: Vec<Arc<Keypair>>,
    /// Adds a compute unit limit and a priority fee, so that the transaction also lands when
    /// the network is busy. Leave it off when the exact fee matters.
    pub priority_fee: bool,
}

impl Payment {
    /// A payment with the base fee, signed by its payer only.
    pub fn new(label: &'static str, payer: &Arc<Keypair>, instructions: Vec<Instruction>) -> Self {
        Self { label, instructions, payer: payer.clone(), cosigners: Vec::new(), priority_fee: false }
    }

    pub fn cosigned_by(mut self, signer: &Arc<Keypair>) -> Self {
        self.cosigners.push(signer.clone());
        self
    }

    pub fn with_priority_fee(mut self) -> Self {
        self.priority_fee = true;
        self
    }
}

/// A signed transaction. Save it before sending it: these fields are enough to resend it, to
/// confirm it, and to prove that it was dropped, also after a restart.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prepared {
    pub signature: String,
    /// The signed bytes in base64.
    pub wire: String,
    pub blockhash: String,
    /// The transaction cannot land in a block above this height.
    pub last_valid_block_height: u64,
}

impl Prepared {
    /// A transaction with all its signatures, ready to send.
    pub(super) fn new(transaction: &Transaction, lifetime: &LatestBlockhash) -> Result<Self, WalletError> {
        let missing = transaction.signatures.iter().find(|(_, signature)| signature.is_none());
        if let Some((address, _)) = missing {
            return Err(WalletError::MissingSigner(*address));
        }
        Ok(Self {
            signature: transaction_signature(transaction).unwrap_or_default(),
            wire: wire(transaction)?,
            blockhash: lifetime.blockhash.to_base58(),
            last_valid_block_height: lifetime.last_valid_block_height,
        })
    }
}

fn sign_payment(
    payment: &Payment,
    budget: &[Instruction],
    lifetime: &LatestBlockhash,
) -> Result<Prepared, WalletError> {
    let instructions = [budget, &payment.instructions].concat();
    let message = MessageV0::compile(&payment.payer.address(), &lifetime.blockhash, &instructions, &[])?;
    let mut transaction = message.into_transaction();
    let signers: Vec<&Keypair> = std::iter::once(&payment.payer).chain(&payment.cosigners).map(Arc::as_ref).collect();
    sign(&mut transaction, &signers)?;
    Prepared::new(&transaction, lifetime)
}

/// The compute unit limit for a transaction that used `units` in a simulation, with room for
/// a run that takes a little more.
fn unit_limit(units: u64) -> u64 {
    (units.saturating_mul(6).div_ceil(5) + BUDGET_OVERHEAD_UNITS).min(MAX_UNITS)
}

/// The price per unit, kept below the most that a payment may add.
fn unit_price(estimate: Option<u64>, limit: u64) -> u64 {
    let price = estimate.unwrap_or(MIN_UNIT_PRICE).clamp(MIN_UNIT_PRICE, MAX_UNIT_PRICE);
    price.min(MAX_PRIORITY_LAMPORTS * MICRO_LAMPORTS / limit)
}

impl Wallet {
    /// Signs a payment without sending it. Two payments never get the same signature, also
    /// when a user makes the same payment twice in a row.
    pub async fn prepare(&self, payment: &Payment) -> Result<Prepared, WalletError> {
        self.pace.wait(&payment.payer.address()).await;
        let (lifetime, budget) = tokio::join!(self.blockhash(), self.compute_budget(payment));
        let mut lifetime = lifetime?;
        for _ in 0..BLOCKHASH_TRIES {
            let prepared = sign_payment(payment, &budget, &lifetime)?;
            if self.signatures.get(&prepared.signature).is_none() {
                self.signatures.put(prepared.signature.clone(), (), SIGNATURE_LIFE);
                return Ok(prepared);
            }
            lifetime = self.fresh_blockhash().await?;
        }
        Err(WalletError::NoFreshBlockhash)
    }

    /// The blockhash for a new transaction, at most 10 seconds old.
    pub async fn blockhash(&self) -> Result<LatestBlockhash, WalletError> {
        match self.blockhash.get(&()) {
            Some(lifetime) => Ok(lifetime),
            None => self.fresh_blockhash().await,
        }
    }

    /// The newest blockhash that the RPC has.
    pub async fn fresh_blockhash(&self) -> Result<LatestBlockhash, WalletError> {
        self.pace.wait(&BLOCKHASH_PACE).await;
        let lifetime = self.rpc.get_latest_blockhash().await?;
        self.blockhash.put((), lifetime.clone(), BLOCKHASH_LIFE);
        Ok(lifetime)
    }

    /// The compute budget of a payment. Empty when the payment sets its own, or when its
    /// simulation fails: sending it then reports the reason.
    async fn compute_budget(&self, payment: &Payment) -> Vec<Instruction> {
        let has_own = payment.instructions.iter().any(|ix| ix.program_id == COMPUTE_BUDGET_PROGRAM_ID);
        if !payment.priority_fee || has_own {
            return Vec::new();
        }
        let mut writable: Vec<Address> = Vec::new();
        for meta in payment.instructions.iter().flat_map(|instruction| &instruction.accounts) {
            if meta.writable && !writable.contains(&meta.address) {
                writable.push(meta.address);
            }
        }
        let (units, estimate) = tokio::join!(
            self.simulated_units(payment),
            self.rpc.get_priority_fee_estimate(&writable, PRICE_ESTIMATE_LIMIT)
        );
        let Some(units) = units else { return Vec::new() };
        let limit = unit_limit(units);
        // The limit is at most 1.4 million.
        let limit_u32 = u32::try_from(limit).unwrap_or(u32::MAX);
        // RPCs without this Helius method still get a price that clears a busy network.
        vec![set_compute_unit_limit(limit_u32), set_compute_unit_price(unit_price(estimate.ok(), limit))]
    }

    async fn simulated_units(&self, payment: &Payment) -> Option<u64> {
        // The node replaces the blockhash and does not check signatures.
        let message =
            MessageV0::compile(&payment.payer.address(), &Address([0; 32]), &payment.instructions, &[]).ok()?;
        let simulation = self.rpc.simulate_transaction(&message.into_transaction().to_base64()).await.ok()?;
        simulation.units_consumed.filter(|units| *units > 0 && simulation.err.is_none())
    }
}
