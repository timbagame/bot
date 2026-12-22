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

#[cfg(test)]
mod tests {
    use base64::Engine;
    use proptest::prelude::*;
    use serde_json::Value;
    use timba_protocol::{AccountMeta, Address};

    use super::*;

    fn text<'a>(entry: &'a Value, name: &str) -> &'a str {
        entry[name].as_str().unwrap()
    }

    fn bytes(value: &Value) -> Vec<u8> {
        base64::engine::general_purpose::STANDARD.decode(value.as_str().unwrap()).unwrap()
    }

    fn address(value: &Value) -> Address {
        Address::parse(value.as_str().unwrap()).unwrap()
    }

    /// Written by `fixtures/wallet/generate.ts` with the TypeScript bot, whose bytes the oracle
    /// checks today.
    fn games() -> Vec<(Value, Keypair, GameTransaction)> {
        let fixture: Value =
            serde_json::from_str(include_str!("../../fixtures/wallet/game-transactions.json")).unwrap();
        let read = |entry: &Value| {
            let creator = Keypair::from_seed(&bytes(&entry["creatorSeed"]).try_into().unwrap());
            let instructions: Vec<Instruction> = entry["instructions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|ix| {
                    let meta = |account: &Value| AccountMeta {
                        address: address(&account[0]),
                        signer: account[1].as_bool().unwrap(),
                        writable: account[2].as_bool().unwrap(),
                    };
                    Instruction {
                        program_id: address(&ix["program"]),
                        accounts: ix["accounts"].as_array().unwrap().iter().map(meta).collect(),
                        data: bytes(&ix["data"]),
                    }
                })
                .collect();
            let lifetime = LatestBlockhash {
                blockhash: address(&entry["blockhash"]),
                last_valid_block_height: entry["lastValidBlockHeight"].as_u64().unwrap(),
            };
            let game = GameTransaction::new(&creator, &instructions, lifetime).unwrap();
            (entry.clone(), creator, game)
        };
        fixture["transactions"].as_array().unwrap().iter().map(read).collect()
    }

    #[test]
    fn builds_the_bytes_of_the_typescript_bot() {
        for (entry, creator, game) in games() {
            assert_eq!(game.wire(), text(&entry, "built"));
            let prepared = game.finalize(&creator, text(&entry, "oracleSigned")).unwrap();
            assert_eq!(prepared.wire, text(&entry, "final"));
            assert_eq!(prepared.blockhash, text(&entry, "blockhash"));
            assert_eq!(prepared.last_valid_block_height, entry["lastValidBlockHeight"].as_u64().unwrap());
            let signature = Transaction::from_base64(&prepared.wire).unwrap().signatures[0].1.unwrap();
            assert_eq!(prepared.signature, bs58::encode(signature).into_string());

            let lifetime = LatestBlockhash { blockhash: address(&entry["newBlockhash"]), last_valid_block_height: 9 };
            // Also from the bytes that the oracle signed: the old signatures are gone.
            for wire in ["built", "final"] {
                let refreshed = GameTransaction::refreshed(text(&entry, wire), &creator, lifetime.clone()).unwrap();
                assert_eq!(refreshed.wire(), text(&entry, "refreshed"));
                assert_eq!(refreshed.lifetime, lifetime);
            }
        }
    }

    #[test]
    fn the_oracle_may_only_sign() {
        let games = games();
        let (entry, creator, game) = &games[0];
        let signed = Transaction::from_base64(text(entry, "oracleSigned")).unwrap();
        let finalize = |change: &dyn Fn(&mut Transaction)| {
            let mut transaction = signed.clone();
            change(&mut transaction);
            game.finalize(creator, &transaction.to_base64())
        };
        assert!(finalize(&|_| {}).is_ok());
        for index in 0..signed.message_bytes.len() {
            // Bytes that are no message at all are refused before they are compared.
            let changed = finalize(&|transaction| transaction.message_bytes[index] ^= 1);
            assert!(
                matches!(changed, Err(WalletError::OracleChangedMessage | WalletError::InvalidGameTransaction(_))),
                "byte {index}: {changed:?}"
            );
        }
        let (oracle, _) = signed.signatures[1];
        let unsigned = finalize(&|transaction| transaction.signatures[1].1 = None);
        assert_eq!(unsigned, Err(WalletError::MissingSigner(oracle)));
        let forged = finalize(&|transaction| transaction.signatures[1].1 = Some([9; 64]));
        assert_eq!(forged, Err(invalid(format!("the signature of {oracle} is wrong"))));
        // The creator signs the final bytes again, so a wrong signature of the creator is replaced.
        assert!(finalize(&|transaction| transaction.signatures[0].1 = Some([9; 64])).is_ok());
        assert!(matches!(game.finalize(creator, "not base64!"), Err(WalletError::InvalidGameTransaction(_))));
        assert!(matches!(
            GameTransaction::refreshed("AA==", creator, game.lifetime.clone()),
            Err(WalletError::InvalidGameTransaction(_))
        ));
        let stranger = Keypair::generate();
        assert!(matches!(game.finalize(&stranger, text(entry, "oracleSigned")), Err(WalletError::Message(_))));
    }
    proptest! {
        #[test]
        fn any_answer_of_the_oracle_is_safe(
            noise in proptest::collection::vec(any::<u8>(), 0..300),
            at in any::<prop::sample::Index>(),
            value: u8,
            cut: bool,
        ) {
            let (entry, creator, game) = games().swap_remove(0);
            let mut data = bytes(&entry["oracleSigned"]);
            let at = at.index(data.len());
            if cut { data.truncate(at) } else { data[at] = value }
            for data in [noise, data] {
                let wire = base64::engine::general_purpose::STANDARD.encode(data);
                // Whatever arrives, only the message of this creation can be sent.
                if let Ok(prepared) = game.finalize(&creator, &wire) {
                    prop_assert_eq!(&prepared.wire, text(&entry, "final"));
                }
                let _ = GameTransaction::refreshed(&wire, &creator, game.lifetime.clone());
            }
        }
    }
}
