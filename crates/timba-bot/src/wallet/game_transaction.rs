//! Game creations, which the oracle signs too.
//!
//! The bot signs as the creator and sends the bytes to the oracle. The oracle may only add its
//! signature: a changed message would spend the creator's money on something else.

use timba_protocol::transaction::{LegacyMessage, Transaction};
use timba_protocol::Instruction;
use timba_runtime::solana::keypair::verify_signature;
use timba_runtime::solana::message::sign;
use timba_runtime::solana::rpc::LatestBlockhash;
use timba_runtime::solana::Keypair;

use super::{Prepared, WalletError};

fn invalid(error: impl std::fmt::Display) -> WalletError {
    WalletError::InvalidGameTransaction(error.to_string())
}

/// A game creation that has the creator's signature and waits for the oracle's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GameTransaction {
    transaction: Transaction,
    lifetime: LatestBlockhash,
}

impl GameTransaction {
    pub fn new(
        creator: &Keypair,
        instructions: &[Instruction],
        lifetime: LatestBlockhash,
    ) -> Result<Self, WalletError> {
        let message = LegacyMessage::compile(&creator.address(), &lifetime.blockhash, instructions).map_err(invalid)?;
        Self::signed(message, lifetime, creator)
    }

    /// The same creation with a new blockhash, for one that provably expired. The oracle has to
    /// sign it again.
    pub fn refreshed(wire: &str, creator: &Keypair, lifetime: LatestBlockhash) -> Result<Self, WalletError> {
        let expired = Transaction::from_base64(wire).map_err(invalid)?;
        let mut message = LegacyMessage::deserialize(&expired.message_bytes).map_err(invalid)?;
        message.recent_blockhash = lifetime.blockhash;
        Self::signed(message, lifetime, creator)
    }

    fn signed(message: LegacyMessage, lifetime: LatestBlockhash, creator: &Keypair) -> Result<Self, WalletError> {
        let mut transaction = Transaction::from_message(&message);
        sign(&mut transaction, &[creator])?;
        Ok(Self { transaction, lifetime })
    }

    /// What the oracle gets.
    pub fn wire(&self) -> String {
        self.transaction.to_base64()
    }

    /// Checks the answer of the oracle, and returns the transaction to save and send.
    pub fn finalize(&self, creator: &Keypair, oracle_signed: &str) -> Result<Prepared, WalletError> {
        let mut transaction = Transaction::from_base64(oracle_signed).map_err(invalid)?;
        if transaction.message_bytes != self.transaction.message_bytes {
            return Err(WalletError::OracleChangedMessage);
        }
        sign(&mut transaction, &[creator])?;
        for (address, signature) in &transaction.signatures {
            let signature = signature.ok_or(WalletError::MissingSigner(*address))?;
            if !verify_signature(address, &transaction.message_bytes, &signature) {
                return Err(invalid(format!("the signature of {address} is wrong")));
            }
        }
        Prepared::new(&transaction, &self.lifetime)
    }
}
