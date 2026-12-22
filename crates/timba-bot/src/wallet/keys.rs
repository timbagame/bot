//! The keys of the users, derived from one mnemonic.
//!
//! The Telegram ID, as decimal text, is the BIP-39 passphrase. Solana uses the first 32
//! bytes of the seed as its key. EVM uses the BIP-44 path `m/44'/60'/0'/0/0`. A change here
//! would lose every wallet, so `tests/fixtures/wallets.json` holds addresses that the
//! TypeScript libraries derived.

use std::sync::Arc;
use std::time::Duration;

use alloy_primitives::{keccak256, Address as EvmAddress, Signature, B256};
use bip32::{DerivationPath, XPrv};
use k256::ecdsa::SigningKey;
use timba_runtime::solana::Keypair;
use zeroize::Zeroizing;

use super::cache::Cache;
use super::error::WalletError;
use crate::config::secret;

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
        let point = key.verifying_key().to_sec1_point(false);
        // The hash covers the two coordinates, without the byte that marks an uncompressed key.
        let hash = keccak256(point.as_bytes().get(1..).unwrap_or_default());
        Self { key, address: EvmAddress::from_word(hash) }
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
        self.mnemonic.evm_key(telegram_id)
    }
}
