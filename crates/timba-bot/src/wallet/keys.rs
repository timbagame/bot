//! The keys of the users, derived from one mnemonic.
//!
//! The Telegram ID, as decimal text, is the BIP-39 passphrase. Solana uses the first 32
//! bytes of the seed as its key. EVM uses the BIP-44 path `m/44'/60'/0'/0/0`. A change here
//! would lose every wallet, so `fixtures/wallet/addresses.json` holds addresses that the
//! TypeScript libraries derived.

use std::sync::Arc;
use std::time::Duration;

use alloy_primitives::{keccak256, Address as EvmAddress, Signature, B256};
use bip32::{DerivationPath, XPrv};
use k256::ecdsa::{RecoveryId, Signature as EcdsaSignature, SigningKey, VerifyingKey};
use timba_runtime::solana::Keypair;
use zeroize::Zeroizing;

use super::error::WalletError;
use crate::cache::Cache;
use crate::config::secret;
use crate::telegram::is_shared_account;

const EVM_PATH: &str = "m/44'/60'/0'/0/0";
/// JavaScript represents larger integers inexactly, and Telegram stays far below.
const MAX_EVM_TELEGRAM_ID: u64 = (1 << 53) - 1;
const CACHED_KEYS: usize = 1024;
const CACHE_LIFE: Duration = Duration::from_secs(30 * 60);

/// The phrase that all wallets come from. It never leaves this module, and it is erased from
/// memory on drop.
pub struct Mnemonic(bip39::Mnemonic);

impl Mnemonic {
    /// Reads the file named by `MNEMONIC_FILE`, or `MNEMONIC` for development.
    pub fn load() -> anyhow::Result<Self> {
        let phrase = secret("MNEMONIC", "Wallet mnemonic file")?.map(Zeroizing::new);
        let phrase = phrase
            .ok_or_else(|| anyhow::anyhow!("MNEMONIC_FILE is required (MNEMONIC is supported for development)"))?;
        Self::parse(&phrase)
    }

    pub fn parse(phrase: &str) -> anyhow::Result<Self> {
        // The parser's error can quote a word of the phrase.
        let mnemonic = bip39::Mnemonic::parse_in(bip39::Language::English, phrase).ok();
        // The parser accepts other spacing and case, for which the TypeScript bot would have
        // derived other wallets. It refused such a phrase, and so does this.
        let same = |mnemonic: &bip39::Mnemonic| *Zeroizing::new(mnemonic.to_string()) == phrase;
        mnemonic.filter(same).map(Self).ok_or_else(|| anyhow::anyhow!("Wallet mnemonic is not valid BIP-39"))
    }

    fn seed(&self, telegram_id: u64) -> Zeroizing<[u8; 64]> {
        Zeroizing::new(self.0.to_seed_normalized(&telegram_id.to_string()))
    }

    fn solana_key(&self, telegram_id: u64) -> Keypair {
        let seed = self.seed(telegram_id);
        let mut key = Zeroizing::new([0; 32]);
        key.iter_mut().zip(seed.iter()).for_each(|(key, seed)| *key = *seed);
        Keypair::from_seed(&key)
    }

    fn evm_key(&self, telegram_id: u64) -> Result<EvmSigner, WalletError> {
        // Both fail only for a seed outside the curve order, which nobody has ever found.
        let path: DerivationPath = EVM_PATH.parse().map_err(|_| WalletError::InvalidIdentity)?;
        let key =
            XPrv::derive_from_path(&self.seed(telegram_id)[..], &path).map_err(|_| WalletError::InvalidIdentity)?;
        Ok(EvmSigner::new(key.private_key().clone()))
    }
}

/// The EVM key of one user. It is erased from memory on drop, and it has no `Debug`.
#[derive(Clone)]
pub struct EvmSigner {
    key: SigningKey,
    address: EvmAddress,
}

impl EvmSigner {
    fn new(key: SigningKey) -> Self {
        let address = evm_address(key.verifying_key());
        Self { key, address }
    }

    pub fn address(&self) -> EvmAddress {
        self.address
    }

    /// Signs the hash of a transaction, a message or typed data. The recovery parity is 0 or 1.
    pub fn sign_hash(&self, hash: &B256) -> Signature {
        let (signature, recovery) = self.key.sign_prehash_recoverable(hash.as_slice());
        let (r, s) = signature.split_bytes();
        Signature::from_scalars_and_parity(B256::from_slice(&r), B256::from_slice(&s), recovery.is_y_odd())
    }
}

