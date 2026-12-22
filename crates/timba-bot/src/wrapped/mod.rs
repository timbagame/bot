//! Timba Wrapped: a mini app with a yearly recap that players can share. Its server asks the bot
//! who opened it, and lets the bot prepare the card for sharing.

mod auth;
pub mod launch;
mod share;

use std::collections::BTreeMap;

use serde::Serialize;

pub use share::{identity, prepare_card, MAX_BODY};

/// The public key with which Telegram signs who opened a mini app, for servers that must not know
/// the bot token: <https://core.telegram.org/bots/webapps#validating-data-for-third-party-use>
pub const TELEGRAM_KEY: [u8; 32] = [
    0xe7, 0xbf, 0x03, 0xa2, 0xfa, 0x46, 0x02, 0xaf, 0x45, 0x80, 0x70, 0x3d, 0x88, 0xdd, 0xa5, 0xbb, 0x59, 0xf3, 0x2e,
    0xd8, 0xb0, 0x2a, 0x56, 0xc1, 0x87, 0xfe, 0x7d, 0x34, 0xca, 0xed, 0x24, 0x2d,
];

/// The start of the year of the recap, 2026-01-01 in UTC, in Unix seconds.
pub const YEAR_START: i64 = 1_767_225_600;

/// What the bot knows about a player.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Identity {
    pub wallet: String,
    pub tips: Tips,
    /// The ticker and the decimals of each known mint.
    pub tokens: BTreeMap<String, (String, u8)>,
}

/// Tips of the year up to the requested moment.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Tips {
    pub sent: u64,
    pub received: u64,
}
