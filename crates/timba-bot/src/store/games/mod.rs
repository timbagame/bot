//! `games.sqlite`: games, their players and messages, pending creations and player names.
//!
//! Times are in milliseconds.

mod creations;
mod late;
mod players;
mod schema;
mod stats;
mod tips;

pub use creations::{Claim, CreationState, CreationUpdate, NewCreation, PendingCreation, Replacement};
pub use late::LateChat;
pub use players::{PendingParticipant, PlayerMapping, WrappedContext};
pub use stats::PlayerStats;
pub use tips::{PlayerTip, Side, TipTotal};

use std::path::Path;

use rusqlite::{params, OptionalExtension};
use timba_runtime::env::js_trim;
use timba_runtime::info;

use super::{count, one, readable, reader, run, Amount, Db, Durability, Layout, Record, Result, Rows, StoreError};

/// The `winner_address` of a game that ended without a winner.
pub const CANCELLED: &str = "cancelled";

const KEEP_FINISHED_GAMES_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// After this time a delivery that never reported back may start again.
const STALE_DELIVERY_MS: i64 = 5 * 60_000;

names! {
    pub enum GameStatus {
        Active = "active",
        Completed = "completed",
    }
}

/// A row of `games`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct Game {
    pub game_address: String,
    /// `unknown` when the creator has no Telegram account that the bot knows.
    pub creator_telegram_id: String,
    pub amount: u64,
    pub created_at: i64,
    pub status: GameStatus,
    /// `coinflip` or `giveaway`. Kept as text, so an old row with another type stays visible.
    pub game_type: String,
    /// A wallet address, or [`CANCELLED`].
    pub winner_address: Option<String>,
    pub completed_at: Option<i64>,
    pub message_id: Option<i32>,
    pub chat_id: Option<i64>,
    pub token_mint: Option<String>,
    pub token_ticker: Option<String>,
    pub max_players: Option<u32>,
    pub min_players: Option<u32>,
    pub timeout_seconds: Option<i64>,
    pub expires_at: Option<i64>,
    pub total_amount: Option<u64>,
    /// The part of the pot that the winner did not get. Old rows do not have it.
    pub fee_amount_raw: Option<u64>,
    pub completion_signature: Option<String>,
}

fn read_last_slot(row: &Record) -> Result<(Option<String>, Option<i64>)> {
    Ok((row.opt_text("last_slot")?, row.opt_int("last_slot_timestamp")?))
}

fn read_game(row: &Record) -> Result<Game> {
    Ok(Game {
        game_address: row.text("game_address")?,
        creator_telegram_id: row.text("creator_telegram_id")?,
        amount: row.amount("amount")?,
        created_at: row.int("created_at")?,
        status: row.name("status", GameStatus::parse)?,
        game_type: row.text("game_type")?,
        winner_address: row.opt_text("winner_address")?,
        completed_at: row.opt_int("completed_at")?,
        message_id: row.opt_int("message_id")?,
        chat_id: row.opt_int("chat_id")?,
        token_mint: row.opt_text("token_mint")?,
        token_ticker: row.opt_text("token_ticker")?,
        max_players: row.opt_int("max_players")?,
        min_players: row.opt_int("min_players")?,
        timeout_seconds: row.opt_int("timeout_seconds")?,
        expires_at: row.opt_int("expires_at")?,
        total_amount: row.opt_amount("total_amount")?,
        fee_amount_raw: row.opt_text("fee_amount_raw")?.and_then(|fee| fee.parse().ok()),
        completion_signature: row.opt_text("completion_signature")?,
    })
}

fn read_message(row: &Record) -> Result<GameMessage> {
    Ok(GameMessage { chat_id: row.int("chat_id")?, message_id: row.int("message_id")? })
}

pub(crate) fn layout() -> Layout {
    let readers = vec![
        reader("games", |row| Ok((read_game(row)?, read_last_slot(row)?, row.opt_text("participant_addresses")?))),
        reader("player_mappings", players::read_player),
        reader("game_participants", players::read_participant),
        reader("game_messages", read_message),
        reader("pending_game_creations", creations::read_creation),
        reader("game_challenges", |row| {
            Ok((row.text("challenged_telegram_id")?, row.text("challenged_display_name")?))
        }),
        reader("game_challenge_extra_players", |row| Ok((row.text("telegram_id")?, row.text("display_name")?))),
        reader("username_mappings", |row| row.text("telegram_id")),
        reader("chat_membership_cache", players::read_membership),
        reader("late_game_messages", late::read_late_chat),
        reader("creating_messages", late::read_creating_message),
        reader("wrapped_tips", tips::read_row),
        reader("moved_chats", |row| row.int::<i64>("new_id")),
    ];
    Layout { upgrade: |conn| schema::upgrade(conn, 0), readers }
}

/// A game to save. On a game that exists, `None` keeps the stored value.
#[derive(Debug, Clone, Copy, Default)]
pub struct NewGame<'a> {
    pub game_address: &'a str,
    /// Empty or `unknown` keeps the stored creator.
    pub creator_telegram_id: &'a str,
    pub amount: u64,
    pub game_type: &'a str,
    pub token_mint: Option<&'a str>,
    pub token_ticker: Option<&'a str>,
    pub max_players: Option<u32>,
    pub min_players: Option<u32>,
    pub chat_id: Option<i64>,
    pub timeout_seconds: Option<i64>,
    pub expires_at: Option<i64>,
    pub created_at: i64,
}

/// What the completion transaction showed. `None` keeps the stored value.
#[derive(Debug, Clone, Copy, Default)]
pub struct CompletionFinance<'a> {
    pub fee_amount_raw: Option<&'a str>,
    pub signature: Option<&'a str>,
    pub network_fee_lamports: Option<u64>,
}

/// A player a challenge coinflip names; only they may accept it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize, serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct ChallengedPlayer {
    pub telegram_id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct GameMessage {
    pub chat_id: i64,
    /// Zero while the chat needs a new message, see [`Games::migrate_chat`].
    pub message_id: i32,
}

impl GameMessage {
    pub fn is_lost(&self) -> bool {
        self.message_id == 0
    }
}

/// Whether this caller may send the message of a game to a chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryReservation {
    Acquired,
    AlreadySent(i32),
    InFlight,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct Cleanup {
    pub games_deleted: usize,
    pub participants_deleted: usize,
}

pub struct Games(Db);

impl Games {
    /// Opens the file. `now` dates the rows that an upgrade adds.
    pub fn open(path: &Path, now: i64) -> Result<Self> {
        let db = Db::open(path, Durability::Normal, |conn| schema::upgrade(conn, now))?;
        // Creations and joins are saved before they are sent, so a power cut must not undo them.
        // The file keeps its permissions, so this is not `Durability::Full`.
        db.conn().execute_batch("PRAGMA synchronous = FULL;")?;
        Ok(Self(db))
    }

