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
use super::messages::{deliver, edit_current, introduce, is_final, End, CHATS_AT_ONCE};
use super::show::delete_placeholder;
use crate::app::App;
use crate::games::{self, parse_address, Place, Stage};
use crate::store::games::LateChat;
use crate::store::StoreError;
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
            forget(app, &address, chat_id)
        }
    };
    if let Err(error) = saved {
        error!("Could not save whether chat {chat_id} misses a state of game {address}: {error}");
    }
}

/// The chat misses nothing of a game any more. Its first message replaces the one before it.
fn forget(app: &App, game_address: &str, chat_id: i64) -> Result<(), StoreError> {
    if let Some(LateChat { request, placeholder, .. }) = app.stores.games.forget_late_chat(game_address, chat_id)? {
        delete_placeholder(app, &Place { chat_id, request, placeholder });
    }
    Ok(())
}

/// One round over all that is late. A chat gets one message in each round, so that Telegram does not
/// limit it. Nothing new starts once the bot stops.
pub async fn catch_up(app: Arc<App>, stop: Shutdown) -> anyhow::Result<()> {
    bring_back(&app, &stop).await;
    let late = app.stores.games.late_chats(now_ms() - PATIENCE_MS)?;
    let show = async |games: &[LateChat]| {
        for late in games {
            if stop.is_triggered() {
                return;
            }
            let is_enough = match show_again(&app, late).await {
                Ok(is_shown) => is_shown,
                // The limit counts for the other games of the chat too.
                Err(error) => error.downcast_ref().is_some_and(TgError::is_rate_limited),
            };
            if is_enough {
                return;
            }
        }
    };
    let chats = late.chunk_by(|one, next| one.chat_id == next.chat_id);
    stream::iter(chats).for_each_concurrent(CHATS_AT_ONCE, show).await;
    Ok(())
}

/// Shows the last state of a game in a chat that misses it. The chat gets a message only when it
/// has none. Returns `false` when there is nothing to show now.
async fn show_again(app: &Arc<App>, late: &LateChat) -> anyhow::Result<bool> {
    let LateChat { game_address, chat_id, is_new, request, .. } = late;
    let view = match parse_address(game_address) {
        Some(game) => games::view(app, &game).await?,
        None => None,
    };
    let has_message = app.stores.games.messages(game_address)?.iter().any(|message| message.chat_id == *chat_id);
    // Nobody can join a game that is over.
    let Some(view) = view.filter(|view| *is_new || has_message || !is_over(view)) else {
        forget(app, game_address, *chat_id)?;
        return Ok(false);
    };
    if is_over(&view) {
        // Where somebody made the game, the chat sees it also after its end.
        let delivered = if *is_new { deliver(app, &view, *chat_id, *request).await } else { Ok(()) };
        delivered.or_else(|error| if is_final(&error) { Ok(()) } else { Err(error) })?;
        return End::read(app, &view).await.show(app, *chat_id).await.map(|()| true);
    }
    if view.stage == Stage::Unknown || !is_new && view.expires_at <= now_ms() {
        // Nobody can read the game now, or its end is on its way.
        return Ok(false);
    }
    if !has_message {
        return introduce(app, &view, *chat_id, *request).await.map(|()| true);
    }
    let version = app.states.games.board.newest_or(view);
    let card = Card::draw(app, &version.game).await;
    edit_current(app, &version, &card, *chat_id).await.map(|()| true)
}

#[cfg(test)]
mod tests;
