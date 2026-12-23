//! What the bot remembers about people and chats: usernames, new chat IDs and Timba Wrapped.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};

use timba_runtime::time::now_ms;
use timba_runtime::{error, warn};

use crate::app::App;
use crate::handlers::evm;
use crate::store::{Keep, Result};
use crate::telegram::{Ctx, TgError};
use crate::wrapped::{Identity, Tips, YEAR_START};

/// The username that this process stored for each user.
#[derive(Default)]
pub struct State(Mutex<HashMap<u64, String>>);

/// Remembers the `@username` of a sender for commands that name them, or forgets the old ones
/// when they have none now.
pub fn remember_username(ctx: &Ctx, user_id: u64, username: Option<&str>) {
    if let Err(error) = store_username(ctx, user_id, username) {
        warn!("Could not store the username of user {user_id}: {error}");
    }
}

fn store_username(ctx: &Ctx, user_id: u64, username: Option<&str>) -> Result<()> {
    let games = &ctx.app.stores.games;
    let mut stored = ctx.app.states.services.people.0.lock().unwrap_or_else(PoisonError::into_inner);
    let id = user_id.to_string();
    let Some(username) = username else {
        stored.remove(&user_id);
        return games.delete_usernames_of(&id);
    };
    let is_stored = stored.get(&user_id).is_some_and(|stored| stored == username);
    // Someone else can have taken the username meanwhile and given it back.
    if is_stored && games.telegram_id_by_username(username)?.as_ref() == Some(&id) {
        return Ok(());
    }
    games.save_username(username, &id, Some(&format!("@{username}")), ctx.received_at)?;
    stored.insert(user_id, username.into());
    Ok(())
}

/// Moves everything stored for a chat to the ID it got when it became a supergroup. Repeating it
/// changes nothing.
pub fn migrate_chat(app: &App, old: i64, new: i64, now: i64, keep: Keep) -> anyhow::Result<()> {
    let stores = &app.stores;
    // Each store is a file of its own, so one that fails does not keep the others from moving.
    let moved = [
        stores.chats.migrate_chat(old, new, keep),
        stores.games.migrate_chat(old, new, now),
        stores.faucets.migrate_chat(old, new),
        evm::migrate_chat(app, old, new, keep),
    ];
    Ok(moved.into_iter().collect::<Result<()>>()?)
}

/// Takes the new ID of a chat from an error, also when the update about that is not here yet or came
/// before the work on this message. The move can be long ago, so the settings of the new ID stay.
pub fn learn_move(app: &App, chat_id: i64, error: &TgError) -> Option<i64> {
    let TgError::Refused { migrate_to_chat_id: Some(new), .. } = error else { return None };
    if let Err(error) = migrate_chat(app, chat_id, *new, now_ms(), Keep::New) {
        error!("Could not move all of chat {chat_id} to {new}: {error:#}");
    }
    Some(*new)
}

/// What the bot knows about a player for Timba Wrapped, with their tips of the year until `cutoff`
/// in Unix seconds. `None` when they have no wallet.
pub fn wrapped_identity(app: &App, user_id: u64, cutoff: i64) -> anyhow::Result<Option<Identity>> {
    let known = app.stores.games.wrapped_context(&user_id.to_string(), YEAR_START * 1000, cutoff * 1000)?;
    Ok(known.map(|known| Identity {
        wallet: known.wallet,
        tips: Tips { sent: known.tips_sent.into(), received: known.tips_received.into() },
        tokens: app
            .tokens
            .known()
            .into_iter()
            .map(|token| (token.mint.to_base58(), (token.ticker, token.decimals)))
            .collect(),
    }))
}

