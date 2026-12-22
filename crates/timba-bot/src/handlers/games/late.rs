//! Shows what Telegram did not take the first time: the states of games, and menus that made no
//! game.
//!
//! The database knows which chats miss the last state of a game, so a restart loses nothing.

use std::sync::Arc;

use futures::{stream, StreamExt};
use timba_protocol::Address;
use timba_runtime::time::now_ms;
use timba_runtime::{error, warn, Shutdown};

use super::card::{is_over, Card};
use super::comeback::bring_back;
use super::messages::{edit_current, introduce, is_final, message_in, End, CHATS_AT_ONCE};
use crate::app::App;
use crate::games::{self, parse_address, Stage};
use crate::store::games::LateChat;
use crate::telegram::TgError;

/// After a day, nobody waits for the state of a game any more.
const PATIENCE_MS: i64 = 24 * 60 * 60 * 1000;

/// Remembers whether a chat misses the last state of a game.
pub fn note(app: &App, game: &Address, chat_id: i64, shown: &anyhow::Result<()>) {
    let (games, address) = (&app.stores.games, game.to_base58());
    let saved = match shown {
        Err(error) if !is_final(error) => games.save_late_chat(&address, chat_id, now_ms()).map(|is_new| {
            if is_new {
                warn!("Chat {chat_id} misses the last state of game {address}: {error:#}");
            }
        }),
        shown => {
            if let Err(error) = shown {
                warn!("Chat {chat_id} takes no message of game {address}: {error:#}");
            }
            games.forget_late_chat(&address, chat_id)
        }
    };
    if let Err(error) = saved {
        error!("Could not save whether chat {chat_id} misses a state of game {address}: {error}");
    }
}

/// One round over all that is late. It starts nothing new once the bot stops.
pub async fn catch_up(app: Arc<App>, stop: Shutdown) -> anyhow::Result<()> {
    bring_back(&app, &stop).await;
    let late = app.stores.games.late_chats(now_ms() - PATIENCE_MS)?;
    let show = async |games: &[LateChat]| {
        for late in games {
            if stop.is_triggered() {
                return;
            }
            let Err(error) = show_again(&app, late).await else { continue };
            // The limit counts for the other games of the chat too.
            if error.downcast_ref().is_some_and(TgError::is_rate_limited) {
                return;
            }
        }
    };
    let chats = late.chunk_by(|one, next| one.chat_id == next.chat_id);
    stream::iter(chats).for_each_concurrent(CHATS_AT_ONCE, show).await;
    Ok(())
}

/// Shows the last state of a game in a chat that misses it. The chat gets a message only when it
/// has none.
async fn show_again(app: &Arc<App>, late: &LateChat) -> anyhow::Result<()> {
    let LateChat { game_address, chat_id } = late;
    let view = match parse_address(game_address) {
        Some(game) => games::view(app, &game).await?,
        None => None,
    };
    let Some(view) = view else { return Ok(app.stores.games.forget_late_chat(game_address, *chat_id)?) };
    if is_over(&view) {
        return End::read(app, &view).await.show(app, *chat_id).await;
    }
    if view.stage == Stage::Unknown {
        // Nobody can read the game now, or its end is on its way.
        return Ok(());
    }
    if message_in(app, &view.address, *chat_id)?.is_none() {
        return introduce(app, &view, *chat_id, None).await;
    }
    let version = app.states.games.board.newest_or(view);
    let card = Card::draw(app, &version.game).await;
    edit_current(app, &version, &card, *chat_id).await
}

#[cfg(test)]
mod tests;