    pub fn save_game(&self, game: &NewGame) -> Result<()> {
        let filled = |text: Option<&str>| text.filter(|text| !text.is_empty()).map(str::to_string);
        let max_players = game.max_players.filter(|players| *players != 0);
        let min_players = game.min_players.filter(|players| *players != 0);
        let chat_id = game.chat_id.filter(|chat| *chat != 0);
        self.0.run(
            "INSERT INTO games (
                game_address, creator_telegram_id, amount, created_at, game_type, token_mint, token_ticker,
                max_players, min_players, chat_id, timeout_seconds, expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(game_address) DO UPDATE SET
                creator_telegram_id = CASE WHEN excluded.creator_telegram_id IN ('', 'unknown')
                    THEN games.creator_telegram_id ELSE excluded.creator_telegram_id END,
                amount = excluded.amount,
                game_type = excluded.game_type,
                token_mint = COALESCE(excluded.token_mint, games.token_mint),
                token_ticker = COALESCE(excluded.token_ticker, games.token_ticker),
                max_players = COALESCE(excluded.max_players, games.max_players),
                min_players = COALESCE(excluded.min_players, games.min_players),
                chat_id = COALESCE(excluded.chat_id, games.chat_id),
                timeout_seconds = COALESCE(excluded.timeout_seconds, games.timeout_seconds),
                expires_at = COALESCE(excluded.expires_at, games.expires_at)",
            params![
                game.game_address,
                game.creator_telegram_id,
                Amount(game.amount),
                game.created_at,
                game.game_type,
                filled(game.token_mint),
                filled(game.token_ticker),
                max_players,
                min_players,
                chat_id,
                game.timeout_seconds,
                game.expires_at,
            ],
        )?;
        Ok(())
    }

    pub fn game(&self, game_address: &str) -> Result<Option<Game>> {
        self.0.one("games", "SELECT * FROM games WHERE game_address = ?", [game_address], read_game)
    }

    pub fn game_exists(&self, game_address: &str) -> Result<bool> {
        Ok(count(&self.0.conn(), "SELECT EXISTS (SELECT 1 FROM games WHERE game_address = ?)", [game_address])? == 1)
    }

    pub fn all_games(&self) -> Result<Vec<Game>> {
        self.0.rows("games", "SELECT * FROM games", [], read_game).map(readable)
    }

    /// The active games that a player created or joined.
    pub fn active_games(&self, telegram_id: &str) -> Result<Vec<Game>> {
        let sql = "SELECT DISTINCT g.* FROM games g
            LEFT JOIN game_participants gp ON g.game_address = gp.game_address AND gp.status = 'confirmed'
            WHERE g.status = 'active' AND (g.creator_telegram_id = ?1 OR gp.telegram_id = ?1)";
        self.0.rows("games", sql, [telegram_id], read_game).map(readable)
    }

    /// The active games of a chat, the first to expire first.
    pub fn active_games_by_chat(&self, chat_id: i64) -> Result<Vec<Game>> {
        let sql = "SELECT * FROM games WHERE status = 'active' AND chat_id = ?
            ORDER BY expires_at IS NULL, expires_at, created_at";
        self.0.rows("games", sql, [chat_id], read_game).map(readable)
    }

    pub fn count_active_games_by_creator(&self, telegram_id: &str) -> Result<u32> {
        let sql = "SELECT COUNT(*) FROM games WHERE creator_telegram_id = ? AND status = 'active'";
        count(&self.0.conn(), sql, [telegram_id])
    }

    pub fn count_recent_games_by_creator(&self, telegram_id: &str, created_after: i64) -> Result<u32> {
        let sql = "SELECT COUNT(*) FROM games WHERE creator_telegram_id = ? AND created_at >= ?";
        count(&self.0.conn(), sql, params![telegram_id, created_after])
    }

    /// The last completed games that a player created, joined or won.
    pub fn recent_games(&self, telegram_id: &str, limit: u32) -> Result<Vec<Game>> {
        let sql = "SELECT DISTINCT g.* FROM games g
            LEFT JOIN game_participants gp ON g.game_address = gp.game_address AND gp.status = 'confirmed'
            WHERE g.status = 'completed'
            AND (g.creator_telegram_id = ?1 OR g.winner_address = ?2 OR gp.telegram_id = ?1)
            ORDER BY g.completed_at DESC LIMIT ?3";
        let public_key = self.player_public_key(telegram_id)?;
        self.0.rows("games", sql, params![telegram_id, public_key, limit], read_game).map(readable)
    }

    /// Unfinished games that expire until `cutoff`, then those without an expiry. The caller
    /// refunds these games, so it also gets the rows that cannot be read.
    pub fn games_expiring_before(&self, cutoff: i64, limit: u32, exclude: &[String]) -> Result<Rows<Game>> {
        let sql = "SELECT * FROM games
            WHERE status != 'completed' AND (expires_at IS NULL OR expires_at <= ?)
            AND game_address NOT IN (SELECT value FROM json_each(?))
            ORDER BY expires_at IS NULL, expires_at, CASE WHEN expires_at IS NULL THEN created_at END
            LIMIT ?";
        self.0.rows("games", sql, params![cutoff, json_list(exclude), limit], read_game)
    }

    /// `total_pot` is unknown for a cancelled game.
    pub fn complete_game(
        &self,
        game_address: &str,
        winner_address: &str,
        completed_at: i64,
        total_pot: Option<u64>,
    ) -> Result<()> {
        self.0.run(
            "UPDATE games SET winner_address = ?, completed_at = ?, status = 'completed',
                total_amount = COALESCE(?, total_amount) WHERE game_address = ?",
            params![winner_address, completed_at, total_pot.map(Amount), game_address],
        )?;
        Ok(())
    }

    pub fn record_completion_finance(&self, game_address: &str, finance: &CompletionFinance) -> Result<()> {
        let network_fee = finance.network_fee_lamports.map(|fee| fee.to_string());
        self.0.run(
            "UPDATE games SET fee_amount_raw = COALESCE(?, fee_amount_raw),
                completion_signature = COALESCE(?, completion_signature),
                completion_network_fee_lamports = COALESCE(?, completion_network_fee_lamports)
            WHERE game_address = ?",
            params![finance.fee_amount_raw, finance.signature, network_fee, game_address],
        )?;
        Ok(())
    }

    pub fn set_game_chain_timing(&self, game_address: &str, created_at: i64, expires_at: i64) -> Result<()> {
        let sql = "UPDATE games SET created_at = ?, expires_at = ? WHERE game_address = ?";
        self.0.run(sql, params![created_at, expires_at, game_address])?;
        Ok(())
    }

    pub fn set_game_origin_chat(&self, game_address: &str, chat_id: i64) -> Result<()> {
        self.0.run("UPDATE games SET chat_id = ? WHERE game_address = ?", params![chat_id, game_address])?;
        Ok(())
    }

    /// Stores the slot that decides the winner. Returns `false` when a newer one is stored.
    pub fn update_last_slot(&self, game_address: &str, last_slot: &str, timestamp: i64) -> Result<bool> {
        let changed = self.0.run(
            "UPDATE games SET last_slot = ?1, last_slot_timestamp = ?2
            WHERE game_address = ?3 AND (last_slot_timestamp IS NULL OR ?2 > last_slot_timestamp
                OR (?2 = last_slot_timestamp AND (last_slot IS NULL OR last_slot <> ?1)))",
            params![last_slot, timestamp, game_address],
        )?;
        Ok(changed > 0)
    }

