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

    #[cfg(test)]
    pub fn set(&self, keypair: Keypair) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).operator = Some(Arc::new(keypair));
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::super::testing::{in_child, write_secret};
    use super::*;

    fn write_key(path: &Path) -> Keypair {
        let keypair = Keypair::generate();
        write_secret(path, &serde_json::to_string(&keypair.to_bytes().to_vec()).unwrap());
        keypair
    }

    #[test]
    fn a_new_file_name_comes_before_the_old_one() {
        let dir = tempfile::tempdir().unwrap();
        if in_child("wallet::operator::tests::a_new_file_name_comes_before_the_old_one", dir.path(), &[]) {
            let keys = OperatorKeys::default();
            assert!(matches!(keys.operator(), Err(WalletError::OperatorKey(reason)) if reason.contains(LEGACY_FILE)));
            let old = write_key(Path::new(LEGACY_FILE));
            assert_eq!(keys.operator().unwrap().address(), old.address(), "a failed load is tried again");
            let new = write_key(Path::new(DEFAULT_FILE));
            assert_eq!(OperatorKeys::default().operator().unwrap().address(), new.address());
            assert_eq!(keys.operator().unwrap().address(), old.address(), "a loaded key stays");
            assert_eq!(keys.oracle_operator().unwrap().address(), old.address(), "the oracle uses the same key");
        }
    }

    #[test]
    fn the_environment_names_the_files() {
        let dir = tempfile::tempdir().unwrap();
        let test = "wallet::operator::tests::the_environment_names_the_files";
        let variables =
            [("OPERATOR_KEYPAIR_PATH", "a"), ("ADMIN_KEYPAIR_PATH", "b"), ("ORACLE_OPERATOR_KEYPAIR_PATH", "c")];
        if in_child(test, dir.path(), &variables) {
            let (operator, admin, oracle) =
                (write_key(Path::new("a")), write_key(Path::new("b")), write_key(Path::new("c")));
            let keys = OperatorKeys::default();
            assert_eq!(keys.operator().unwrap().address(), operator.address());
            assert_eq!(keys.oracle_operator().unwrap().address(), oracle.address());
            std::fs::remove_file("c").unwrap();
            assert_eq!(keys.oracle_operator().unwrap().address(), oracle.address(), "a loaded key stays");
            std::env::remove_var("OPERATOR_KEYPAIR_PATH");
            assert_eq!(OperatorKeys::default().operator().unwrap().address(), admin.address());
        }
    }

    #[test]
    fn refuses_files_that_are_not_a_protected_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("key.json");
        let load = || load(path.to_str().unwrap(), "Operator keypair").unwrap_err().to_string();
        assert!(load().contains("could not be read"));
        write_key(&path);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load().contains("insecure permissions"));
        write_secret(&path, "[1, 2, 333]");
        assert!(load().ends_with("not a JSON list of bytes"));
        write_secret(&path, "[1, 2, 3]");
        assert!(load().contains("length 64"));
    }
}
