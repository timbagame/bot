//! `key_messages` in `transaction-history.sqlite`: the messages that show a private key until the
//! bot deletes them. It has their place, and never the key.
//!
//! The next start deletes what is left after a crash, or after Telegram refused a deletion.

use std::path::Path;

use rusqlite::Connection;

use super::{payments, readable, reader, Db, Layout, Record, Result};
use crate::telegram::MessageRef;

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS key_messages (
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    shown_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, message_id)
);
";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyMessage {
    pub at: MessageRef,
    /// In milliseconds.
    pub shown_at: i64,
}

fn read(row: &Record) -> Result<KeyMessage> {
    let at = MessageRef { chat_id: row.int("chat_id")?, message_id: row.int("message_id")? };
    Ok(KeyMessage { at, shown_at: row.int("shown_at")? })
}

fn upgrade(conn: &Connection) -> Result<()> {
    Ok(conn.execute_batch(TABLES)?)
}

/// The layout of the whole file, which this table shares with [`payments`].
pub(crate) fn layout() -> Layout {
    let mut readers = payments::layout().readers;
    readers.push(reader("key_messages", read));
    let upgrade = |conn: &Connection| {
        (payments::layout().upgrade)(conn)?;
        upgrade(conn)
    };
    Layout { upgrade, readers }
}

pub struct KeyMessages(Db);

impl KeyMessages {
    pub fn open(path: &Path) -> Result<Self> {
        payments::open_synced(path, upgrade).map(Self)
    }

    /// Call it before the message has the key.
    pub fn add(&self, message: &KeyMessage) -> Result<()> {
        let KeyMessage { at, shown_at } = *message;
        let sql = "INSERT OR REPLACE INTO key_messages (chat_id, message_id, shown_at) VALUES (?, ?, ?)";
        self.0.run(sql, (at.chat_id, at.message_id, shown_at))?;
        Ok(())
    }

    /// The message is gone, or it no longer has the key.
    pub fn remove(&self, at: MessageRef) -> Result<()> {
        self.0.run("DELETE FROM key_messages WHERE chat_id = ? AND message_id = ?", (at.chat_id, at.message_id))?;
        Ok(())
    }

    /// Forgets the messages from before this time.
    pub fn forget_old(&self, before: i64) -> Result<()> {
        self.0.run("DELETE FROM key_messages WHERE shown_at < ?", [before])?;
        Ok(())
    }

    pub fn all(&self) -> Result<Vec<KeyMessage>> {
        self.0.rows("key_messages", "SELECT * FROM key_messages ORDER BY shown_at", [], read).map(readable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_known_until_it_is_removed() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("transaction-history.sqlite");
        let message = |message_id, shown_at| KeyMessage { at: MessageRef { chat_id: 7, message_id }, shown_at };
        let store = KeyMessages::open(&path).unwrap();
        for message in [message(1, 30), message(2, 20), message(1, 10)] {
            store.add(&message).unwrap();
        }
        drop(store);
        let store = KeyMessages::open(&path).unwrap();
        assert_eq!(store.all().unwrap(), [message(1, 10), message(2, 20)]);
        store.remove(message(1, 0).at).unwrap();
        assert_eq!(store.all().unwrap(), [message(2, 20)]);
        store.forget_old(20).unwrap();
        assert_eq!(store.all().unwrap(), [message(2, 20)]);
        store.forget_old(21).unwrap();
        assert!(store.all().unwrap().is_empty());
    }
}
