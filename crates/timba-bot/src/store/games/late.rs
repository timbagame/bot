//! Messages in Telegram that do not show yet what they should.

use rusqlite::params;

use super::{Games, Result};
use crate::store::{readable, Record};
use crate::telegram::MessageRef;

/// A chat that misses the last state of a game.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LateChat {
    pub game_address: String,
    pub chat_id: i64,
}

pub(super) fn read_late_chat(row: &Record) -> Result<LateChat> {
    Ok(LateChat { game_address: row.text("game_address")?, chat_id: row.int("chat_id")? })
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

    pub fn forget_late_chat(&self, game_address: &str, chat_id: i64) -> Result<()> {
        let sql = "DELETE FROM late_game_messages WHERE game_address = ? AND chat_id = ?";
        self.0.run(sql, params![game_address, chat_id])?;
        Ok(())
    }

    /// All that chats miss, chat by chat. Forgets what they have missed since before `oldest`.
    pub fn late_chats(&self, oldest: i64) -> Result<Vec<LateChat>> {
        self.0.run("DELETE FROM late_game_messages WHERE created_at < ?", [oldest])?;
        let sql = "SELECT * FROM late_game_messages ORDER BY chat_id, created_at";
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
