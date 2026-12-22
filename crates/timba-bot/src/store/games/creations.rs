//! Game creations between the prepared transaction and the delivered game message.
//!
//! A row exists before the first broadcast, so a restart can find out what happened to the
//! money. The state changes compare the state, the lease and the signature that the caller
//! saw: a sender with an old view changes nothing.

use rusqlite::{params, Connection};
use serde_json::json;
use timba_runtime::env::js_trim;

use super::Games;
use crate::store::{clip, one, readable, run, Amount, Record, Result, Rows, StoreError};

/// Automatic recovery stops this long after it started, before and after the game is on chain. It
/// tells a chat about a failure without a limit, because that waits only for Telegram.
const RECOVERY_MS: i64 = 15 * 60_000;
const DELIVERY_RECOVERY_MS: i64 = 60 * 60_000;

/// No other sender holds the lease. Binds the time.
const LEASE_FREE: &str = "((submission_lease_id IS NULL AND submission_lease_expires_at IS NULL)
    OR submission_lease_expires_at <= ?)";

names! {
    pub enum CreationState {
        /// Signed and saved, and never sent.
        Prepared = "prepared",
        /// Sent, or about to be sent.
        Submitted = "submitted",
        /// Sent with an unclear result.
        Unknown = "unknown",
        /// On chain.
        Confirmed = "confirmed",
        /// On chain, and the chat has the game message.
        Delivered = "delivered",
        Failed = "failed",
    }
}

impl CreationState {
    /// Whether the transaction may still be sent.
    pub fn is_open(self) -> bool {
        matches!(self, Self::Prepared | Self::Submitted | Self::Unknown)
    }
}

/// A row of `pending_game_creations`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct PendingCreation {
    pub game_address: String,
    pub creator_telegram_id: String,
    pub creator_display_name: Option<String>,
    pub amount: u64,
    pub game_type: String,
    pub token_mint: String,
    pub token_ticker: String,
    pub max_players: u32,
    pub min_players: u32,
    pub chat_id: i64,
    pub timeout_seconds: i64,
    pub expires_at: i64,
    pub transaction_signature: String,
    pub state: CreationState,
    pub is_private: Option<bool>,
    pub transaction_blockhash: Option<String>,
    pub transaction_prepared_at: Option<i64>,
    /// JSON of the chain scan that recovery continues.
    pub recovery_checkpoint: Option<String>,
    pub delivery_recovery_started_at: Option<i64>,
    pub recovery_started_at: Option<i64>,
    pub recovery_retry_not_before: Option<i64>,
    pub recovery_paused_at: Option<i64>,
    pub last_valid_block_height: Option<u64>,
    pub signed_transaction_base64: Option<String>,
    pub reply_to_message_id: Option<i32>,
    /// The "creating the game" message that becomes the game message.
    pub creation_message_id: Option<i32>,
    pub replacement_count: u32,
    pub replacement_history: Option<String>,
    pub on_chain_created_at: Option<i64>,
    pub submission_lease_id: Option<String>,
    pub submission_lease_expires_at: Option<i64>,
    pub resolution_reason: Option<String>,
    pub resolved_by: Option<String>,
    pub resolved_at: Option<i64>,
    pub attempts: u32,
    pub last_error: Option<String>,
    pub next_attempt_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

