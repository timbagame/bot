//! The made-up people, groups and wallets of the scenarios.

use anyhow::{Context, Result};
use bip39::Mnemonic;
use ed25519_dalek::SigningKey;
use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use timba_protocol::Address;

/// The public BIP-39 test vector. Nobody may ever send money to its wallets.
pub const MNEMONIC: &str = "legal winner thank year wave sausage worth useful legal winner thank yellow";

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct User {
    #[serde(skip)]
    pub key: String,
    pub id: i64,
    pub first_name: String,
    pub username: Option<String>,
    /// Amounts in whole coins, as text: `"1.5"`.
    pub sol: Option<String>,
    pub tokens: IndexMap<String, String>,
    /// The user blocked the bot.
    pub blocked: bool,
}

impl User {
    pub fn json(&self) -> Value {
        let mut out = json!({ "id": self.id, "is_bot": false, "first_name": self.first_name, "language_code": "en" });
        if let (Some(username), Some(fields)) = (&self.username, out.as_object_mut()) {
            fields.insert("username".into(), json!(username));
        }
        out
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct Group {
    #[serde(skip)]
    pub key: String,
    pub id: i64,
    pub title: String,
    pub username: Option<String>,
    pub owner: String,
    pub admins: Vec<String>,
    pub members: Vec<String>,
    /// The bot is not in the group any more.
    pub left: bool,
}

impl Group {
    pub fn json(&self) -> Value {
        let mut out = json!({ "id": self.id, "type": "supergroup", "title": self.title });
        if let (Some(username), Some(fields)) = (&self.username, out.as_object_mut()) {
            fields.insert("username".into(), json!(username));
        }
        out
    }
}

#[derive(Debug, Clone, Default)]
pub struct Cast {
    pub users: IndexMap<String, User>,
    pub groups: IndexMap<String, Group>,
}

impl Cast {
    pub fn user(&self, key: &str) -> Result<&User> {
        self.users.get(key).with_context(|| format!("unknown user {key:?}"))
    }

    pub fn user_by_id(&self, id: i64) -> Option<&User> {
        self.users.values().find(|user| user.id == id)
    }

    pub fn group_by_id(&self, id: i64) -> Option<&Group> {
        self.groups.values().find(|group| group.id == id)
    }

    /// Finds a chat by the name of a group, or the private chat of a user.
    pub fn chat(&self, key: &str) -> Result<i64> {
        match self.groups.get(key) {
            Some(group) => Ok(group.id),
            None => Ok(self.user(key)?.id),
        }
    }
}

/// What the wallets of a user come from: the BIP-39 seed with the Telegram id as passphrase.
pub fn wallet_seed(telegram_id: i64) -> Result<[u8; 64]> {
    Ok(Mnemonic::parse(MNEMONIC).context("test mnemonic")?.to_seed(telegram_id.to_string()))
}

/// The custodial wallet of a user on Solana.
pub fn wallet_key(telegram_id: i64) -> Result<SigningKey> {
    let seed = wallet_seed(telegram_id)?;
    let secret: [u8; 32] = seed.get(..32).and_then(|bytes| bytes.try_into().ok()).context("short seed")?;
    Ok(SigningKey::from_bytes(&secret))
}

/// A key that belongs to a role or a place, such as the oracle operator.
pub fn made_up_key(name: &str) -> SigningKey {
    SigningKey::from_bytes(&Sha256::digest(format!("parity key {name}")).into())
}

pub fn address_of(key: &SigningKey) -> Address {
    Address(key.verifying_key().to_bytes())
}
