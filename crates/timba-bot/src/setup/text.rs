//! What the menus of a game setup say, on every chain.

use timba_protocol::games::GameType;

use super::Options;
use crate::format::duration;

pub fn name(game: GameType) -> &'static str {
    match game {
        GameType::Coinflip => "Coinflip",
        GameType::Giveaway => "Giveaway",
    }
}

/// The headline of the first menu, and its question.
pub fn headline(game: GameType) -> (&'static str, &'static str) {
    match game {
        GameType::Coinflip => ("🪙 <b>Create Coinflip</b>", "Select stake per player:"),
        GameType::Giveaway => ("🎁 <b>Create Giveaway</b>", "Select prize amount:"),
    }
}

/// The question above [`super::players_keyboard`]. `stake` is the amount in HTML.
pub fn players_text(game: GameType, stake: &str) -> String {
    let game = name(game);
    format!("<b>{game} - Choose Maximum Players</b>\n\nAmount: {stake}\n\nSelect the number of players:")
}

/// All choices, above [`super::confirm_keyboard`]. `stake` is the amount in HTML.
pub fn confirm_text(game: GameType, stake: &str, players: u32, options: Options) -> String {
    let (game, timeout, fewest) = (name(game), duration(options.timeout_seconds), options.min_players);
    let visibility = if options.is_private { "Private" } else { "Public" };
    format!(
        "<b>Confirm {game}</b>\n\nAmount: {stake}\nPlayers: <b>{players}</b>\n\n\
         Timeout: <b>{timeout}</b>\nVisibility: <b>{visibility}</b>\nMin players to start: <b>{fewest}/{players}</b>"
    )
}
