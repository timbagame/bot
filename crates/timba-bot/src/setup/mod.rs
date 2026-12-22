//! Choosing the options of a new game with buttons.

mod button;
mod keyboard;
mod text;

pub use button::{Action, Press, Step};
pub use keyboard::{amount_choice, amount_keyboard, amount_menu, confirm_keyboard, players_keyboard, stakes, Stake};
pub use text::{confirm_text, headline, name, players_text};

use timba_protocol::games::GameType;

use crate::store::chats::{GameSettings, Privacy};

pub const MIN_TIMEOUT: i64 = 5 * 60;
pub const MAX_TIMEOUT: i64 = 24 * 60 * 60;
pub const DEFAULT_TIMEOUT: i64 = 60 * 60;

/// The fewest players a game can have.
pub fn min_players(game: GameType) -> u32 {
    match game {
        GameType::Coinflip => 2,
        GameType::Giveaway => 1,
    }
}

/// The nearest allowed number of players. `limit` is the highest.
pub fn clamp_players(game: GameType, players: i64, limit: u32) -> u32 {
    let lowest = min_players(game);
    let players = players.clamp(0, u32::MAX.into()) as u32;
    players.clamp(lowest, limit.max(lowest))
}

/// The nearest allowed time until an open game expires, in seconds.
pub fn clamp_timeout(seconds: i64) -> i64 {
    seconds.clamp(MIN_TIMEOUT, MAX_TIMEOUT)
}

/// The highest number of players of a game for which nobody chose one.
pub fn default_players(game: GameType, chat: Option<&GameSettings>, limit: u32) -> u32 {
    let (chosen, default) = match game {
        GameType::Coinflip => (chat.and_then(|chat| chat.coinflip_max_players), 2),
        GameType::Giveaway => (chat.and_then(|chat| chat.giveaway_max_players), 10),
    };
    clamp_players(game, chosen.unwrap_or(default).into(), limit)
}

pub fn default_timeout(chat: Option<&GameSettings>) -> i64 {
    clamp_timeout(chat.and_then(|chat| chat.timeout_seconds).unwrap_or(DEFAULT_TIMEOUT))
}

/// Without a choice of the chat, coinflips are public and giveaways are private.
pub fn is_private(game: GameType, chat: Option<&GameSettings>) -> bool {
    let privacy = chat.and_then(|chat| match game {
        GameType::Coinflip => chat.coinflip_default_privacy,
        GameType::Giveaway => chat.giveaway_default_privacy,
    });
    match privacy {
        Some(privacy) => privacy == Privacy::Private,
        None => game == GameType::Giveaway,
    }
}

/// What the creator chose so far. `None` means the default.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Choices {
    pub timeout_seconds: Option<i64>,
    pub min_players: Option<u32>,
    pub is_private: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Options {
    pub timeout_seconds: i64,
    /// Players that must join before the game can start.
    pub min_players: u32,
    pub is_private: bool,
}

impl Options {
    /// `players` is the highest number of players of the game.
    pub fn new(game: GameType, players: u32, choices: Choices, chat: Option<&GameSettings>) -> Self {
        Self {
            timeout_seconds: choices.timeout_seconds.map_or_else(|| default_timeout(chat), clamp_timeout),
            min_players: clamp_players(game, choices.min_players.unwrap_or(0).into(), players),
            is_private: choices.is_private.unwrap_or_else(|| is_private(game, chat)),
        }
    }
}

#[cfg(test)]
mod tests;