    /// The stored slot and its timestamp.
    pub fn last_slot(&self, game_address: &str) -> Result<(Option<String>, Option<i64>)> {
        let sql = "SELECT last_slot, last_slot_timestamp FROM games WHERE game_address = ?";
        Ok(self.0.one("games", sql, [game_address], read_last_slot)?.unwrap_or_default())
    }

    /// Deletes finished games after 30 days, and what belongs to deleted games.
    pub fn clean_up(&self, now: i64) -> Result<Cleanup> {
        let cutoff = now - KEEP_FINISHED_GAMES_MS;
        let result = self.0.write(|tx| {
            let clear = |table: &str, time: &str| {
                let sql = format!(
                    "DELETE FROM {table}
                    WHERE game_address IN (SELECT game_address FROM games WHERE status = 'completed' AND created_at < ?1)
                    OR ({time} < ?1 AND game_address NOT IN (SELECT game_address FROM games))"
                );
                run(tx, &sql, [cutoff])
            };
            let participants_deleted = clear("game_participants", "joined_at")?;
            for table in ["game_challenges", "game_challenge_extra_players", "game_messages", "game_message_deliveries"] {
                clear(table, "created_at")?;
            }
            let games_deleted = run(tx, "DELETE FROM games WHERE status = 'completed' AND created_at < ?", [cutoff])?;
            Ok(Cleanup { games_deleted, participants_deleted })
        })?;
        if result.games_deleted > 0 {
            info!(
                "🧹 Cleaned up {} games and {} participants older than 30 days",
                result.games_deleted, result.participants_deleted
            );
        }
        Ok(result)
    }

    // Challenges

    /// Stores the players a challenge names. A game never changes them, so a second call fails.
    pub fn save_challenge(&self, game_address: &str, players: &[ChallengedPlayer], now: i64) -> Result<()> {
        let Some((first, others)) = players.split_first() else { return Ok(()) };
        let repeated = |(index, player): (usize, &ChallengedPlayer)| {
            players[..index].iter().any(|earlier| earlier.telegram_id == player.telegram_id)
        };
        if players.iter().enumerate().any(repeated) {
            return Err(StoreError::Refused("A challenge names each player once"));
        }
        self.0.write(|tx| {
            run(
                tx,
                "INSERT INTO game_challenges
                    (game_address, challenged_telegram_id, challenged_display_name, created_at) VALUES (?, ?, ?, ?)",
                params![game_address, first.telegram_id, first.display_name, now],
            )?;
            for (player, position) in others.iter().zip(1..) {
                run(
                    tx,
                    "INSERT INTO game_challenge_extra_players
                        (game_address, position, telegram_id, display_name, created_at) VALUES (?, ?, ?, ?, ?)",
                    params![game_address, position, player.telegram_id, player.display_name, now],
                )?;
            }
            Ok(())
        })
    }

    /// The players a challenge coinflip names, in order; none for other games. An unreadable
    /// row is an error, because without it the game would be open to everyone.
    pub fn challenge(&self, game_address: &str) -> Result<Vec<ChallengedPlayer>> {
        let sql = "SELECT challenged_telegram_id AS telegram_id, challenged_display_name AS display_name, 0 AS position
            FROM game_challenges WHERE game_address = ?1
            UNION ALL SELECT telegram_id, display_name, position
            FROM game_challenge_extra_players WHERE game_address = ?1 ORDER BY position";
        let players = self.0.rows("game_challenges", sql, [game_address], |row| {
            Ok(ChallengedPlayer { telegram_id: row.text("telegram_id")?, display_name: row.text("display_name")? })
        })?;
        players.into_iter().collect()
    }

    // Messages

    pub fn messages(&self, game_address: &str) -> Result<Vec<GameMessage>> {
        let sql = "SELECT chat_id, message_id FROM game_messages WHERE game_address = ?";
        self.0.rows("game_messages", sql, [game_address], read_message).map(readable)
    }

    pub fn save_message(&self, game_address: &str, message: GameMessage, now: i64) -> Result<()> {
        self.0.write(|tx| save_message(tx, game_address, message, now))
    }

    /// Lets one caller send the message of a game to a chat.
    pub fn reserve_delivery(&self, game_address: &str, chat_id: i64, now: i64) -> Result<DeliveryReservation> {
        self.0.write(|tx| {
            let key = params![game_address, chat_id];
            let sql = "SELECT message_id FROM game_messages
                WHERE game_address = ? AND chat_id = ? AND message_id != 0";
            if let Some(message_id) = one(tx, "game_messages", sql, key, |row| row.int("message_id"))? {
                return Ok(DeliveryReservation::AlreadySent(message_id));
            }
            let reserved = "SELECT 1 FROM game_message_deliveries
                WHERE game_address = ? AND chat_id = ? AND status = 'reserved' AND updated_at > ?";
            let fresh = params![game_address, chat_id, now - STALE_DELIVERY_MS];
            if tx.prepare_cached(reserved)?.query_row(fresh, |_| Ok(())).optional()?.is_some() {
                return Ok(DeliveryReservation::InFlight);
            }
            run(
                tx,
                "INSERT INTO game_message_deliveries (game_address, chat_id, status, message_id, created_at, updated_at)
                VALUES (?1, ?2, 'reserved', NULL, ?3, ?3)
                ON CONFLICT(game_address, chat_id) DO UPDATE SET
                    status = 'reserved', message_id = NULL, updated_at = excluded.updated_at",
                params![game_address, chat_id, now],
            )?;
            Ok(DeliveryReservation::Acquired)
        })
    }

    pub fn complete_delivery(&self, game_address: &str, message: GameMessage, now: i64) -> Result<()> {
        self.0.write(|tx| {
            save_message(tx, game_address, message, now)?;
            run(
                tx,
                "INSERT INTO game_message_deliveries (game_address, chat_id, status, message_id, created_at, updated_at)
                VALUES (?1, ?2, 'sent', ?3, ?4, ?4)
                ON CONFLICT(game_address, chat_id) DO UPDATE SET
                    status = 'sent', message_id = excluded.message_id, updated_at = excluded.updated_at",
                params![game_address, message.chat_id, message.message_id, now],
            )?;
            Ok(())
        })
    }

    pub fn release_delivery(&self, game_address: &str, chat_id: i64) -> Result<()> {
        self.0.run(
            "DELETE FROM game_message_deliveries WHERE game_address = ? AND chat_id = ? AND status = 'reserved'",
            params![game_address, chat_id],
        )?;
        Ok(())
    }

    /// Lets the sends that a stopped bot left open start again at once.
    pub fn release_deliveries(&self) -> Result<usize> {
        self.0.run("DELETE FROM game_message_deliveries WHERE status = 'reserved'", [])
    }

