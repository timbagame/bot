//! Players: wallets, names, confirmed and pending participants, chat members and tips.

use std::collections::HashMap;

use rusqlite::params;
use timba_runtime::env::js_trim;

use super::{json_list, Games};
use crate::store::{count, readable, run, Record, Result};

/// Which wallet belongs to which Telegram account.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct PlayerMapping {
    pub public_key: String,
    pub telegram_id: String,
    pub display_name: Option<String>,
}

/// A join whose transaction is not confirmed yet.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct PendingParticipant {
    pub telegram_id: String,
    pub public_key: String,
    pub join_signature: Option<String>,
    pub joined_at: i64,
    pub last_verified_at: Option<i64>,
}

/// What Timba Wrapped needs to know about a player.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct WrappedContext {
    pub wallet: String,
    pub tips_sent: u32,
    pub tips_received: u32,
}

pub(super) fn read_player(row: &Record) -> Result<PlayerMapping> {
    Ok(PlayerMapping {
        public_key: row.text("public_key")?,
        telegram_id: row.text("telegram_id")?,
        display_name: row.opt_text("display_name")?,
    })
}

pub(super) fn read_participant(row: &Record) -> Result<PendingParticipant> {
    Ok(PendingParticipant {
        telegram_id: row.text("telegram_id")?,
        public_key: row.text("public_key")?,
        join_signature: row.opt_text("join_signature")?,
        joined_at: row.int("joined_at")?,
        last_verified_at: row.opt_int("last_verified_at")?,
    })
}

/// A Telegram ID, and whether this account is in the chat.
pub(super) fn read_membership(row: &Record) -> Result<(String, bool)> {
    Ok((row.text("telegram_id")?, row.int::<i64>("is_member")? == 1))
}

fn filled(text: &str) -> Option<&str> {
    Some(js_trim(text)).filter(|text| !text.is_empty())
}

fn username_key(username: &str) -> Option<String> {
    filled(username).map(str::to_lowercase)
}

impl Games {
    // Participants

    /// Stores a join, `confirmed` once the bot saw it on chain. A confirmed participant never
    /// goes back to pending.
    pub fn save_participant(
        &self,
        game_address: &str,
        telegram_id: &str,
        public_key: &str,
        join_signature: Option<&str>,
        confirmed: bool,
        now: i64,
    ) -> Result<()> {
        let status = if confirmed { "confirmed" } else { "pending" };
        self.0.run(
            "INSERT INTO game_participants
                (game_address, telegram_id, public_key, joined_at, status, join_signature, last_verified_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(game_address, telegram_id) DO UPDATE SET
                public_key = excluded.public_key,
                status = CASE WHEN game_participants.status = 'confirmed' THEN 'confirmed' ELSE excluded.status END,
                join_signature = COALESCE(excluded.join_signature, game_participants.join_signature),
                last_verified_at = COALESCE(excluded.last_verified_at, game_participants.last_verified_at)",
            params![game_address, telegram_id, public_key, now, status, join_signature, confirmed.then_some(now)],
        )?;
        Ok(())
    }

    /// The Telegram IDs of the confirmed participants, the first to join first.
    pub fn participants(&self, game_address: &str) -> Result<Vec<String>> {
        self.first_participants(game_address, u32::MAX)
    }

    pub fn first_participants(&self, game_address: &str, limit: u32) -> Result<Vec<String>> {
        let sql = "SELECT telegram_id FROM game_participants
            WHERE game_address = ? AND status = 'confirmed' ORDER BY joined_at LIMIT ?";
        let ids = self.0.rows("game_participants", sql, params![game_address, limit], |row| row.text("telegram_id"));
        ids.map(readable)
    }

    pub fn count_participants(&self, game_address: &str) -> Result<u32> {
        let sql = "SELECT COUNT(*) FROM game_participants WHERE game_address = ? AND status = 'confirmed'";
        count(&self.0.conn(), sql, [game_address])
    }

    pub fn is_participant(&self, game_address: &str, telegram_id: &str) -> Result<bool> {
        let sql = "SELECT EXISTS (SELECT 1 FROM game_participants
            WHERE game_address = ? AND telegram_id = ? AND status = 'confirmed')";
        Ok(count(&self.0.conn(), sql, [game_address, telegram_id])? == 1)
    }

