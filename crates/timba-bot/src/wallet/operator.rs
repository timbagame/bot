//! The operator keys of the bot, from protected files.

use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use timba_runtime::env::read_env;
use timba_runtime::info;
use timba_runtime::secrets::read_protected_secret;
use timba_runtime::solana::Keypair;
use zeroize::Zeroizing;

use super::error::WalletError;

const DEFAULT_FILE: &str = "operator-keypair.json";
const LEGACY_FILE: &str = "admin-keypair.json";

/// Where the operator key is, decided when it is first needed: the bot starts without one.
fn operator_path() -> String {
    read_env("OPERATOR_KEYPAIR_PATH").or_else(|| read_env("ADMIN_KEYPAIR_PATH")).unwrap_or_else(|| {
        let file = if Path::new(DEFAULT_FILE).exists() { DEFAULT_FILE } else { LEGACY_FILE };
        file.to_string()
    })
}

fn load(path: &str, label: &str) -> Result<Keypair, WalletError> {
    let failed = |reason: String| WalletError::OperatorKey(format!("{path}: {reason}"));
    let text = Zeroizing::new(read_protected_secret(path, label).map_err(failed)?);
    // The parser's error does not quote the file.
    let bytes: Zeroizing<Vec<u8>> =
        Zeroizing::new(serde_json::from_str(&text).map_err(|_| failed("not a JSON list of bytes".into()))?);
    Keypair::from_bytes(&bytes).map_err(failed)
}

#[derive(Default)]
struct Loaded {
    operator: Option<Arc<Keypair>>,
    oracle: Option<Arc<Keypair>>,
}

/// Keeps a key after its first successful load. A failed load is tried again next time.
#[derive(Default)]
pub(super) struct OperatorKeys(Mutex<Loaded>);

impl OperatorKeys {
    pub fn operator(&self) -> Result<Arc<Keypair>, WalletError> {
        let mut loaded = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(keypair) = &loaded.operator {
            return Ok(keypair.clone());
        }
        let keypair = Arc::new(load(&operator_path(), "Operator keypair")?);
        loaded.operator = Some(keypair.clone());
        Ok(keypair)
    }

    /// The operator that the oracle accepts, which is the bot's own one unless
    /// `ORACLE_OPERATOR_KEYPAIR_PATH` names another.
    pub fn oracle_operator(&self) -> Result<Arc<Keypair>, WalletError> {
        let Some(path) = read_env("ORACLE_OPERATOR_KEYPAIR_PATH") else { return self.operator() };
        let mut loaded = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(keypair) = &loaded.oracle {
            return Ok(keypair.clone());
        }
        let keypair = Arc::new(load(&path, "Oracle operator keypair")?);
        info!("Oracle operator keypair: loaded {}", keypair.address());
        loaded.oracle = Some(keypair.clone());
        Ok(keypair)
    }
}