/// Remembers that the Wrapped post goes to this group. `false` when it already went there.
pub fn reserve_wrapped_post(app: &App, group: i64) -> anyhow::Result<bool> {
    Ok(app.stores.games.reserve_wrapped_announcement(group)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::chats::ChatToken;
    use crate::store::payments::Tip;
    use crate::testing::{test_app, TestApp};
    use rusqlite::Connection;

    fn owner(test: &TestApp, username: &str) -> Option<String> {
        test.app.stores.games.telegram_id_by_username(username).unwrap()
    }

    /// Another process, or a broken disk, changes a database.
    fn change(test: &TestApp, database: &str, sql: &str) {
        Connection::open(test.dir.path().join(database)).unwrap().execute_batch(sql).unwrap();
    }

    #[tokio::test]
    async fn a_username_belongs_to_who_used_it_last() {
        let test = test_app();
        let ctx = test.message("hi", true);
        remember_username(&ctx, 7, Some("Ana"));
        assert_eq!(owner(&test, "@ana").as_deref(), Some("7"));
        remember_username(&ctx, 8, Some("ana"));
        assert_eq!(owner(&test, "ana").as_deref(), Some("8"));
        remember_username(&ctx, 7, Some("Ana"));
        assert_eq!(owner(&test, "ana").as_deref(), Some("7"));
        remember_username(&ctx, 7, Some("Paz"));
        assert_eq!((owner(&test, "ana"), owner(&test, "paz").as_deref()), (None, Some("7")));
        remember_username(&ctx, 7, None);
        assert_eq!(owner(&test, "paz"), None);
        remember_username(&ctx, 7, Some("Paz"));
        assert_eq!(owner(&test, "paz").as_deref(), Some("7"));
    }

    #[tokio::test]
    async fn a_username_is_written_once() {
        let test = test_app();
        let ctx = test.message("hi", true);
        let name = || {
            let file = Connection::open(test.dir.path().join("games.sqlite")).unwrap();
            let sql = "SELECT display_name FROM username_mappings WHERE telegram_id = '7'";
            file.query_row(sql, [], |row| row.get::<_, String>(0)).unwrap()
        };
        remember_username(&ctx, 7, Some("Ana"));
        assert_eq!(name(), "@Ana");
        change(&test, "games.sqlite", "UPDATE username_mappings SET display_name = 'untouched'");
        remember_username(&ctx, 7, Some("Ana"));
        assert_eq!(name(), "untouched");
        remember_username(&ctx, 7, Some("ANA"));
        assert_eq!(name(), "@ANA");
        change(&test, "games.sqlite", "DROP TABLE username_mappings");
        remember_username(&ctx, 7, Some("Paz"));
    }

    #[tokio::test]
    async fn a_new_chat_id_moves_everything() {
        let test = test_app();
        let stores = &test.app.stores;
        let token = |chat_id| ChatToken {
            chat_id,
            token_mint: "mint".into(),
            token_ticker: "ABC".into(),
            set_by_telegram_id: "7".into(),
            set_at: 1,
        };
        stores.chats.set_default_token(&token(-100)).unwrap();
        migrate_chat(&test.app, -100, -200, 1, Keep::Old).unwrap();
        assert_eq!(stores.chats.default_token(-200).unwrap(), Some(token(-200)));

        change(&test, "games.sqlite", "DROP TABLE game_messages");
        assert!(migrate_chat(&test.app, -200, -300, 1, Keep::Old).is_err());
        assert_eq!(stores.chats.default_token(-300).unwrap(), Some(token(-300)), "the other stores still move");
    }

    #[tokio::test]
    async fn wrapped_knows_players_with_a_wallet() {
        let test = test_app();
        assert_eq!(wrapped_identity(&test.app, 7, YEAR_START + 10).unwrap(), None);
        let games = &test.app.stores.games;
        games.save_player("wallet", "7", None).unwrap();
        for (signature, from, to, seconds) in
            [("a", 7, 8, 0), ("b", 7, 9, 9), ("c", 8, 7, 9), ("d", 7, 8, 10), ("e", 7, 8, -1)]
        {
            let tip = Tip { from, to, notice: String::new(), details: None };
            games.record_tip(signature, &tip, (YEAR_START + seconds) * 1000).unwrap();
        }
        let identity = wrapped_identity(&test.app, 7, YEAR_START + 10).unwrap().unwrap();
        assert_eq!((identity.wallet.as_str(), identity.tips), ("wallet", Tips { sent: 2, received: 1 }));
        assert_eq!(identity.tokens["So11111111111111111111111111111111111111112"], ("WSOL".to_string(), 9));
        assert!(reserve_wrapped_post(&test.app, -100).unwrap());
        assert!(!reserve_wrapped_post(&test.app, -100).unwrap());
    }
}