    /// Whether a chat has the message about the result of a game.
    pub fn has_result(&self, game_address: &str, chat_id: i64) -> Result<bool> {
        let sql = "SELECT EXISTS (SELECT 1 FROM game_message_deliveries
            WHERE game_address = ? AND chat_id = ? AND status = 'finished')";
        Ok(count(&self.0.conn(), sql, params![game_address, chat_id])? == 1)
    }

    /// Remembers that a chat has the message about the result. `card` is the message of the game.
    pub fn save_result(&self, game_address: &str, card: GameMessage, now: i64) -> Result<()> {
        self.0.run(
            "INSERT INTO game_message_deliveries (game_address, chat_id, status, message_id, created_at, updated_at)
            VALUES (?1, ?2, 'finished', ?3, ?4, ?4)
            ON CONFLICT(game_address, chat_id) DO UPDATE SET
                status = 'finished', message_id = excluded.message_id, updated_at = excluded.updated_at",
            params![game_address, card.chat_id, card.message_id, now],
        )?;
        Ok(())
    }

    /// Moves everything of a group to its supergroup. A supergroup numbers its messages anew, so the
    /// old numbers would mean other messages there: each game needs a new message.
    pub fn migrate_chat(&self, old: i64, new: i64, now: i64) -> Result<()> {
        self.0.write(|tx| {
            // A game that has its message in the supergroup keeps it.
            let sql = "DELETE FROM game_messages WHERE chat_id = ? AND game_address IN
                (SELECT game_address FROM game_messages WHERE chat_id = ? AND message_id != 0)";
            run(tx, sql, [old, new])?;
            for sql in [
                "UPDATE game_messages SET message_id = 0 WHERE chat_id = ?",
                "DELETE FROM game_message_deliveries WHERE chat_id = ? AND status != 'finished'",
                "UPDATE pending_game_creations SET reply_to_message_id = NULL, creation_message_id = NULL
                WHERE chat_id = ?",
                "DELETE FROM creating_messages WHERE chat_id = ?",
                "UPDATE late_game_messages SET request_message_id = NULL, placeholder_message_id = NULL
                WHERE chat_id = ?",
            ] {
                run(tx, sql, [old])?;
            }
            move_chat(tx, old, new, now)
        })
    }

    /// The ID that a chat has now, for work that started before the group became a supergroup.
    pub fn current_chat(&self, chat_id: i64) -> Result<i64> {
        let sql = "SELECT new_id FROM moved_chats WHERE old_id = ?";
        Ok(self.0.one("moved_chats", sql, [chat_id], |row| row.int("new_id"))?.unwrap_or(chat_id))
    }

    /// Moves the rows as they are.
    #[cfg(test)]
    pub fn move_chat(&self, old: i64, new: i64, now: i64) -> Result<()> {
        self.0.write(|tx| move_chat(tx, old, new, now))
    }

    // Participants on chain, in ticket order

    pub fn participant_addresses(&self, game_address: &str) -> Result<Vec<String>> {
        participant_addresses(&self.0.conn(), game_address)
    }

    pub fn save_participant_addresses(&self, game_address: &str, addresses: &[String]) -> Result<()> {
        save_participant_addresses(&self.0.conn(), game_address, addresses)
    }

    pub fn record_joined(&self, game_address: &str, player: &str, ticket: usize, tickets: usize) -> Result<()> {
        self.0.write(|tx| {
            let mut addresses = participant_addresses(tx, game_address)?;
            addresses.retain(|address| address != player);
            addresses.insert(ticket.min(addresses.len()), player.to_string());
            addresses.truncate(tickets);
            save_participant_addresses(tx, game_address, &addresses)
        })
    }

    /// The contract fills the free ticket with the last participant: `moved`.
    pub fn record_unjoined(
        &self,
        game_address: &str,
        player: &str,
        ticket: usize,
        tickets: usize,
        moved: Option<&str>,
    ) -> Result<()> {
        self.0.write(|tx| {
            let mut addresses = participant_addresses(tx, game_address)?;
            match (moved.filter(|moved| !moved.is_empty()), addresses.get_mut(ticket)) {
                (Some(moved), Some(address)) => *address = moved.to_string(),
                _ => {
                    if let Some(index) = addresses.iter().position(|address| address == player) {
                        addresses.remove(index);
                    }
                }
            }
            addresses.truncate(tickets);
            save_participant_addresses(tx, game_address, &addresses)
        })
    }
}

fn move_chat(tx: &rusqlite::Connection, old: i64, new: i64, now: i64) -> Result<()> {
    if old == new {
        return Ok(());
    }
    for sql in [
        "UPDATE games SET chat_id = ? WHERE chat_id = ?",
        "UPDATE OR REPLACE game_messages SET chat_id = ? WHERE chat_id = ?",
        "UPDATE OR REPLACE game_message_deliveries SET chat_id = ? WHERE chat_id = ?",
        "UPDATE OR REPLACE late_game_messages SET chat_id = ? WHERE chat_id = ?",
        "UPDATE wrapped_tips SET chat_id = ? WHERE chat_id = ?",
    ] {
        run(tx, sql, [new, old])?;
    }
    // Every old ID leads to the newest one, and no ID leads back to itself.
    run(tx, "DELETE FROM moved_chats WHERE old_id = ?", [new])?;
    run(tx, "UPDATE moved_chats SET new_id = ? WHERE new_id = ?", [new, old])?;
    run(tx, "INSERT OR REPLACE INTO moved_chats (new_id, old_id) VALUES (?, ?)", [new, old])?;
    let sql = "UPDATE pending_game_creations SET chat_id = ?, updated_at = ? WHERE chat_id = ?";
    run(tx, sql, params![new, now, old]).map(drop)
}

fn save_message(tx: &rusqlite::Connection, game_address: &str, message: GameMessage, now: i64) -> Result<()> {
    run(tx, "UPDATE games SET message_id = ? WHERE game_address = ?", params![message.message_id, game_address])?;
    run(
        tx,
        "INSERT OR REPLACE INTO game_messages (game_address, chat_id, message_id, created_at) VALUES (?, ?, ?, ?)",
        params![game_address, message.chat_id, message.message_id, now],
    )?;
    Ok(())
}

fn participant_addresses(conn: &rusqlite::Connection, game_address: &str) -> Result<Vec<String>> {
    let sql = "SELECT participant_addresses FROM games WHERE game_address = ?";
    let stored = one(conn, "games", sql, [game_address], |row| row.opt_text("participant_addresses"))?.flatten();
    let list = stored.and_then(|list| serde_json::from_str::<Vec<serde_json::Value>>(&list).ok()).unwrap_or_default();
    let address = |value: serde_json::Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_string);
    Ok(list.into_iter().filter_map(address).collect())
}

fn save_participant_addresses(conn: &rusqlite::Connection, game_address: &str, addresses: &[String]) -> Result<()> {
    let filled = addresses.iter().filter(|address| !js_trim(address).is_empty());
    let unique: indexmap::IndexSet<&String> = filled.collect();
    let list = json_list(unique);
    run(conn, "UPDATE games SET participant_addresses = ? WHERE game_address = ?", [list.as_str(), game_address])?;
    Ok(())
}

