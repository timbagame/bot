//! Messages in Telegram that do not show yet what they should.

use rusqlite::params;

use super::{Games, Result};
use crate::store::{one, readable, run, Record};
use crate::telegram::MessageRef;

/// A chat that misses the last state of a game.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LateChat {
    pub game_address: String,
    pub chat_id: i64,
    /// Somebody made the game in this chat, which has no message of it yet.
    pub is_new: bool,
    /// The message that asked for a new game.
    pub request: Option<i32>,
    /// The message that a new game replaces.
    pub placeholder: Option<i32>,
}

pub(super) fn read_late_chat(row: &Record) -> Result<LateChat> {
    Ok(LateChat {
        game_address: row.text("game_address")?,
        chat_id: row.int("chat_id")?,
        is_new: row.opt_flag("is_new")? == Some(true),
        request: row.opt_int("request_message_id")?,
        placeholder: row.opt_int("placeholder_message_id")?,
    })
}

pub(super) fn read_creating_message(row: &Record) -> Result<MessageRef> {
    Ok(MessageRef { chat_id: row.int("chat_id")?, message_id: row.int("message_id")? })
}

impl Games {
    /// Remembers that a chat misses the last state of a game. Returns whether that is new.
    pub fn save_late_chat(&self, game_address: &str, chat_id: i64, now: i64) -> Result<bool> {
        let sql = "INSERT OR IGNORE INTO late_game_messages (game_address, chat_id, created_at) VALUES (?, ?, ?)";
        Ok(self.0.run(sql, params![game_address, chat_id, now])? > 0)
    }

    /// The same for all these chats.
    pub fn save_late_chats(&self, game_address: &str, chats: &[i64], now: i64) -> Result<()> {
        let sql = "INSERT OR IGNORE INTO late_game_messages (game_address, chat_id, created_at) VALUES (?, ?, ?)";
        self.0.write(|tx| {
            chats.iter().try_for_each(|chat_id| run(tx, sql, params![game_address, chat_id, now]).map(drop))
        })
    }

    /// Remembers a new game whose chat has no message of it yet.
    pub fn save_late_game(&self, game: &LateChat, now: i64) -> Result<()> {
        let sql = "INSERT OR REPLACE INTO late_game_messages
            (game_address, chat_id, created_at, is_new, request_message_id, placeholder_message_id)
            VALUES (?, ?, ?, ?, ?, ?)";
        let LateChat { game_address, chat_id, is_new, request, placeholder } = game;
        self.0.run(sql, params![game_address, chat_id, now, is_new, request, placeholder])?;
        Ok(())
    }

    /// Takes the messages of all open games for outdated: when a process ends at once, nobody
    /// knows whether they have the last state.
    pub fn save_open_messages(&self, now: i64) -> Result<()> {
        let sql = "INSERT OR IGNORE INTO late_game_messages (game_address, chat_id, created_at)
            SELECT game_address, game_messages.chat_id, ? FROM game_messages JOIN games USING (game_address)
            WHERE status = 'active' AND game_messages.message_id != 0";
        self.0.run(sql, [now])?;
        Ok(())
    }

    /// All chats with a message of this game miss its end from now on.
    pub fn save_late_end(&self, game_address: &str, now: i64) -> Result<()> {
        let sql = "INSERT INTO late_game_messages (game_address, chat_id, created_at)
            SELECT game_address, chat_id, ? FROM game_messages WHERE game_address = ?
            ON CONFLICT DO UPDATE SET created_at = excluded.created_at";
        self.0.run(sql, params![now, game_address])?;
        Ok(())
    }

    /// The chat has the last state of a game. Returns what it missed.
    pub fn forget_late_chat(&self, game_address: &str, chat_id: i64) -> Result<Option<LateChat>> {
        let sql = "DELETE FROM late_game_messages WHERE game_address = ? AND chat_id = ? RETURNING *";
        self.0.write(|tx| one(tx, "late_game_messages", sql, params![game_address, chat_id], read_late_chat))
    }

    /// All that chats miss, chat by chat, with new games first. Forgets what they have missed since
    /// before `oldest`, but no new game.
    pub fn late_chats(&self, oldest: i64) -> Result<Vec<LateChat>> {
        self.0.run("DELETE FROM late_game_messages WHERE created_at < ? AND NOT is_new", [oldest])?;
        let sql = "SELECT * FROM late_game_messages ORDER BY chat_id, is_new DESC, created_at";
        self.0.rows("late_game_messages", sql, [], read_late_chat).map(readable)
    }

    /// Remembers a message that says that a game is on its way, until its creation is saved with
    /// [`Games::prepare_creation`] or the message says something else.
    pub fn save_creating_message(&self, at: MessageRef) -> Result<()> {
        let sql = "INSERT OR IGNORE INTO creating_messages (chat_id, message_id) VALUES (?, ?)";
        self.0.run(sql, params![at.chat_id, at.message_id])?;
        Ok(())
    }

    pub fn forget_creating_message(&self, at: MessageRef) -> Result<()> {
        let sql = "DELETE FROM creating_messages WHERE chat_id = ? AND message_id = ?";
        self.0.run(sql, params![at.chat_id, at.message_id])?;
        Ok(())
    }

    pub fn creating_messages(&self) -> Result<Vec<MessageRef>> {
        let sql = "SELECT * FROM creating_messages";
        self.0.rows("creating_messages", sql, [], read_creating_message).map(readable)
    }
}
