//! Building and signing transactions.

use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use timba_protocol::address::{COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID};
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
pub(super) const SIGNATURE_LIFE: Duration = Duration::from_secs(180);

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

    /// The payment only sends SOL. Its accounts are the payer, the recipient and the program.
    pub(super) fn is_sol_transfer(&self) -> bool {
        let is_transfer = matches!(&self.instructions[..], [only] if only.program_id == SYSTEM_PROGRAM_ID);
        is_transfer && self.cosigners.is_empty()
    }
}

/// A signed transaction. Save it before sending it: these fields are enough to resend it, to
/// confirm it, and to prove that it was dropped, also after a restart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

#[cfg(test)]
mod tests {
    use serde_json::json;
    use timba_protocol::AccountMeta;
    use timba_runtime::solana::instructions::transfer_sol;
    use timba_runtime::solana::message::MessageError;

    use super::super::testing::{message, FakeChain};
    use super::*;

    const FRIEND: Address = Address([8; 32]);

    fn payment(wallet: &Wallet) -> Payment {
        wallet.sol_transfer(&wallet.signer(7).unwrap(), &FRIEND, 5).unwrap()
    }

    #[test]
    fn the_unit_limit_leaves_room() {
        for (units, limit) in [
            (1, 1_002),
            (450, 1_540),
            (451, 1_542),
            (1_165_833, 1_400_000),
            (u64::MAX, 1_400_000),
            (1_165_000, 1_399_000),
        ] {
            assert_eq!(unit_limit(units), limit, "{units}");
        }
    }

    #[test]
    fn the_priority_fee_has_a_limit() {
        for (estimate, limit, price) in [
            (None, 1_000, 10_000),
            (Some(0), 1_000, 10_000),
            (Some(10_001), 1_000, 10_001),
            (Some(500_001), 1_000, 500_000),
            // 10,000 lamports for 200,000 units.
            (Some(400_000), 200_000, 50_000),
            (None, 1_400_000, 7_142),
        ] {
            assert_eq!(unit_price(estimate, limit), price, "{estimate:?} {limit}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn equal_payments_are_different_transactions() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let payment = payment(&wallet);
        let first = wallet.prepare(&payment).await.unwrap();
        // The cached blockhash would give the same signature, and the network would run it once.
        let second = wallet.prepare(&payment).await.unwrap();
        assert_ne!(first.signature, second.signature);
        assert_ne!(first.blockhash, second.blockhash);
        assert!(second.last_valid_block_height > first.last_valid_block_height);
        let other = wallet.sol_transfer(&wallet.signer(7).unwrap(), &FRIEND, 6).unwrap();
        assert_eq!(wallet.prepare(&other).await.unwrap().blockhash, second.blockhash, "others can share a blockhash");

        chain.change(|settings| settings.blockhash = Some(Address([5; 32])));
        assert!(wallet.prepare(&payment).await.is_ok(), "a new blockhash, once");
        assert_eq!(wallet.prepare(&payment).await, Err(WalletError::NoFreshBlockhash));
        // After three minutes the first transaction is long gone.
        tokio::time::advance(SIGNATURE_LIFE).await;
        assert!(wallet.prepare(&payment).await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn a_blockhash_is_kept_for_10_seconds() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let first = wallet.blockhash().await.unwrap();
        tokio::time::advance(Duration::from_secs(9)).await;
        assert_eq!(wallet.blockhash().await.unwrap(), first);
        tokio::time::advance(Duration::from_secs(1)).await;
        let second = wallet.blockhash().await.unwrap();
        assert_ne!(second, first);
        tokio::time::advance(Duration::from_secs(1)).await;
        let third = wallet.fresh_blockhash().await.unwrap();
        assert_ne!(third, second);
        assert_eq!(wallet.blockhash().await.unwrap(), third);
    }

    #[tokio::test(start_paused = true)]
    async fn a_priority_fee_names_the_written_accounts() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let user = wallet.address(7).unwrap();
        let mut payment = payment(&wallet).with_priority_fee();
        payment.instructions.push(transfer_sol(&user, &FRIEND, 6));
        payment.instructions[0].accounts.push(AccountMeta::readonly(Address([9; 32])));
        let prepared = wallet.prepare(&payment).await.unwrap();
        assert_eq!(message(&prepared.wire).instructions.len(), 4);
        let asked = chain.rpc.calls_for("getPriorityFeeEstimate");
        let keys = [user.to_base58(), FRIEND.to_base58()];
        assert_eq!(asked[0].1, json!([{ "accountKeys": keys, "options": { "priorityLevel": "High" } }]));
        let simulated = chain.rpc.calls_for("simulateTransaction")[0].1[0].as_str().unwrap().to_string();
        assert_eq!(message(&simulated).instructions.len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_without_a_simulation_has_no_budget() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let instructions = |wire: &str| message(wire).instructions.len();
        assert_eq!(instructions(&wallet.prepare(&payment(&wallet)).await.unwrap().wire), 1, "it did not ask");
        for units in [None, Some(0)] {
            chain.change(|settings| settings.units = units);
            let prepared = wallet.prepare(&payment(&wallet).with_priority_fee()).await.unwrap();
            assert_eq!(instructions(&prepared.wire), 1);
        }
        // A payment with its own budget keeps it.
        chain.change(|settings| settings.units = Some(450));
        let mut own = payment(&wallet).with_priority_fee();
        own.instructions.insert(0, set_compute_unit_limit(5));
        let simulations = chain.rpc.calls_for("simulateTransaction").len();
        assert_eq!(instructions(&wallet.prepare(&own).await.unwrap().wire), 2);
        assert_eq!(chain.rpc.calls_for("simulateTransaction").len(), simulations);
    }

    #[tokio::test(start_paused = true)]
    async fn every_signer_must_be_there() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let (user, friend) = (wallet.signer(7).unwrap(), wallet.signer(8).unwrap());
        let instructions = vec![transfer_sol(&friend.address(), &FRIEND, 5)];
        let payment = Payment::new("test", &user, instructions);
        assert_eq!(wallet.prepare(&payment).await, Err(WalletError::MissingSigner(friend.address())));
        assert!(wallet.prepare(&payment.clone().cosigned_by(&friend)).await.is_ok());
        let stranger = Arc::new(Keypair::generate());
        let error = wallet.prepare(&payment.cosigned_by(&friend).cosigned_by(&stranger)).await.unwrap_err();
        assert_eq!(error, WalletError::Message(MessageError::CannotSign(stranger.address())));
    }

    #[tokio::test(start_paused = true)]
    async fn an_oversized_payment_is_not_signed_for_sending() {
        let chain = FakeChain::default();
        let wallet = chain.wallet();
        let mut payment = payment(&wallet);
        payment.instructions[0].data = vec![0; 1_300];
        assert!(matches!(wallet.prepare(&payment).await, Err(WalletError::Message(MessageError::TooLarge(_)))));
    }
}