pub(super) fn read_creation(row: &Record) -> Result<PendingCreation> {
    Ok(PendingCreation {
        game_address: row.text("game_address")?,
        creator_telegram_id: row.text("creator_telegram_id")?,
        creator_display_name: row.opt_text("creator_display_name")?,
        amount: row.amount("amount")?,
        game_type: row.text("game_type")?,
        token_mint: row.text("token_mint")?,
        token_ticker: row.text("token_ticker")?,
        max_players: row.int("max_players")?,
        min_players: row.int("min_players")?,
        chat_id: row.int("chat_id")?,
        timeout_seconds: row.int("timeout_seconds")?,
        expires_at: row.int("expires_at")?,
        transaction_signature: row.text("transaction_signature")?,
        state: row.name("state", CreationState::parse)?,
        is_private: row.opt_flag("is_private")?,
        transaction_blockhash: row.opt_text("transaction_blockhash")?,
        transaction_prepared_at: row.opt_int("transaction_prepared_at")?,
        recovery_checkpoint: row.opt_text("recovery_checkpoint")?,
        delivery_recovery_started_at: row.opt_int("delivery_recovery_started_at")?,
        recovery_started_at: row.opt_int("recovery_started_at")?,
        recovery_retry_not_before: row.opt_int("recovery_retry_not_before")?,
        recovery_paused_at: row.opt_int("recovery_paused_at")?,
        last_valid_block_height: row.opt_int("last_valid_block_height")?,
        signed_transaction_base64: row.opt_text("signed_transaction_base64")?,
        reply_to_message_id: row.opt_int("reply_to_message_id")?,
        creation_message_id: row.opt_int("creation_message_id")?,
        replacement_count: row.int("replacement_count")?,
        replacement_history: row.opt_text("replacement_history")?,
        on_chain_created_at: row.opt_int("on_chain_created_at")?,
        submission_lease_id: row.opt_text("submission_lease_id")?,
        submission_lease_expires_at: row.opt_int("submission_lease_expires_at")?,
        resolution_reason: row.opt_text("resolution_reason")?,
        resolved_by: row.opt_text("resolved_by")?,
        resolved_at: row.opt_int("resolved_at")?,
        attempts: row.int("attempts")?,
        last_error: row.opt_text("last_error")?,
        next_attempt_at: row.int("next_attempt_at")?,
        created_at: row.int("created_at")?,
        updated_at: row.int("updated_at")?,
    })
}

impl PendingCreation {
    /// Whether the time of the automatic recovery is over. A new start does not renew it.
    pub fn is_out_of_time(&self, now: i64) -> bool {
        let (started, limit) = match self.state {
            CreationState::Failed => return false,
            CreationState::Confirmed | CreationState::Delivered => {
                (self.delivery_recovery_started_at, DELIVERY_RECOVERY_MS)
            }
            _ => (self.recovery_started_at, RECOVERY_MS),
        };
        started.is_some_and(|started| now - started >= limit)
    }

    fn has_other_lease(&self, lease_id: &str, now: i64) -> bool {
        let held = self.submission_lease_id.as_deref().is_some_and(|holder| holder != lease_id);
        held && self.submission_lease_expires_at.is_none_or(|expiry| expiry > now)
    }
}

/// A signed creation transaction that was not sent yet.
#[derive(Debug, Clone, Copy)]
pub struct NewCreation<'a> {
    pub game_address: &'a str,
    pub creator_telegram_id: &'a str,
    pub creator_display_name: Option<&'a str>,
    pub amount: u64,
    pub game_type: &'a str,
    pub token_mint: &'a str,
    pub token_ticker: &'a str,
    pub max_players: u32,
    pub min_players: u32,
    pub chat_id: i64,
    pub timeout_seconds: i64,
    pub expires_at: i64,
    pub is_private: bool,
    pub transaction_signature: &'a str,
    pub transaction_blockhash: &'a str,
    pub last_valid_block_height: u64,
    pub signed_transaction_base64: &'a str,
    /// The message that asked for the game. One message creates one game.
    pub reply_to_message_id: Option<i32>,
    pub creation_message_id: Option<i32>,
}

/// The answer to [`Games::claim_submission`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Claim {
    Acquired,
    NotFound,
    /// Another sender holds the lease, until this time when it is known.
    InFlight(CreationState, Option<i64>),
    /// The state does not allow another broadcast.
    Terminal(CreationState),
    /// Another transaction replaced the expected one.
    Replaced(CreationState),
}