    pub fn pending_participants(&self, game_address: &str) -> Result<Vec<PendingParticipant>> {
        let sql = "SELECT * FROM game_participants WHERE game_address = ? AND status = 'pending' ORDER BY joined_at";
        self.0.rows("game_participants", sql, [game_address], read_participant).map(readable)
    }

    pub fn remove_participant(&self, game_address: &str, telegram_id: &str) -> Result<()> {
        let sql = "DELETE FROM game_participants WHERE game_address = ? AND telegram_id = ?";
        self.0.run(sql, [game_address, telegram_id])?;
        Ok(())
    }

    // Wallets and names

    /// Stores the owner of a wallet. Without a display name, the stored one stays.
    pub fn save_player(&self, public_key: &str, telegram_id: &str, display_name: Option<&str>) -> Result<()> {
        let (Some(public_key), Some(telegram_id)) = (filled(public_key), filled(telegram_id)) else { return Ok(()) };
        // REPLACE makes this the newest row of the player, whose name `display_name` returns.
        self.0.run(
            "INSERT OR REPLACE INTO player_mappings (public_key, telegram_id, display_name) VALUES (?1, ?2, COALESCE(
                ?3, (SELECT display_name FROM player_mappings WHERE public_key = ?1 AND telegram_id = ?2)))",
            params![public_key, telegram_id, display_name.and_then(filled)],
        )?;
        Ok(())
    }

    pub fn players(&self) -> Result<Vec<PlayerMapping>> {
        self.0.rows("player_mappings", "SELECT * FROM player_mappings", [], read_player).map(readable)
    }

    /// The Telegram account of a wallet, also when only a join shows it.
    pub fn player_telegram_id(&self, public_key: &str) -> Result<Option<String>> {
        let Some(public_key) = filled(public_key) else { return Ok(None) };
        let mapped = "SELECT telegram_id FROM player_mappings WHERE public_key = ? AND telegram_id <> ''";
        let owner = self.0.one("player_mappings", mapped, [public_key], |row| row.text("telegram_id"))?;
        if owner.is_some() {
            return Ok(owner);
        }
        let joined = "SELECT telegram_id FROM game_participants WHERE public_key = ?
            ORDER BY CASE status WHEN 'confirmed' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, joined_at DESC LIMIT 1";
        self.0.one("game_participants", joined, [public_key], |row| row.text("telegram_id"))
    }

    pub fn player_public_key(&self, telegram_id: &str) -> Result<Option<String>> {
        let sql = "SELECT public_key FROM player_mappings WHERE telegram_id = ?";
        self.0.one("player_mappings", sql, [telegram_id], |row| row.text("public_key"))
    }

    pub fn player_display_name(&self, telegram_id: &str) -> Result<Option<String>> {
        let sql = "SELECT display_name FROM player_mappings
            WHERE telegram_id = ? AND display_name IS NOT NULL ORDER BY rowid DESC LIMIT 1";
        let name = self.0.one("player_mappings", sql, [telegram_id], |row| row.text("display_name"))?;
        Ok(name.as_deref().and_then(filled).map(str::to_string))
    }

    /// Stores a username that Telegram reported. A player has one username at a time.
    pub fn save_username(&self, username: &str, telegram_id: &str, display_name: Option<&str>, now: i64) -> Result<()> {
        let telegram_id = js_trim(telegram_id);
        let is_id = !telegram_id.is_empty() && telegram_id.bytes().all(|byte| byte.is_ascii_digit());
        let Some(username) = username_key(username).filter(|_| is_id) else { return Ok(()) };
        self.0.write(|tx| {
            let others = "DELETE FROM username_mappings WHERE telegram_id = ? AND normalized_username <> ?";
            run(tx, others, [telegram_id, &username])?;
            run(
                tx,
                "INSERT INTO username_mappings (normalized_username, telegram_id, display_name, updated_at, trusted)
                VALUES (?, ?, ?, ?, 1)
                ON CONFLICT(normalized_username) DO UPDATE SET telegram_id = excluded.telegram_id,
                    display_name = excluded.display_name, updated_at = excluded.updated_at, trusted = 1",
                params![username, telegram_id, display_name.and_then(filled), now],
            )?;
            Ok(())
        })
    }

    /// The account of a username, with or without `@`. Only usernames that Telegram reported
    /// count: anyone can choose a display name that looks like one.
    pub fn telegram_id_by_username(&self, username: &str) -> Result<Option<String>> {
        let username = js_trim(username);
        let Some(key) = username_key(username.strip_prefix('@').unwrap_or(username)) else { return Ok(None) };
        let sql = "SELECT telegram_id FROM username_mappings WHERE normalized_username = ? AND trusted = 1";
        self.0.one("username_mappings", sql, [key], |row| row.text("telegram_id"))
    }

    pub fn delete_usernames_of(&self, telegram_id: &str) -> Result<()> {
        self.0.run("DELETE FROM username_mappings WHERE telegram_id = ?", [telegram_id])?;
        Ok(())
    }

    /// Removes a username that Telegram no longer reports for this account.
    pub fn delete_username(&self, normalized_username: &str, telegram_id: &str) -> Result<()> {
        let sql = "DELETE FROM username_mappings WHERE normalized_username = ? AND telegram_id = ?";
        self.0.run(sql, [normalized_username, telegram_id])?;
        Ok(())
    }

    // Chat members

    pub fn save_memberships(&self, chat_id: i64, members: &[(String, bool)], now: i64) -> Result<()> {
        self.0.write(|tx| {
            for (telegram_id, is_member) in members {
                run(
                    tx,
                    "INSERT OR REPLACE INTO chat_membership_cache (chat_id, telegram_id, is_member, checked_at)
                    VALUES (?, ?, ?, ?)",
                    params![chat_id, telegram_id, is_member, now],
                )?;
            }
            Ok(())
        })
    }

    /// The memberships that were checked since `checked_after`, by Telegram ID.
    pub fn memberships(
        &self,
        chat_id: i64,
        telegram_ids: &[String],
        checked_after: i64,
    ) -> Result<HashMap<String, bool>> {
        let sql = "SELECT telegram_id, is_member FROM chat_membership_cache
            WHERE chat_id = ? AND telegram_id IN (SELECT value FROM json_each(?)) AND checked_at >= ?";
        let params = params![chat_id, json_list(telegram_ids), checked_after];
        let members = self.0.rows("chat_membership_cache", sql, params, read_membership)?;
        Ok(readable(members).into_iter().collect())
    }

    // Timba Wrapped

    /// Whether this call is the first announcement of the 2026 Wrapped in a group.
    pub fn reserve_wrapped_announcement(&self, chat_id: i64) -> Result<bool> {
        let sql = "INSERT OR IGNORE INTO wrapped_announcements (chat_id, year) VALUES (?, 2026)";
        Ok(self.0.run(sql, [chat_id])? == 1)
    }

    /// Stores a confirmed tip once.
    pub fn record_wrapped_tip(&self, signature: &str, sender: &str, recipient: &str, now: i64) -> Result<()> {
        let Some(signature) = filled(signature) else { return Ok(()) };
        self.0.run(
            "INSERT OR IGNORE INTO wrapped_tips (signature, sender, recipient, recorded_at) VALUES (?, ?, ?, ?)",
            params![signature, sender, recipient, now],
        )?;
        Ok(())
    }

    /// `None` when the player has no wallet, or more than one.
    pub fn wrapped_context(&self, telegram_id: &str, start: i64, end: i64) -> Result<Option<WrappedContext>> {
        let sql = "SELECT public_key FROM player_mappings WHERE telegram_id = ? LIMIT 2";
        let wallets = self.0.rows("player_mappings", sql, [telegram_id], |row| row.text("public_key"))?;
        let Ok([wallet]) = <[_; 1]>::try_from(wallets) else { return Ok(None) };
        let tips = |role: &str| {
            let sql =
                format!("SELECT COUNT(*) FROM wrapped_tips WHERE {role} = ? AND recorded_at >= ? AND recorded_at < ?");
            count(&self.0.conn(), &sql, params![telegram_id, start, end])
        };
        Ok(Some(WrappedContext { wallet: wallet?, tips_sent: tips("sender")?, tips_received: tips("recipient")? }))
    }
}