/// A JSON array of texts, for `json_each` and for list columns.
fn json_list<'a>(texts: impl IntoIterator<Item = &'a String>) -> String {
    serde_json::Value::from_iter(texts.into_iter().cloned()).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wallet::testing::child_log;
    use rusqlite::Connection;

    const NOW: i64 = 1_760_000_000_000;
    const DAY: i64 = 24 * 60 * 60 * 1000;

    /// A store, and a second connection that can write what no method writes.
    fn store() -> (Games, Connection, tempfile::TempDir) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("games.sqlite");
        let games = Games::open(&path, NOW).unwrap();
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
        (games, conn, directory)
    }

    fn new_game(game_address: &str, created_at: i64) -> NewGame<'_> {
        NewGame {
            game_address,
            creator_telegram_id: "7",
            amount: 5,
            game_type: "coinflip",
            created_at,
            ..NewGame::default()
        }
    }

    fn creation(game_address: &str) -> NewCreation<'_> {
        NewCreation {
            game_address,
            creator_telegram_id: "7",
            creator_display_name: None,
            amount: 5,
            game_type: "coinflip",
            token_mint: "Mint",
            token_ticker: "AAA",
            max_players: 2,
            min_players: 2,
            chat_id: -100,
            timeout_seconds: 60,
            expires_at: NOW + 60_000,
            is_private: false,
            transaction_signature: "sig",
            transaction_blockhash: "hash",
            last_valid_block_height: 9,
            signed_transaction_base64: "AAEC",
            reply_to_message_id: None,
            creation_message_id: Some(4),
        }
    }

    fn message() -> GameMessage {
        GameMessage { chat_id: -100, message_id: 4 }
    }

    #[test]
    fn clean_up_deletes_old_finished_games_and_all_their_rows() {
        let (games, conn, _directory) = store();
        let old = NOW - 31 * DAY;
        for (address, created_at) in [("done", old), ("open", old), ("new", NOW)] {
            games.save_game(&new_game(address, created_at)).unwrap();
            games.save_participant(address, "7", "key", None, true, created_at).unwrap();
            let players = ["7", "8"].map(|id| ChallengedPlayer { telegram_id: id.into(), display_name: id.into() });
            games.save_challenge(address, &players, created_at).unwrap();
            games.complete_delivery(address, message(), created_at).unwrap();
        }
        // What a failed creation, or the clean-up of an older version, leaves behind.
        games.save_participant("gone", "7", "key", None, true, old).unwrap();
        games.save_participant("coming", "7", "key", None, true, NOW).unwrap();
        for address in ["done", "new"] {
            games.complete_game(address, CANCELLED, NOW, None).unwrap();
        }
        assert_eq!(games.clean_up(NOW).unwrap(), Cleanup { games_deleted: 1, participants_deleted: 2 });
        let left = |table: &str| -> String {
            let sql = format!("SELECT group_concat(DISTINCT game_address) FROM (SELECT * FROM {table} ORDER BY 1)");
            conn.query_row(&sql, [], |row| row.get(0)).unwrap()
        };
        assert_eq!(left("game_participants"), "coming,new,open");
        let tables =
            ["games", "game_challenges", "game_challenge_extra_players", "game_messages", "game_message_deliveries"];
        for table in tables {
            assert_eq!(left(table), "new,open", "{table}");
        }
        assert_eq!(games.clean_up(NOW).unwrap(), Cleanup { games_deleted: 0, participants_deleted: 0 });
        // Exactly 30 days is not old enough.
        assert_eq!(games.clean_up(NOW + 30 * DAY).unwrap().games_deleted, 0);
        assert_eq!(games.clean_up(NOW + 30 * DAY + 1).unwrap().games_deleted, 1);
    }

    #[test]
    fn a_clean_up_logs_only_what_it_deleted() {
        let (games, _conn, directory) = store();
        let test = "store::games::tests::a_clean_up_logs_only_what_it_deleted";
        let Some(log) = child_log(test, directory.path(), &[]) else {
            games.save_game(&new_game("done", NOW - 31 * DAY)).unwrap();
            games.complete_game("done", CANCELLED, NOW, None).unwrap();
            for _ in 0..2 {
                games.clean_up(NOW).unwrap();
            }
            return;
        };
        assert_eq!(log.matches("Cleaned up").count(), 1, "{log}");
        assert!(log.contains("Cleaned up 1 games and 0 participants"), "{log}");
    }

    #[test]
    fn a_challenge_names_each_player_once_and_never_changes() {
        let (games, ..) = store();
        let player = |id: &str| ChallengedPlayer { telegram_id: id.into(), display_name: "x".into() };
        let error = games.save_challenge("game", &[player("7"), player("8"), player("7")], NOW).unwrap_err();
        assert_eq!(error.to_string(), "A challenge names each player once");
        assert_eq!(games.challenge("game").unwrap(), []);
        games.save_challenge("game", &[player("7")], NOW).unwrap();
        assert!(games.save_challenge("game", &[player("8"), player("9")], NOW).is_err());
        assert_eq!(games.challenge("game").unwrap(), [player("7")]);
    }

    #[test]
    fn a_wallet_keeps_its_name_when_a_save_has_none() {
        let (games, ..) = store();
        games.save_player("key", "7", Some("Ana")).unwrap();
        games.save_player("key", "7", None).unwrap();
        assert_eq!(games.player_display_name("7").unwrap().as_deref(), Some("Ana"));
        games.save_player("key", "8", Some(" ")).unwrap();
        assert_eq!(games.player_display_name("8").unwrap(), None, "the name belongs to the other account");
        assert_eq!(games.player_telegram_id("key").unwrap().as_deref(), Some("8"));
        games.save_player("key", " ", Some("Beto")).unwrap();
        assert_eq!(games.players().unwrap().len(), 1);
    }

    #[test]
    fn a_player_without_a_wallet_sees_joined_games() {
        let (games, ..) = store();
        games.save_game(&new_game("game", NOW)).unwrap();
        games.save_participant("game", "8", "key8", None, true, NOW).unwrap();
        games.complete_game("game", "key8", NOW, None).unwrap();
        assert_eq!(games.recent_games("8", 5).unwrap().len(), 1);
        assert_eq!(games.recent_games("9", 5).unwrap(), []);
    }

    #[test]
    fn the_last_participant_moves_to_the_free_ticket() {
        let (games, ..) = store();
        games.save_game(&new_game("game", NOW)).unwrap();
        let addresses = || games.participant_addresses("game").unwrap();
        for (ticket, player) in ["a", "b", "c", "d"].into_iter().enumerate() {
            games.record_joined("game", player, ticket, 4).unwrap();
        }
        games.record_unjoined("game", "b", 1, 3, Some("d")).unwrap();
        assert_eq!(addresses(), ["a", "d", "c"]);
        // Without the moved participant, or with a ticket that is not in the list, only the player goes.
        games.record_unjoined("game", "c", 2, 2, None).unwrap();
        assert_eq!(addresses(), ["a", "d"]);
        games.record_unjoined("game", "a", 2, 1, Some("d")).unwrap();
        assert_eq!(addresses(), ["d"]);
    }

    #[test]
    fn one_creation_exists_for_each_game_and_each_message() {
        let (games, ..) = store();
        let first = NewCreation { reply_to_message_id: Some(1), ..creation("a") };
        games.prepare_creation(&first, NOW).unwrap();
        assert_eq!(games.creation("a").unwrap().unwrap().creation_message_id, Some(4));
        let refused = |creation: &NewCreation| games.prepare_creation(creation, NOW).unwrap_err().to_string();
        assert_eq!(
            refused(&NewCreation { reply_to_message_id: Some(1), ..creation("b") }),
            "Game request already submitted"
        );
        assert_eq!(
            refused(&NewCreation { reply_to_message_id: Some(2), ..creation("a") }),
            "Pending game creation already exists"
        );
        assert!(games.has_creation_request("7", -100, 1).unwrap());
        for (creator, chat_id) in [("8", -100), ("7", -200)] {
            assert!(!games.has_creation_request(creator, chat_id, 1).unwrap());
        }
        assert!(!games.has_creation_request("7", -100, 2).unwrap(), "a refused creation leaves no trace");
        assert_eq!(games.all_creations().unwrap().len(), 1);
    }

    #[test]
    fn a_commit_survives_a_power_cut_and_the_file_keeps_its_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("games.sqlite");
        std::fs::write(&path, "").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
        let games = Games::open(&path, NOW).unwrap();
        let level: i64 = games.0.conn().query_row("PRAGMA synchronous", [], |row| row.get(0)).unwrap();
        assert_eq!(level, 2, "FULL");
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o640);
    }

    #[test]
    fn only_a_failed_creation_frees_its_request() {
        let (games, conn, _directory) = store();
        let mut request = 0;
        for (state, columns, is_free) in [
            ("prepared", "attempts = 0", false),
            ("submitted", "attempts = 0", false),
            ("unknown", "attempts = 0", false),
            ("confirmed", "attempts = 0", false),
            ("delivered", "attempts = 0", false),
            ("failed", "resolved_at = 5", false),
            ("failed", "attempts = 0", true),
        ] {
            request += 1;
            let creation = NewCreation { reply_to_message_id: Some(request), ..creation("a") };
            games.prepare_creation(&creation, NOW).unwrap();
            conn.execute(&format!("UPDATE pending_game_creations SET {columns}, state = ?"), [state]).unwrap();
            for (creator, chat_id, message_id) in [("8", -100, request), ("7", -200, request), ("7", -100, 99)] {
                assert!(!games.forget_refused_request(creator, chat_id, message_id).unwrap());
            }
            assert_eq!(games.forget_refused_request("7", -100, request).unwrap(), is_free, "{state} {columns}");
            assert_eq!(games.has_creation_request("7", -100, request).unwrap(), !is_free, "{state} {columns}");
            assert_eq!(games.creation("a").unwrap().is_none(), is_free, "{state} {columns}");
            games.clear_creation("a").unwrap();
        }
        // The creation is gone, so nobody knows whether there is a game.
        assert!(!games.forget_refused_request("7", -100, 1).unwrap());
        assert!(games.has_creation_request("7", -100, 1).unwrap());
    }

    #[test]
    fn a_lease_ends_at_its_time() {
        let (games, ..) = store();
        games.prepare_creation(&creation("a"), NOW).unwrap();
        let claim = |lease, now| games.claim_submission("a", lease, now + 100, None, now).unwrap();
        assert_eq!(claim("x", NOW), Claim::Acquired);
        assert_eq!(claim("y", NOW + 99), Claim::InFlight(CreationState::Submitted, Some(NOW + 100)));
        assert_eq!(claim("x", NOW + 50), Claim::Acquired, "its own sender may renew it");
        assert_eq!(claim("y", NOW + 150), Claim::Acquired);
        assert!(!games.finish_submission("a", "x", CreationState::Failed, None, NOW).unwrap());
        assert_eq!(games.creation("a").unwrap().unwrap().state, CreationState::Submitted);
    }

    #[test]
    fn recovery_pauses_after_its_time() {
        let (games, ..) = store();
        for (state, limit) in [
            (CreationState::Submitted, Some(15 * 60_000)),
            (CreationState::Confirmed, Some(60 * 60_000)),
            // The chat has to hear about it, however long that takes.
            (CreationState::Failed, None),
        ] {
            games.clear_creation("a").unwrap();
            games.prepare_creation(&creation("a"), NOW).unwrap();
            let update = CreationUpdate {
                from: &[CreationState::Prepared],
                to: state,
                error: None,
                lease_id: None,
                release_lease: false,
                expected_signature: None,
            };
            assert!(games.update_creation("a", &update, NOW).unwrap());
            let paused = |now| {
                games.schedule_recovery("a", "sig", "timeout", now, None, now).unwrap();
                let creation = games.creation("a").unwrap().unwrap();
                (creation.recovery_paused_at, creation.is_out_of_time(now))
            };
            assert_eq!(paused(NOW), (None, false));
            let Some(limit) = limit else {
                assert_eq!(paused(NOW + 900 * DAY), (None, false));
                assert_eq!(games.due_creations(NOW + 900 * DAY, 25).unwrap().len(), 1);
                continue;
            };
            assert_eq!(paused(NOW + limit - 1), (None, false));
            assert_eq!(paused(NOW + limit), (Some(NOW + limit), true));
            assert_eq!(games.due_creations(NOW + limit, 25).unwrap().len(), 0);
        }
    }

    #[test]
    fn one_caller_sends_the_message_of_a_game() {
        let (games, ..) = store();
        let reserve = |chat_id, now| games.reserve_delivery("game", chat_id, now).unwrap();
        assert_eq!(reserve(-100, NOW), DeliveryReservation::Acquired);
        assert_eq!(reserve(-100, NOW), DeliveryReservation::InFlight);
        assert_eq!(reserve(-200, NOW), DeliveryReservation::Acquired, "another chat");
        assert_eq!(reserve(-100, NOW + STALE_DELIVERY_MS - 1), DeliveryReservation::InFlight);
        assert_eq!(reserve(-100, NOW + STALE_DELIVERY_MS), DeliveryReservation::Acquired, "its sender stopped");
        games.complete_delivery("game", message(), NOW).unwrap();
        assert_eq!(reserve(-100, NOW + 9 * STALE_DELIVERY_MS), DeliveryReservation::AlreadySent(4));
        assert_eq!(games.release_deliveries().unwrap(), 1);
        assert_eq!(reserve(-200, NOW), DeliveryReservation::Acquired, "the bot started again");
        assert_eq!(reserve(-100, NOW), DeliveryReservation::AlreadySent(4));
    }

    #[test]
    fn a_chat_gets_a_result_once() {
        let (games, ..) = store();
        let has_result = |chat_id| games.has_result("game", chat_id).unwrap();
        let card = |chat_id| GameMessage { chat_id, message_id: 4 };
        games.complete_delivery("game", card(-100), NOW).unwrap();
        assert!(!has_result(-100));
        games.save_result("game", card(-100), NOW).unwrap();
        games.save_result("game", card(-200), NOW).unwrap();
        assert!(has_result(-100) && has_result(-200) && !has_result(-300));
        assert!(!games.has_result("other", -100).unwrap());
        assert_eq!(games.release_deliveries().unwrap(), 0);
        assert!(has_result(-100));
    }

    #[test]
    fn an_operator_closes_only_what_recovery_cannot_finish() {
        let (games, conn, _directory) = store();
        let resolve = |state| games.resolve_creation("a", state, "checked", "ana", NOW).unwrap();
        let bare = "signed_transaction_base64 = '', transaction_blockhash = NULL, last_valid_block_height = NULL";
        for (state, with_transaction, without) in [
            (CreationState::Prepared, true, true),
            (CreationState::Submitted, true, true),
            (CreationState::Unknown, true, true),
            (CreationState::Confirmed, false, true),
            (CreationState::Delivered, false, false),
            (CreationState::Failed, false, false),
        ] {
            for (columns, expected) in [("attempts = 0", with_transaction), (bare, without)] {
                games.clear_creation("a").unwrap();
                games.prepare_creation(&creation("a"), NOW).unwrap();
                let sql = format!("UPDATE pending_game_creations SET {columns}, state = ?");
                conn.execute(&sql, [state]).unwrap();
                assert_eq!(resolve(state), expected, "{state:?} with {columns}");
                let left = if expected { CreationState::Failed } else { state };
                assert_eq!(games.creation("a").unwrap().unwrap().state, left);
            }
        }
        assert!(!resolve(CreationState::Prepared), "another state than expected");
    }

    #[test]
    fn a_broken_history_stops_a_replacement() {
        let (games, conn, _directory) = store();
        games.prepare_creation(&creation("a"), NOW).unwrap();
        games.claim_submission("a", "x", NOW, None, NOW).unwrap();
        conn.execute_batch("UPDATE pending_game_creations SET replacement_history = '{}'").unwrap();
        let replacement = Replacement {
            signature: "sig2",
            blockhash: "h",
            last_valid_block_height: 1,
            signed_transaction_base64: "",
        };
        let error = games.replace_creation("a", "sig", &replacement, NOW).unwrap_err().to_string();
        assert_eq!(error, "unreadable pending_game_creations.replacement_history: text that is not a JSON list");
    }

    #[test]
    fn an_unreadable_payment_row_reaches_the_caller() {
        let (games, conn, _directory) = store();
        for address in ["a", "b"] {
            games.prepare_creation(&creation(address), NOW).unwrap();
            games.save_game(&new_game(address, NOW)).unwrap();
        }
        conn.execute_batch(
            "UPDATE pending_game_creations SET amount = 1.5 WHERE game_address = 'a';
            UPDATE games SET status = 'odd' WHERE game_address = 'a';",
        )
        .unwrap();
        let due = games.due_creations(NOW, 25).unwrap();
        assert_eq!(due.iter().filter(|row| row.is_ok()).count(), 1);
        let error = due.into_iter().find_map(std::result::Result::err).unwrap().to_string();
        assert_eq!(error, "unreadable pending_game_creations.amount: a number that is not whole");
        assert_eq!(games.creation("a").unwrap_err().to_string(), error);
        assert_eq!(games.claim_submission("a", "x", NOW, None, NOW).unwrap_err().to_string(), error);
        let expiring = games.games_expiring_before(NOW, 25, &[]).unwrap();
        assert_eq!(expiring.iter().filter(|row| row.is_err()).count(), 1);
        assert_eq!(games.game("a").unwrap_err().to_string(), "unreadable games.status: an unknown name");
        // A list for people shows the others.
        assert_eq!(games.all_games().unwrap().len(), 1);
    }

    #[test]
    fn unknown_players_make_a_challenge_unreadable() {
        let (games, conn, _directory) = store();
        conn.execute_batch("INSERT INTO game_challenges VALUES ('a', x'01', 'Ana', 1)").unwrap();
        let error = games.challenge("a").unwrap_err().to_string();
        assert_eq!(error, "unreadable game_challenges.telegram_id: a blob instead of text");
    }

    #[test]
    fn statistics_stay_exact_above_the_range_of_sqlite_sums() {
        let (games, ..) = store();
        games.save_player("key7", "7", None).unwrap();
        for address in ["a", "b", "c"] {
            let huge = NewGame { amount: 1 << 62, token_mint: Some("Mint"), ..new_game(address, NOW) };
            games.save_game(&huge).unwrap();
            games.complete_game(address, if address == "a" { "key7" } else { "key8" }, NOW, None).unwrap();
        }
        let player = games.player_stats("7").unwrap().unwrap();
        assert_eq!((player.total_games, player.games_won, player.win_rate()), (3, 1, 33.3));
        assert_eq!(player.total_volume, 3 << 62);
        // One win of a game with two players, and two losses.
        assert_eq!(player.net()["Mint"], -(1i128 << 62));
        assert_eq!(player.won["Mint"], 1 << 62);
        assert_eq!(player.lost["Mint"], 2 << 62);
        assert_eq!(PlayerStats::default().win_rate(), 0.0);
    }

    #[test]
    fn a_player_with_two_wallets_has_no_wrapped() {
        let (games, conn, _directory) = store();
        assert_eq!(games.wrapped_context("7", 0, NOW).unwrap(), None);
        games.save_player("key", "7", None).unwrap();
        let context = WrappedContext { wallet: "key".into(), tips_sent: 0, tips_received: 0 };
        assert_eq!(games.wrapped_context("7", 0, NOW).unwrap(), Some(context));
        games.save_player("key2", "7", None).unwrap();
        assert_eq!(games.wrapped_context("7", 0, NOW).unwrap(), None);
        conn.execute_batch("DELETE FROM player_mappings; INSERT INTO player_mappings VALUES (x'01', '7', NULL)")
            .unwrap();
        assert!(games.wrapped_context("7", 0, NOW).is_err());
    }

    #[test]
    fn a_supergroup_needs_new_messages() {
        let (games, conn, _directory) = store();
        for address in ["open", "over"] {
            games.save_game(&NewGame { chat_id: Some(-100), ..new_game(address, NOW) }).unwrap();
            games.complete_delivery(address, message(), NOW).unwrap();
        }
        games.save_result("over", message(), NOW).unwrap();
        games.prepare_creation(&creation("new"), NOW).unwrap();
        conn.execute_batch("UPDATE pending_game_creations SET reply_to_message_id = 3, creation_message_id = 5")
            .unwrap();
        games.migrate_chat(-100, -200, NOW + 1).unwrap();
        // Telegram can tell it twice.
        games.complete_delivery("open", GameMessage { chat_id: -200, message_id: 9 }, NOW).unwrap();
        games.migrate_chat(-100, -200, NOW + 2).unwrap();
        // A message can be on its way to the old ID in the meantime.
        for address in ["open", "over"] {
            games.complete_delivery(address, message(), NOW).unwrap();
        }
        games.migrate_chat(-100, -200, NOW + 2).unwrap();
        let messages = |address| games.messages(address).unwrap();
        assert_eq!(messages("open"), [GameMessage { chat_id: -200, message_id: 9 }]);
        assert_eq!(messages("over"), [GameMessage { chat_id: -200, message_id: 0 }]);
        assert!(messages("over")[0].is_lost() && !messages("open")[0].is_lost());
        assert!(games.has_result("over", -200).unwrap() && !games.has_result("open", -200).unwrap());
        assert_eq!(games.reserve_delivery("over", -200, NOW).unwrap(), DeliveryReservation::Acquired);
        assert_eq!(games.game("open").unwrap().unwrap().chat_id, Some(-200));
        let pending = games.creation("new").unwrap().unwrap();
        let place = (pending.chat_id, pending.reply_to_message_id, pending.creation_message_id, pending.updated_at);
        assert_eq!(place, (-200, None, None, NOW + 1));
    }

    #[test]
    fn a_chat_that_moves_again_is_found_with_every_old_id() {
        let (games, ..) = store();
        let now = |ids: [i64; 4]| ids.map(|id| games.current_chat(id).unwrap());
        games.migrate_chat(-1, -2, NOW).unwrap();
        games.migrate_chat(-9, -8, NOW).unwrap();
        games.migrate_chat(-2, -3, NOW).unwrap();
        assert_eq!(now([-1, -2, -3, -9]), [-3, -3, -3, -8]);
        // The last news counts, and no ID leads back to itself.
        games.migrate_chat(-3, -1, NOW).unwrap();
        assert_eq!(now([-1, -2, -3, -9]), [-1, -1, -1, -8]);
        games.migrate_chat(-1, -1, NOW).unwrap();
        assert_eq!(now([-1, -2, -3, -9]), [-1, -1, -1, -8]);
    }

    #[test]
    fn a_late_chat_waits_until_it_has_the_game() {
        let (games, _conn, _directory) = store();
        let late = |oldest| -> Vec<(String, i64)> {
            let late = games.late_chats(oldest).unwrap();
            late.into_iter().map(|late| (late.game_address, late.chat_id)).collect()
        };
        let row = |game: &str, chat_id| (game.to_string(), chat_id);
        assert!(games.save_late_chat("a", -100, NOW + 2).unwrap());
        assert!(games.save_late_chat("b", -100, NOW + 1).unwrap());
        assert!(games.save_late_chat("a", -300, NOW + 3).unwrap());
        assert!(!games.save_late_chat("a", -100, NOW + 9).unwrap(), "the chat waits since the first time");
        assert_eq!(late(NOW + 1), [row("a", -300), row("b", -100), row("a", -100)]);
        assert_eq!(late(NOW + 2), [row("a", -300), row("a", -100)]);
        games.forget_late_chat("a", -300).unwrap();
        assert_eq!(late(0), [row("a", -100)]);
        // The new chat can already miss the same game.
        games.save_late_chat("a", -200, NOW + 5).unwrap();
        games.migrate_chat(-100, -200, NOW + 9).unwrap();
        assert_eq!(late(0), [row("a", -200)]);
    }

    #[test]
    fn a_new_game_waits_for_its_chat_without_a_limit() {
        let (games, _conn, _directory) = store();
        let new = |chat_id| LateChat {
            game_address: "a".into(),
            chat_id,
            is_new: true,
            request: Some(5),
            placeholder: Some(6),
        };
        games.save_late_chats("a", &[-100, -300], NOW).unwrap();
        games.save_late_chats("b", &[-100], NOW - 9).unwrap();
        games.save_late_game(&new(-100), NOW).unwrap();
        assert!(!games.save_late_chat("a", -100, NOW + 1).unwrap());
        let late = games.late_chats(0).unwrap();
        let found: Vec<_> = late.iter().map(|late| (late.game_address.as_str(), late.chat_id, late.is_new)).collect();
        assert_eq!(found, [("a", -300, false), ("a", -100, true), ("b", -100, false)]);
        assert_eq!(games.late_chats(NOW + 900 * DAY).unwrap(), [new(-100)]);
        // The numbers of the messages mean others in a supergroup.
        games.migrate_chat(-100, -200, NOW).unwrap();
        let moved = LateChat { request: None, placeholder: None, ..new(-200) };
        assert_eq!(games.forget_late_chat("a", -200).unwrap(), Some(moved));
        assert_eq!(games.forget_late_chat("a", -200).unwrap(), None);
    }

    #[test]
    fn a_start_takes_the_messages_of_open_games_for_outdated() {
        let (games, conn, _directory) = store();
        for (address, status) in [("open", "active"), ("lost", "active"), ("over", "completed")] {
            games.save_game(&new_game(address, NOW)).unwrap();
            games.complete_delivery(address, message(), NOW).unwrap();
            conn.execute("UPDATE games SET status = ? WHERE game_address = ?", [status, address]).unwrap();
        }
        games.complete_delivery("open", GameMessage { chat_id: -200, message_id: 9 }, NOW).unwrap();
        conn.execute("UPDATE game_messages SET message_id = 0 WHERE game_address = 'lost'", ()).unwrap();
        games.save_late_chat("open", -200, NOW).unwrap();
        games.save_open_messages(NOW + 5).unwrap();
        let late = games.late_chats(0).unwrap();
        let found: Vec<_> = late.iter().map(|late| (late.game_address.as_str(), late.chat_id)).collect();
        assert_eq!(found, [("open", -200), ("open", -100)]);
        assert_eq!(games.late_chats(NOW + 1).unwrap().len(), 1, "one chat waits since earlier");
    }

    #[test]
    fn a_message_without_a_saved_creation_is_known() {
        let (games, _conn, _directory) = store();
        let [first, second, old] = [(-100, 4), (-100, 5), (-300, 4)]
            .map(|(chat_id, message_id)| crate::telegram::MessageRef { chat_id, message_id });
        for at in [first, first, second, old] {
            games.save_creating_message(at).unwrap();
        }
        assert_eq!(games.creating_messages().unwrap().len(), 3);
        // The messages of a group stay in the old chat.
        games.migrate_chat(-300, -200, NOW).unwrap();
        games.prepare_creation(&creation("game"), NOW).unwrap();
        assert_eq!(games.creating_messages().unwrap(), [second], "recovery has the first message now");
        games.forget_creating_message(second).unwrap();
        assert!(games.creating_messages().unwrap().is_empty());
    }

    #[test]
    fn only_the_refused_creation_of_a_request_is_reported_now() {
        let (games, conn, _directory) = store();
        for (address, signature, request) in [("a", "s1", 5), ("b", "s2", 6), ("c", "s3", 7)] {
            let wish = NewCreation {
                transaction_signature: signature,
                reply_to_message_id: Some(request),
                ..creation(address)
            };
            games.prepare_creation(&wish, NOW).unwrap();
        }
        conn.execute_batch(
            "UPDATE pending_game_creations SET next_attempt_at = 99;
             UPDATE pending_game_creations SET state = 'failed' WHERE game_address != 'c'",
        )
        .unwrap();
        for (creator, request, is_refused) in [("7", 5, true), ("7", 7, false), ("8", 6, false)] {
            assert_eq!(games.report_refused_request(creator, -100, request, NOW).unwrap(), is_refused);
        }
        let next = |address| games.creation(address).unwrap().unwrap().next_attempt_at;
        assert_eq!([next("a"), next("b"), next("c")], [NOW, 99, 99]);
    }
}
