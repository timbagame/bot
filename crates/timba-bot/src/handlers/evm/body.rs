//! What an action is about: the JSON next to it in the database. The TypeScript bot reads and
//! writes the same fields, so that each bot can finish what the other one started.

use alloy_primitives::{Address, Bytes, B256};
use anyhow::Context;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{json, Value};
use timba_protocol::evm::abi::CreateRequest;
use timba_protocol::evm::schema::serialize_checksummed;
use timba_runtime::time::now_ms;

use super::oracle::Invitation;
use super::token::Decimal;

/// The terms of a new game, as the contract takes them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Creation {
    #[serde(serialize_with = "serialize_checksummed")]
    pub creator: Address,
    #[serde(serialize_with = "serialize_checksummed")]
    pub token: Address,
    pub game_type: u8,
    pub amount: Decimal,
    pub min_players: u32,
    pub max_players: u32,
    pub timeout: u32,
    pub is_private: bool,
    pub nonce: Decimal,
    /// In Unix seconds of the chain.
    pub deadline: Decimal,
    /// Hides the random number of the oracle. Zero before the oracle allows the game: then the JSON
    /// does not have it.
    #[serde(skip_serializing_if = "B256::is_zero")]
    pub commitment: B256,
}

impl Creation {
    pub fn request(&self) -> CreateRequest {
        CreateRequest {
            creator: self.creator,
            token: self.token,
            gameType: self.game_type,
            amount: self.amount.0,
            minPlayers: self.min_players,
            maxPlayers: self.max_players,
            timeout: self.timeout,
            isPrivate: self.is_private,
            nonce: self.nonce.0,
            deadline: self.deadline.0,
            commitment: self.commitment,
        }
    }
}

fn checksummed<S: Serializer>(address: &Option<Address>, serializer: S) -> Result<S::Ok, S::Error> {
    address.map(|address| address.to_string()).serialize(serializer)
}

/// Every kind of action has some of these.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Body {
    pub game: Option<B256>,
    /// The token that the user pays with.
    #[serde(serialize_with = "checksummed")]
    pub token: Option<Address>,
    /// The withdrawal is of the coin that also pays the fees.
    pub native: Option<bool>,
    /// The stake of a game, or what is withdrawn.
    pub amount: Option<Decimal>,
    #[serde(serialize_with = "checksummed")]
    pub recipient: Option<Address>,
    pub game_type: Option<u8>,
    pub min_players: Option<u32>,
    pub max_players: Option<u32>,
    pub is_private: Option<bool>,
    pub timeout: Option<u32>,
    pub invitation: Option<Invitation>,
    /// In milliseconds. An action that signs nothing for long ends.
    pub created_at: Option<i64>,
    /// What the oracle allowed, with its signature.
    pub request: Option<Creation>,
    pub signature: Option<Bytes>,
    /// What the contract may take from the wallet after the signed approval.
    pub approval_amount: Option<Decimal>,
    /// The signed transaction only pays the first player back. The game closes after it.
    pub refunding_player: Option<bool>,
    /// The nonce after a transaction that is confirmed and no longer stored. The TypeScript bot
    /// keeps the fields that it does not know.
    pub next_nonce: Option<u64>,
    /// Since when all nodes say that the nonce is used and that there is no receipt, in milliseconds.
    /// A failed action keeps it when nobody knows whether its transaction did land.
    pub replaced_at: Option<i64>,
}

impl Body {
    /// The body of a new action.
    pub fn new() -> Self {
        Self { created_at: Some(now_ms()), ..Self::default() }
    }

    pub fn parse(text: &str) -> anyhow::Result<Self> {
        // The error of the parser can quote the text.
        serde_json::from_str(text).ok().context("the body of an EVM action is unreadable")
    }

    /// The JSON without the fields that this action does not have.
    pub fn json(&self) -> String {
        let body = json!(self);
        let fields = body.as_object().into_iter().flatten().filter(|(_, field)| !field.is_null());
        Value::Object(fields.map(|(name, field)| (name.clone(), field.clone())).collect()).to_string()
    }

    /// Whether the action began, or was confirmed, more than `limit` milliseconds before `now`.
    pub fn is_older(&self, limit: i64, now: i64) -> bool {
        now.saturating_sub(self.created_at.unwrap_or_default()) > limit
    }

    /// Whether the nonce has been used without a receipt for more than `limit` milliseconds before `now`.
    pub fn is_replaced_for(&self, limit: i64, now: i64) -> bool {
        self.replaced_at.is_some_and(|since| now.saturating_sub(since) > limit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_limit_itself_is_not_too_old() {
        let body = Body { created_at: Some(1_000), ..Body::default() };
        assert_eq!([1_000, 1_500, 1_501].map(|now| body.is_older(500, now)), [false, false, true]);
        assert!(Body::default().is_older(500, now_ms()), "nobody knows when it began");
        let body = Body { replaced_at: Some(1_000), ..Body::default() };
        assert_eq!([1_000, 1_500, 1_501].map(|now| body.is_replaced_for(500, now)), [false, false, true]);
        assert!(!Body::default().is_replaced_for(500, now_ms()), "nobody says it");
    }
}