fn evm_address(key: &VerifyingKey) -> EvmAddress {
    let point = key.to_sec1_point(false);
    // The hash covers the two coordinates, without the byte that marks an uncompressed key.
    EvmAddress::from_word(keccak256(point.as_bytes().get(1..).unwrap_or_default()))
}

/// The wallet that signed this hash.
pub fn evm_signer_of(hash: &B256, signature: &Signature) -> Option<EvmAddress> {
    let (r, s) = (B256::from(signature.r()), B256::from(signature.s()));
    let scalars = EcdsaSignature::from_scalars(r.0, s.0).ok()?;
    let recovery = RecoveryId::new(signature.v(), false);
    VerifyingKey::recover_from_prehash(hash.as_slice(), &scalars, recovery).ok().map(|key| evm_address(&key))
}

pub(super) struct Keys {
    mnemonic: Mnemonic,
    /// A derivation takes about a millisecond, and one update can need several.
    cache: Cache<u64, Arc<Keypair>>,
}

impl Keys {
    pub fn new(mnemonic: Mnemonic) -> Self {
        Self { mnemonic, cache: Cache::new(CACHED_KEYS) }
    }

    pub fn solana(&self, telegram_id: u64) -> Result<Arc<Keypair>, WalletError> {
        // An ID that got lost on the way here must not reach the wallet of "user 0".
        if telegram_id == 0 {
            return Err(WalletError::MissingTelegramId);
        }
        if is_shared_account(telegram_id) {
            return Err(WalletError::SharedAccount);
        }
        if let Some(keypair) = self.cache.get(&telegram_id) {
            return Ok(keypair);
        }
        let keypair = Arc::new(self.mnemonic.solana_key(telegram_id));
        self.cache.put(telegram_id, keypair.clone(), CACHE_LIFE);
        Ok(keypair)
    }

    pub fn evm(&self, telegram_id: u64) -> Result<EvmSigner, WalletError> {
        if telegram_id == 0 || telegram_id > MAX_EVM_TELEGRAM_ID {
            return Err(WalletError::InvalidIdentity);
        }
        if is_shared_account(telegram_id) {
            return Err(WalletError::SharedAccount);
        }
        self.mnemonic.evm_key(telegram_id)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;
    use timba_protocol::Address;
    use timba_runtime::solana::keypair::verify_signature;

    use super::super::testing::{in_child, write_secret, PHRASE};
    use super::*;

    /// Written by `fixtures/wallet/generate.ts` with the TypeScript wallet.
    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../fixtures/wallet/addresses.json")).unwrap()
    }

    fn keys(phrase: &str) -> Keys {
        Keys::new(Mnemonic::parse(phrase).unwrap())
    }

    #[test]
    fn users_keep_the_wallets_of_the_typescript_bot() {
        let fixture = fixture();
        let mut checked = (0, 0);
        for (phrase, wallets) in [("phrase", "wallets"), ("longPhrase", "longPhraseWallets")] {
            let keys = keys(fixture[phrase].as_str().unwrap());
            for wallet in fixture[wallets].as_array().unwrap() {
                let id: u64 = wallet[0].as_str().unwrap().parse().unwrap();
                assert_eq!(keys.solana(id).unwrap().address().to_base58(), wallet[1], "Solana wallet of {id}");
                checked.0 += 1;
                match wallet[2].as_str() {
                    Some(address) => {
                        assert_eq!(keys.evm(id).unwrap().address().to_checksum(None), address, "EVM wallet of {id}");
                        checked.1 += 1;
                    }
                    None => assert!(matches!(keys.evm(id), Err(WalletError::InvalidIdentity)), "{id}"),
                }
            }
        }
        assert!(checked.0 >= 300 && checked.1 >= 280, "{checked:?}");
    }