/// A state change that applies only while the row is as the caller saw it.
#[derive(Debug, Clone, Copy)]
pub struct CreationUpdate<'a> {
    pub from: &'a [CreationState],
    pub to: CreationState,
    pub error: Option<&'a str>,
    /// The caller's lease. Without one, the row must be free.
    pub lease_id: Option<&'a str>,
    pub release_lease: bool,
    pub expected_signature: Option<&'a str>,
}

/// The transaction that replaces one that never landed.
#[derive(Debug, Clone, Copy)]
pub struct Replacement<'a> {
    pub signature: &'a str,
    pub blockhash: &'a str,
    pub last_valid_block_height: u64,
    pub signed_transaction_base64: &'a str,
}

fn load(conn: &Connection, game_address: &str) -> Result<Option<PendingCreation>> {
    let sql = "SELECT * FROM pending_game_creations WHERE game_address = ?";
    one(conn, "pending_game_creations", sql, [game_address], read_creation)
}

/// The states as an SQL list. The names are constants, so nothing needs escaping.
fn sql_list(states: &[CreationState]) -> String {
    states.iter().map(|state| format!("'{}'", state.as_str())).collect::<Vec<_>>().join(", ")
}

impl Games {
    /// Whether this message already created a game.
    pub fn has_creation_request(&self, creator: &str, chat_id: i64, message_id: i32) -> Result<bool> {
        let sql = "SELECT EXISTS (SELECT 1 FROM game_creation_requests
            WHERE creator = ? AND chat_id = ? AND message_id = ?)";
        Ok(super::count(&self.0.conn(), sql, params![creator, chat_id, message_id])? == 1)
    }

    /// Whether this message shows the progress of a creation that is not finished.
    pub fn shows_creation(&self, creator: &str, chat_id: i64, message_id: i32) -> Result<bool> {
        let sql = "SELECT EXISTS (SELECT 1 FROM pending_game_creations
            WHERE creator_telegram_id = ? AND chat_id = ? AND creation_message_id = ?)";
        Ok(super::count(&self.0.conn(), sql, params![creator, chat_id, message_id])? == 1)
    }

    /// Saves a creation before its first broadcast. Refuses a second game for the same message,
    /// and a second creation of the same game.
    pub fn prepare_creation(&self, creation: &NewCreation, now: i64) -> Result<()> {
        self.0.write(|tx| {
            if let Some(message_id) = creation.reply_to_message_id {
                let request =
                    params![creation.creator_telegram_id, creation.chat_id, message_id, creation.game_address];
                if run(tx, "INSERT OR IGNORE INTO game_creation_requests VALUES (?, ?, ?, ?)", request)? == 0 {
                    return Err(StoreError::Refused("Game request already submitted"));
                }
            }
            let inserted = run(
                tx,
                "INSERT OR IGNORE INTO pending_game_creations (
                    game_address, creator_telegram_id, creator_display_name, amount, game_type, token_mint,
                    token_ticker, max_players, min_players, chat_id, timeout_seconds, expires_at,
                    transaction_signature, state, is_private, transaction_blockhash, last_valid_block_height,
                    signed_transaction_base64, reply_to_message_id, creation_message_id, attempts, last_error,
                    next_attempt_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?, ?, 0, NULL, ?20, ?20, ?20)",
                params![
                    creation.game_address,
                    creation.creator_telegram_id,
                    creation.creator_display_name,
                    Amount(creation.amount),
                    creation.game_type,
                    creation.token_mint,
                    creation.token_ticker,
                    creation.max_players,
                    creation.min_players,
                    creation.chat_id,
                    creation.timeout_seconds,
                    creation.expires_at,
                    creation.transaction_signature,
                    creation.is_private,
                    creation.transaction_blockhash,
                    Amount(creation.last_valid_block_height),
                    creation.signed_transaction_base64,
                    creation.reply_to_message_id,
                    creation.creation_message_id,
                    now,
                ],
            )?;
            if inserted == 0 {
                return Err(StoreError::Refused("Pending game creation already exists"));
            }
            // From now on, recovery changes the message.
            let sql = "DELETE FROM creating_messages WHERE chat_id = ? AND message_id = ?";
            run(tx, sql, params![creation.chat_id, creation.creation_message_id])?;
            Ok(())
        })
    }

    pub fn creation(&self, game_address: &str) -> Result<Option<PendingCreation>> {
        load(&self.0.conn(), game_address)
    }

    /// The creations that recovery must look at now. The caller must report unreadable rows:
    /// each one can hold a player's money.
    pub fn due_creations(&self, now: i64, limit: u32) -> Result<Rows<PendingCreation>> {
        let sql = "SELECT * FROM pending_game_creations
            WHERE recovery_paused_at IS NULL AND (state != 'failed' OR creation_message_id IS NOT NULL)
            AND next_attempt_at <= ? ORDER BY next_attempt_at, created_at LIMIT ?";
        self.0.rows("pending_game_creations", sql, params![now, limit], read_creation)
    }

    /// The failed creations whose chat needs a new message, because the one before the game is
    /// gone. Leaves out the decisions of operators, and rows without a change since `oldest`: a chat
    /// expects no news about them any more.
    pub fn untold_failures(&self, oldest: i64, now: i64, limit: u32) -> Result<Rows<PendingCreation>> {
        let sql = "SELECT * FROM pending_game_creations
            WHERE recovery_paused_at IS NULL AND state = 'failed' AND creation_message_id IS NULL
            AND resolved_at IS NULL AND updated_at >= ? AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?";
        self.0.rows("pending_game_creations", sql, params![oldest, now, limit], read_creation)
    }

    /// Every creation, also failed ones that recovery skips, the last changed first.
    pub fn all_creations(&self) -> Result<Vec<PendingCreation>> {
        let sql = "SELECT * FROM pending_game_creations ORDER BY updated_at DESC, created_at DESC";
        self.0.rows("pending_game_creations", sql, [], read_creation).map(readable)
    }

    /// Lets one sender broadcast the transaction until the lease ends. The change to
    /// `submitted` is the proof that a broadcast may have happened. A lease that ended is free
    /// again, because its sender can have crashed.
    pub fn claim_submission(
        &self,
        game_address: &str,
        lease_id: &str,
        lease_expires_at: i64,
        expected_signature: Option<&str>,
        now: i64,
    ) -> Result<Claim> {
        self.0.write(|tx| {
            let Some(current) = load(tx, game_address)? else { return Ok(Claim::NotFound) };
            if expected_signature.is_some_and(|expected| expected != current.transaction_signature) {
                return Ok(Claim::Replaced(current.state));
            }
            if !current.state.is_open() {
                return Ok(Claim::Terminal(current.state));
            }
            if current.has_other_lease(lease_id, now) {
                return Ok(Claim::InFlight(current.state, current.submission_lease_expires_at));
            }
            run(
                tx,
                "UPDATE pending_game_creations SET state = 'submitted', submission_lease_id = ?,
                    submission_lease_expires_at = ?, last_error = NULL, next_attempt_at = ?, updated_at = ?
                WHERE game_address = ?",
                params![lease_id, lease_expires_at, now, now, game_address],
            )?;
            Ok(Claim::Acquired)
        })
    }

    /// Ends the caller's submission. Returns `false`, and leaves the row to recovery, when the
    /// lease is no longer the caller's.
    pub fn finish_submission(
        &self,
        game_address: &str,
        lease_id: &str,
        state: CreationState,
        error: Option<&str>,
        now: i64,
    ) -> Result<bool> {
        self.end_submission(game_address, lease_id, state, error, now, now)
    }

    /// Ends the caller's submission of a creation that no RPC took. Recovery reports it at
    /// `report_at`, unless [`Games::forget_refused_request`] was faster. Returns `false` like
    /// [`Games::finish_submission`].
    pub fn refuse_submission(
        &self,
        game_address: &str,
        lease_id: &str,
        error: &str,
        report_at: i64,
        now: i64,
    ) -> Result<bool> {
        self.end_submission(game_address, lease_id, CreationState::Failed, Some(error), report_at, now)
    }

    fn end_submission(
        &self,
        game_address: &str,
        lease_id: &str,
        state: CreationState,
        error: Option<&str>,
        next_attempt_at: i64,
        now: i64,
    ) -> Result<bool> {
        let error = error.map(|error| clip(error, 500));
        let changed = self.0.run(
            "UPDATE pending_game_creations SET state = ?, last_error = ?, submission_lease_id = NULL,
                submission_lease_expires_at = NULL, next_attempt_at = ?, updated_at = ?
            WHERE game_address = ? AND submission_lease_id = ? AND state IN ('submitted', 'unknown')",
            params![state, error, next_attempt_at, now, game_address, lease_id],
        )?;
        Ok(changed > 0)
    }

    /// Forgets a request together with its failed creation, so that the same message can ask
    /// again. Any other request stays: it can have a game. Returns whether it forgot something.
    pub fn forget_refused_request(&self, creator: &str, chat_id: i64, message_id: i32) -> Result<bool> {
        self.0.write(|tx| {
            let request = params![creator, chat_id, message_id];
            let creations = run(
                tx,
                "DELETE FROM pending_game_creations WHERE state = 'failed' AND resolved_at IS NULL
                AND game_address = (SELECT game_address FROM game_creation_requests
                    WHERE creator = ? AND chat_id = ? AND message_id = ?)",
                request,
            )?;
            if creations > 0 {
                let sql = "DELETE FROM game_creation_requests WHERE creator = ? AND chat_id = ? AND message_id = ?";
                run(tx, sql, request)?;
            }
            Ok(creations > 0)
        })
    }

    /// Lets recovery report the refused creation of a request now. Returns whether there is one.
    pub fn report_refused_request(&self, creator: &str, chat_id: i64, message_id: i32, now: i64) -> Result<bool> {
        let sql = "UPDATE pending_game_creations SET next_attempt_at = ? WHERE state = 'failed'
            AND game_address = (SELECT game_address FROM game_creation_requests
                WHERE creator = ? AND chat_id = ? AND message_id = ?)";
        Ok(self.0.run(sql, params![now, creator, chat_id, message_id])? > 0)
    }

    /// Fails an expired creation that was never sent. Returns `false` when a sender was faster.
    pub fn fail_prepared_creation(&self, game_address: &str, error: &str, now: i64) -> Result<bool> {
        let update = CreationUpdate {
            from: &[CreationState::Prepared],
            to: CreationState::Failed,
            error: Some(error),
            lease_id: None,
            release_lease: true,
            expected_signature: None,
        };
        self.update_creation(game_address, &update, now)
    }

    /// Returns `false`, and changes nothing, when the row is not as `update` expects it.
    pub fn update_creation(&self, game_address: &str, update: &CreationUpdate, now: i64) -> Result<bool> {
        let lease =
            if update.release_lease { ", submission_lease_id = NULL, submission_lease_expires_at = NULL" } else { "" };
        let sql = format!(
            "UPDATE pending_game_creations SET state = ?, last_error = ?, next_attempt_at = ?, updated_at = ?{lease}
            WHERE game_address = ? AND state IN ({}) AND ({LEASE_FREE} OR submission_lease_id = ?)
            AND transaction_signature = COALESCE(?, transaction_signature)",
            sql_list(update.from),
        );
        let error = update.error.map(|error| clip(error, 500));
        let lease_id = update.lease_id.filter(|lease| !lease.is_empty());
        let changed = self
            .0
            .run(&sql, params![update.to, error, now, now, game_address, now, lease_id, update.expected_signature,])?;
        Ok(changed > 0)
    }

    /// Plans the next recovery attempt, and pauses recovery that ran too long. `not_before` is
    /// the time a service asked to wait for.
    pub fn schedule_recovery(
        &self,
        game_address: &str,
        signature: &str,
        error: &str,
        next_attempt_at: i64,
        not_before: Option<i64>,
        now: i64,
    ) -> Result<()> {
        self.0.run(
            &format!(
                "UPDATE pending_game_creations SET attempts = attempts + 1, last_error = ?1, next_attempt_at = ?2,
                    recovery_retry_not_before = ?3, updated_at = ?4,
                    recovery_started_at = COALESCE(recovery_started_at, ?4),
                    delivery_recovery_started_at = CASE WHEN state IN ('confirmed', 'delivered', 'failed')
                        THEN COALESCE(delivery_recovery_started_at, ?4) ELSE delivery_recovery_started_at END,
                    recovery_paused_at = CASE WHEN CASE
                        WHEN state = 'failed' THEN FALSE
                        WHEN state IN ('confirmed', 'delivered')
                        THEN ?4 - COALESCE(delivery_recovery_started_at, ?4) >= {DELIVERY_RECOVERY_MS}
                        ELSE ?4 - COALESCE(recovery_started_at, ?4) >= {RECOVERY_MS} END
                        THEN ?4 ELSE recovery_paused_at END
                WHERE game_address = ?5 AND transaction_signature = ?6"
            ),
            params![clip(error, 500), next_attempt_at, not_before, now, game_address, signature],
        )?;
        Ok(())
    }

    /// Starts recovery again after a restart, but not before the time a service asked for.
    pub fn resume_recovery(&self, now: i64) -> Result<()> {
        self.0.write(|tx| {
            // Older versions paused deliveries with the shorter limit of unsent creations.
            run(
                tx,
                "UPDATE pending_game_creations SET recovery_paused_at = NULL
                WHERE state IN ('confirmed', 'delivered', 'failed') AND delivery_recovery_started_at IS NULL",
                [],
            )?;
            run(
                tx,
                "UPDATE pending_game_creations SET recovery_started_at = COALESCE(recovery_started_at, ?1),
                    delivery_recovery_started_at = CASE WHEN state IN ('confirmed', 'delivered', 'failed')
                        THEN COALESCE(delivery_recovery_started_at, ?1) ELSE delivery_recovery_started_at END,
                    next_attempt_at = MAX(?1, COALESCE(recovery_retry_not_before, 0))
                WHERE recovery_paused_at IS NULL",
                [now],
            )?;
            Ok(())
        })
    }

    pub fn save_recovery_checkpoint(&self, game_address: &str, signature: &str, checkpoint: &str) -> Result<()> {
        self.0.run(
            "UPDATE pending_game_creations SET recovery_checkpoint = ?
            WHERE game_address = ? AND transaction_signature = ? AND state IN ('submitted', 'unknown')",
            [checkpoint, game_address, signature],
        )?;
        Ok(())
    }

    /// Replaces a transaction that the chain proves absent, once per creation, and keeps the old
    /// one in the history. Returns `false` when the row changed, expired or is being sent.
    pub fn replace_creation(
        &self,
        game_address: &str,
        expected_signature: &str,
        replacement: &Replacement,
        now: i64,
    ) -> Result<bool> {
        self.0.write(|tx| {
            let Some(current) = load(tx, game_address)? else { return Ok(false) };
            if current.transaction_signature != expected_signature || replacement.signature == expected_signature {
                return Ok(false);
            }
            let stored = current.replacement_history.as_deref().unwrap_or("[]");
            let mut history: Vec<serde_json::Value> =
                serde_json::from_str(stored).map_err(|_| StoreError::Unreadable {
                    table: "pending_game_creations",
                    column: "replacement_history",
                    found: "text that is not a JSON list",
                })?;
            history.push(json!({
                "signature": expected_signature,
                "blockhash": current.transaction_blockhash,
                "lastValidBlockHeight": current.last_valid_block_height,
                "resolvedAt": now,
                "reason": "Absent from complete finalized blockhash lifetime; independent anchor corroborated",
            }));
            let changed = run(
                tx,
                "UPDATE pending_game_creations SET transaction_signature = ?1, transaction_blockhash = ?2,
                    last_valid_block_height = ?3, signed_transaction_base64 = ?4, state = 'prepared',
                    replacement_count = replacement_count + 1, replacement_history = ?5, submission_lease_id = NULL,
                    submission_lease_expires_at = NULL, next_attempt_at = ?6, updated_at = ?6, last_error = NULL,
                    transaction_prepared_at = ?6, attempts = 0, recovery_checkpoint = NULL
                WHERE game_address = ?7 AND state IN ('submitted', 'unknown') AND replacement_count < 1
                AND expires_at > ?6 AND (submission_lease_id IS NULL OR submission_lease_expires_at <= ?6)",
                params![
                    replacement.signature,
                    replacement.blockhash,
                    Amount(replacement.last_valid_block_height),
                    replacement.signed_transaction_base64,
                    serde_json::Value::from(history).to_string(),
                    now,
                    game_address,
                ],
            )?;
            Ok(changed > 0)
        })
    }

    pub fn set_creation_message(&self, game_address: &str, message_id: Option<i32>) -> Result<()> {
        let sql = "UPDATE pending_game_creations SET creation_message_id = ? WHERE game_address = ?";
        self.0.run(sql, params![message_id, game_address])?;
        Ok(())
    }

    pub fn set_creation_chain_timing(
        &self,
        game_address: &str,
        created_at: i64,
        expires_at: i64,
        now: i64,
    ) -> Result<()> {
        let sql = "UPDATE pending_game_creations SET on_chain_created_at = ?, expires_at = ?, updated_at = ?
            WHERE game_address = ?";
        self.0.run(sql, params![created_at, expires_at, now, game_address])?;
        Ok(())
    }

    /// Deletes a creation in one of these states.
    pub fn clear_creation_in(&self, game_address: &str, states: &[CreationState]) -> Result<bool> {
        let sql =
            format!("DELETE FROM pending_game_creations WHERE game_address = ? AND state IN ({})", sql_list(states));
        Ok(self.0.run(&sql, [game_address])? > 0)
    }

    pub fn clear_creation(&self, game_address: &str) -> Result<()> {
        self.0.run("DELETE FROM pending_game_creations WHERE game_address = ?", [game_address])?;
        Ok(())
    }

    /// Marks a creation as failed for an operator, who found out what happened. The row stays as
    /// a record. Returns `false` when recovery can still resolve it.
    pub fn resolve_creation(
        &self,
        game_address: &str,
        expected: CreationState,
        reason: &str,
        resolved_by: &str,
        now: i64,
    ) -> Result<bool> {
        let (reason, resolved_by) = (js_trim(reason), js_trim(resolved_by));
        let resolvable = expected.is_open() || expected == CreationState::Confirmed;
        if reason.is_empty() || resolved_by.is_empty() || !resolvable {
            return Ok(false);
        }
        let changed = self.0.run(
            // A confirmed row with a transaction or a chain time is a normal recovery case. Only
            // rows of old versions lack all of them.
            &format!(
                "UPDATE pending_game_creations SET state = 'failed', last_error = ?, resolution_reason = ?,
                    resolved_by = ?, resolved_at = ?, submission_lease_id = NULL, submission_lease_expires_at = NULL,
                    next_attempt_at = ?, updated_at = ?
                WHERE game_address = ? AND state = ? AND {LEASE_FREE} AND (state <> 'confirmed' OR (
                    COALESCE(signed_transaction_base64, '') = '' AND COALESCE(transaction_blockhash, '') = ''
                    AND last_valid_block_height IS NULL AND on_chain_created_at IS NULL))"
            ),
            params![
                clip(&format!("operator resolution: {reason}"), 500),
                clip(reason, 500),
                clip(resolved_by, 200),
                now,
                now,
                now,
                game_address,
                expected,
                now,
            ],
        )?;
        Ok(changed > 0)
    }
}
