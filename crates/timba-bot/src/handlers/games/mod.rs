//! Coinflips and giveaways on Solana, their setup menus and their lists.

mod board;
mod card;
mod challenge;
mod comeback;
mod command;
mod create;
mod history;
mod join;
mod late;
mod leaderboards;
mod lists;
mod menus;
mod messages;
pub(super) mod names;
mod public;
mod rates;
mod setup;
mod show;
#[cfg(test)]
pub(super) mod testing;
#[cfg(test)]
mod tests;

use std::time::Duration;

use timba_protocol::Address;
use timba_runtime::time::now_ms;

pub use challenge::invites_someone;
pub use command::{coinflip, giveaway, is_amount};
pub use history::{my_games, refresh_games, show_games_tab};
pub use join::{join, refresh};
pub use late::catch_up;
pub use leaderboards::{globalboard, leaderboard};
pub use lists::{active, show_active_page};
pub use public::{public, show_public_page};
pub use setup::{expects_reply, press as setup_press, reply as setup_reply};
pub use show::show;

use crate::app::App;
use crate::cache::Cache;
use crate::limits::RateLimiter;
use crate::telegram::order::Sequencer;
use crate::telegram::timed::Timed;
use crate::telegram::{EditQueue, MessageRef};
use board::Board;
use comeback::Comebacks;
use setup::Setup;

pub struct State {
    board: Board,
    /// The edits of the message of a game in a chat.
    edits: EditQueue<(Address, i64)>,
    /// The turns to send the message of a game to a chat, or to edit it. Unlike in `edits`, a newer
    /// one does not replace those that wait.
    sends: Sequencer,
    /// The people whose name the bot asked for.
    asked_names: Timed<u64, ()>,
    /// The messages about new players in each chat.
    join_notices: RateLimiter<i64>,
    /// The open menus for new games.
    setups: Timed<MessageRef, Setup>,
    comebacks: Comebacks,
    /// The chats that Telegram limits now.
    limited: Cache<i64, ()>,
    /// Who just joined a game.
    joined: Cache<(Address, u64), ()>,
}

/// More than the people who join within a few seconds.
const JOINED: usize = 1_000;
/// More than the chats that Telegram limits at the same time.
const LIMITED: usize = 1_000;

impl Default for State {
    fn default() -> Self {
        Self {
            board: Board::default(),
            edits: EditQueue::default(),
            sends: Sequencer::default(),
            asked_names: Timed::default(),
            join_notices: RateLimiter::new(Duration::from_secs(60)),
            setups: Timed::default(),
            comebacks: Comebacks::default(),
            limited: Cache::new(LIMITED),
            joined: Cache::new(JOINED),
        }
    }
}

/// Lets the bot send again what it did not finish before it stopped.
pub fn start(app: &App) -> anyhow::Result<()> {
    app.stores.games.release_deliveries()?;
    app.stores.games.save_open_messages(now_ms())?;
    for at in app.stores.games.creating_messages()? {
        app.states.games.comebacks.insert(at, None);
    }
    Ok(())
}

/// The most players that a game can have.
pub fn player_limit(app: &App) -> u32 {
    app.games.program.max_players()
}