    #[test]
    fn signatures_are_the_ones_of_the_typescript_libraries() {
        let keys = keys(PHRASE);
        for signed in fixture()["signatures"].as_array().unwrap() {
            let id = signed["id"].as_str().unwrap().parse().unwrap();
            let text = signed["text"].as_str().unwrap().as_bytes();
            let keypair = keys.solana(id).unwrap();
            let signature = keypair.sign(text);
            assert_eq!(bs58::encode(signature).into_string(), signed["solana"]);
            assert!(verify_signature(&keypair.address(), text, &signature));

            let signer = keys.evm(id).unwrap();
            let hash = keccak256(text);
            let signature = signer.sign_hash(&hash);
            assert_eq!(format!("0x{}", hex::encode(signature.as_bytes())), signed["evm"]);
            assert_eq!(evm_signer_of(&hash, &signature), Some(signer.address()));
            assert_ne!(evm_signer_of(&keccak256(hash), &signature), Some(signer.address()));
        }
    }

    #[test]
    fn a_broken_signature_has_no_signer() {
        let zero = Signature::from_scalars_and_parity(B256::ZERO, B256::ZERO, false);
        assert_eq!(evm_signer_of(&B256::ZERO, &zero), None);
    }

    #[test]
    fn a_lost_id_has_no_wallet() {
        let keys = keys(PHRASE);
        assert!(matches!(keys.solana(0), Err(WalletError::MissingTelegramId)));
        assert!(matches!(keys.evm(0), Err(WalletError::InvalidIdentity)));
        assert!(keys.evm(MAX_EVM_TELEGRAM_ID).is_ok());
        assert!(matches!(keys.evm(MAX_EVM_TELEGRAM_ID + 1), Err(WalletError::InvalidIdentity)));
    }

    #[test]
    fn an_account_of_many_people_has_no_wallet() {
        let keys = keys(PHRASE);
        for id in [1_087_968_824, 136_817_688, 777_000] {
            assert!(matches!(keys.solana(id), Err(WalletError::SharedAccount)), "{id}");
            assert!(matches!(keys.evm(id), Err(WalletError::SharedAccount)), "{id}");
            assert!(keys.solana(id + 1).is_ok() && keys.evm(id + 1).is_ok(), "{id}");
        }
    }

    #[test]
    fn refuses_phrases_that_would_give_other_wallets() {
        for phrase in [
            "",
            "abandon",
            &PHRASE.replace("about", "abandon"),
            &PHRASE.to_uppercase(),
            &PHRASE.replace(' ', "  "),
            &format!("{PHRASE} "),
            &PHRASE.replace("about", "secretword"),
        ] {
            let error = Mnemonic::parse(phrase).err().unwrap().to_string();
            assert_eq!(error, "Wallet mnemonic is not valid BIP-39", "the error never quotes the phrase");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_derived_key_is_kept_for_a_while() {
        let keys = keys(PHRASE);
        let first = keys.solana(7).unwrap();
        tokio::time::advance(CACHE_LIFE - Duration::from_secs(1)).await;
        assert!(Arc::ptr_eq(&first, &keys.solana(7).unwrap()));
        tokio::time::advance(Duration::from_secs(1)).await;
        let second = keys.solana(7).unwrap();
        assert!(!Arc::ptr_eq(&first, &second));
        assert_eq!(first.address(), second.address());
        assert_ne!(first.address(), Address([0; 32]));
    }

    #[test]
    fn reads_the_phrase_from_a_protected_file() {
        let dir = tempfile::tempdir().unwrap();
        write_secret(&dir.path().join("phrase"), &format!("{PHRASE}\n"));
        let test = "wallet::keys::tests::reads_the_phrase_from_a_protected_file";
        if in_child(test, dir.path(), &[("MNEMONIC_FILE", "phrase"), ("MNEMONIC", "not this one")]) {
            assert_eq!(Mnemonic::load().unwrap().0.to_string(), PHRASE);
        }
    }

    #[test]
    fn needs_a_phrase() {
        let test = "wallet::keys::tests::needs_a_phrase";
        if in_child(test, tempfile::tempdir().unwrap().path(), &[("MNEMONIC", " ")]) {
            let error = Mnemonic::load().err().unwrap().to_string();
            assert_eq!(error, "MNEMONIC_FILE is required (MNEMONIC is supported for development)");
        }
    }
    #[tokio::test(start_paused = true)]
    async fn a_key_stays_in_memory_for_30_minutes() {
        let keys = keys(PHRASE);
        let first = keys.solana(7).unwrap();
        tokio::time::advance(Duration::from_secs(1_799)).await;
        assert!(Arc::ptr_eq(&first, &keys.solana(7).unwrap()));
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(!Arc::ptr_eq(&first, &keys.solana(7).unwrap()));
    }
}
