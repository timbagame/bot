//! `faucets.sqlite`: token faucets and their claims.
//!
//! A claim holds a slot from `processing` until its payment is `paid` or `failed`. Only the
//! chain decides that a `submitted` payment failed: a claim that is released too early is paid
//! twice. Times are in milliseconds.
//!
//! `faucet_commands` and `faucet_transactions` are younger than the other tables. A claim from
//! before them has a signature without its transaction.

use std::collections::HashSet;
use std::path::Path;

use rusqlite::{params, Connection};

use super::{
    add_columns, clip, count, one, readable, reader, rows, run, Amount, Db, Durability, Layout, Record, Result, Rows,
    StoreError,
};
use crate::wallet::Prepared;

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS faucets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    creator_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id INTEGER,
    creator_display_name TEXT,
    token_mint TEXT NOT NULL,
    token_ticker TEXT NOT NULL,
    decimals INTEGER NOT NULL,
    is_sol INTEGER NOT NULL DEFAULT 0,
    amount_per_claim TEXT NOT NULL,
    max_claims INTEGER NOT NULL,
    display_amount TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_faucets_chat_message ON faucets(chat_id, message_id);
CREATE INDEX IF NOT EXISTS idx_faucets_status_expiry ON faucets(status, expires_at);
CREATE TABLE IF NOT EXISTS faucet_claims (
    faucet_id INTEGER NOT NULL,
    telegram_id TEXT NOT NULL,
    claimant_display_name TEXT,
    status TEXT NOT NULL,
    transaction_signature TEXT,
    last_error TEXT,
    notification_status TEXT,
    notification_error TEXT,
    notification_attempts INTEGER NOT NULL DEFAULT 0,
    notification_next_attempt_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (faucet_id, telegram_id),
    FOREIGN KEY (faucet_id) REFERENCES faucets(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_faucet_claims_status ON faucet_claims(faucet_id, status);
CREATE TABLE IF NOT EXISTS faucet_commands (
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    faucet_id INTEGER NOT NULL,
    PRIMARY KEY (chat_id, message_id)
);
CREATE TABLE IF NOT EXISTS faucet_transactions (
    faucet_id INTEGER NOT NULL,
    telegram_id TEXT NOT NULL,
    signature TEXT NOT NULL,
    wire TEXT NOT NULL,
    blockhash TEXT NOT NULL,
    last_valid_block_height INTEGER NOT NULL,
    PRIMARY KEY (faucet_id, telegram_id)
);
";

const ADDED_COLUMNS: &[(&str, &[&str])] = &[
    ("faucets", &["creator_display_name TEXT"]),
    (
        "faucet_claims",
        &[
            "claimant_display_name TEXT",
            "notification_status TEXT",
            "notification_error TEXT",
            "notification_attempts INTEGER NOT NULL DEFAULT 0",
            "notification_next_attempt_at INTEGER",
        ],
    ),
];

names! {
    pub enum FaucetStatus {
        Active = "active",
        Cancelled = "cancelled",
        Completed = "completed",
        Expired = "expired",
        /// The creator had no funds left for a claim.
        Empty = "empty",
    }
}

/// The `token_mint` of SOL itself, which has no mint.
pub const NATIVE: &str = "SOL";

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct Faucet {
    pub id: i64,
    pub creator_id: u64,
    pub chat_id: i64,
    /// Zero while the chat needs a new message, see [`Faucets::migrate_chat`].
    pub message_id: Option<i32>,
    pub creator_display_name: Option<String>,
    /// [`NATIVE`] for a faucet of SOL itself.
    pub token_mint: String,
    pub token_ticker: String,
    pub decimals: u8,
    pub is_sol: bool,
    pub amount_per_claim: u64,
    pub max_claims: u32,
    pub display_amount: String,
    pub status: FaucetStatus,
    pub created_at: i64,
    pub expires_at: i64,
}

fn read_faucet(row: &Record) -> Result<Faucet> {
    Ok(Faucet {
        id: row.int("id")?,
        creator_id: row.parsed("creator_id")?,
        chat_id: row.parsed("chat_id")?,
        message_id: row.opt_int("message_id")?,
        creator_display_name: row.opt_text("creator_display_name")?,
        token_mint: row.text("token_mint")?,
        token_ticker: row.text("token_ticker")?,
        decimals: row.int("decimals")?,
        is_sol: row.opt_flag("is_sol")? == Some(true),
        amount_per_claim: row.parsed("amount_per_claim")?,
        max_claims: row.int("max_claims")?,
        display_amount: row.text("display_amount")?,
        status: row.name("status", FaucetStatus::parse)?,
        created_at: row.int("created_at")?,
        expires_at: row.int("expires_at")?,
    })
}

#[derive(Debug, Clone, Copy)]
pub struct NewFaucet<'a> {
    pub creator_id: u64,
    pub chat_id: i64,
    /// The message with the command, which creates only one faucet.
    pub command: Option<i32>,
    pub creator_display_name: &'a str,
    pub token_mint: &'a str,
    pub token_ticker: &'a str,
    pub decimals: u8,
    pub is_sol: bool,
    pub amount_per_claim: u64,
    pub max_claims: u32,
    pub display_amount: &'a str,
    pub created_at: i64,
    pub expires_at: i64,
}

names! {
    pub enum ClaimStatus {
        /// Reserved. No transaction was sent.
        Processing = "processing",
        /// The signature is stored, and the transaction may be on chain.
        Submitted = "submitted",
        Paid = "paid",
        Failed = "failed",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Claim {
    pub faucet_id: i64,
    pub telegram_id: u64,
    pub status: ClaimStatus,
    pub transaction_signature: Option<String>,
    /// The claimant is paid and does not have the message about it yet.
    pub needs_notification: bool,
    pub notification_attempts: u32,
    pub updated_at: i64,
}

fn read_claim(row: &Record) -> Result<Claim> {
    Ok(Claim {
        faucet_id: row.int("faucet_id")?,
        telegram_id: row.parsed("telegram_id")?,
        status: row.name("status", ClaimStatus::parse)?,
        transaction_signature: row.opt_text("transaction_signature")?,
        needs_notification: row.opt_text("notification_status")?.as_deref() == Some("pending"),
        notification_attempts: row.int("notification_attempts")?,
        updated_at: row.int("updated_at")?,
    })
}

fn read_transaction(row: &Record) -> Result<Prepared> {
    Ok(Prepared {
        signature: row.text("signature")?,
        wire: row.text("wire")?,
        blockhash: row.text("blockhash")?,
        last_valid_block_height: row.int("last_valid_block_height")?,
    })
}

/// Why a user gets no claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "snake_case"))]
pub enum ClaimRefusal {
    NotFound,
    Inactive,
    Expired,
    Full,
    Creator,
    AlreadyPaid,
    Processing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "snake_case"))]
pub enum CancelRefusal {
    NotFound,
    NotCreator,
    Inactive,
    Processing,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct Collector {
    pub telegram_id: u64,
    pub display_name: Option<String>,
}

/// What the faucet message shows.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct Progress {
    pub faucet: Faucet,
    pub paid_claims: u32,
    pub collectors: Vec<Collector>,
}

pub(crate) fn layout() -> Layout {
    let readers = vec![
        reader("faucets", read_faucet),
        reader("faucet_claims", read_claim),
        reader("faucet_transactions", read_transaction),
    ];
    Layout { upgrade, readers }
}

pub struct Faucets(Db);

fn upgrade(conn: &Connection) -> Result<()> {
    conn.execute_batch(TABLES)?;
    ADDED_COLUMNS.iter().try_for_each(|(table, columns)| add_columns(conn, table, columns))
}

fn load(conn: &Connection, id: i64) -> Result<Option<Faucet>> {
    one(conn, "faucets", "SELECT * FROM faucets WHERE id = ?", [id], read_faucet)
}

fn load_claim(conn: &Connection, faucet_id: i64, telegram_id: u64) -> Result<Option<Claim>> {
    let sql = "SELECT * FROM faucet_claims WHERE faucet_id = ? AND telegram_id = ?";
    one(conn, "faucet_claims", sql, params![faucet_id, telegram_id.to_string()], read_claim)
}

fn count_paid(conn: &Connection, faucet_id: i64) -> Result<u32> {
    count(conn, "SELECT COUNT(*) FROM faucet_claims WHERE faucet_id = ? AND status = 'paid'", [faucet_id])
}

/// Claims that hold a slot while their payment has no result.
fn count_unsettled(conn: &Connection, faucet_id: i64) -> Result<u32> {
    let sql = "SELECT COUNT(*) FROM faucet_claims WHERE faucet_id = ? AND status IN ('processing', 'submitted')";
    count(conn, sql, [faucet_id])
}

impl Faucets {
    pub fn open(path: &Path) -> Result<Self> {
        // A signature that a power cut loses would let its claim be paid again.
        Db::open(path, Durability::Full, upgrade).map(Self)
    }

    pub fn create(&self, faucet: &NewFaucet) -> Result<Faucet> {
        self.0.write(|tx| {
            run(
                tx,
                "INSERT INTO faucets (
                    creator_id, chat_id, creator_display_name, token_mint, token_ticker, decimals, is_sol,
                    amount_per_claim, max_claims, display_amount, status, created_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
                params![
                    faucet.creator_id.to_string(),
                    faucet.chat_id.to_string(),
                    faucet.creator_display_name,
                    faucet.token_mint,
                    faucet.token_ticker,
                    faucet.decimals,
                    faucet.is_sol,
                    faucet.amount_per_claim.to_string(),
                    faucet.max_claims,
                    faucet.display_amount,
                    faucet.created_at,
                    faucet.expires_at,
                ],
            )?;
            let id = tx.last_insert_rowid();
            if let Some(command) = faucet.command {
                let sql = "INSERT INTO faucet_commands (chat_id, message_id, faucet_id) VALUES (?, ?, ?)";
                run(tx, sql, params![faucet.chat_id.to_string(), command, id])?;
            }
            load(tx, id)?.ok_or(StoreError::Refused("The new faucet is missing"))
        })
    }

    /// The faucet that a command already created.
    pub fn created_by(&self, chat_id: i64, command: i32) -> Result<Option<Faucet>> {
        let sql = "SELECT faucets.* FROM faucet_commands JOIN faucets ON faucets.id = faucet_id
            WHERE faucet_commands.chat_id = ? AND faucet_commands.message_id = ?";
        self.0.one("faucets", sql, params![chat_id.to_string(), command], read_faucet)
    }

    pub fn set_message(&self, id: i64, message_id: i32) -> Result<()> {
        self.0.run("UPDATE faucets SET message_id = ? WHERE id = ?", params![message_id, id])?;
        Ok(())
    }

    pub fn faucet(&self, id: i64) -> Result<Option<Faucet>> {
        load(&self.0.conn(), id)
    }

    pub fn claim(&self, faucet_id: i64, telegram_id: u64) -> Result<Option<Claim>> {
        load_claim(&self.0.conn(), faucet_id, telegram_id)
    }

    pub fn progress(&self, id: i64) -> Result<Option<Progress>> {
        let conn = self.0.conn();
        let Some(faucet) = load(&conn, id)? else { return Ok(None) };
        let sql = "SELECT telegram_id, claimant_display_name FROM faucet_claims
            WHERE faucet_id = ? AND status = 'paid' ORDER BY created_at, telegram_id";
        let collectors = rows(&conn, "faucet_claims", sql, [id], |row| {
            let display_name = row.opt_text("claimant_display_name")?;
            Ok(Collector { telegram_id: row.parsed("telegram_id")?, display_name })
        })?;
        Ok(Some(Progress { faucet, paid_claims: count_paid(&conn, id)?, collectors: readable(collectors) }))
    }

    /// What the faucets of a creator still promise in one token: every unpaid claim of an open
    /// faucet, and the claims of an ended one whose payment has no result. An unreadable faucet is
    /// an error: without its amount the sum is too low, and funds would be promised twice.
    pub fn reserved_amount(&self, creator_id: u64, token_mint: &str, is_sol: bool, now: i64) -> Result<u128> {
        let conn = self.0.conn();
        let sql = "SELECT * FROM faucets WHERE creator_id = ? AND token_mint = ? AND is_sol = ? AND (
                status = 'active' AND expires_at > ? OR EXISTS (
                    SELECT 1 FROM faucet_claims
                    WHERE faucet_id = faucets.id AND faucet_claims.status IN ('processing', 'submitted')))";
        let mut reserved = 0;
        for faucet in
            rows(&conn, "faucets", sql, params![creator_id.to_string(), token_mint, is_sol, now], read_faucet)?
        {
            let faucet = faucet?;
            let is_open = faucet.status == FaucetStatus::Active && faucet.expires_at > now;
            let promised = if is_open {
                faucet.max_claims.saturating_sub(count_paid(&conn, faucet.id)?)
            } else {
                count_unsettled(&conn, faucet.id)?
            };
            reserved += u128::from(faucet.amount_per_claim) * u128::from(promised);
        }
        Ok(reserved)
    }

    /// Ends the faucets that were created before `cutoff` and still have no message: nobody can
    /// claim from them or cancel them.
    pub fn cancel_unposted(&self, cutoff: i64) -> Result<usize> {
        let sql = "UPDATE faucets SET status = 'cancelled'
            WHERE status = 'active' AND message_id IS NULL AND created_at <= ?";
        self.0.run(sql, [cutoff])
    }

    /// Ends the faucets whose time is over, and returns them.
    pub fn expire_due(&self, now: i64) -> Result<Vec<Faucet>> {
        let sql = "UPDATE faucets SET status = 'expired' WHERE status = 'active' AND expires_at <= ? RETURNING *";
        self.0.rows("faucets", sql, [now], read_faucet).map(readable)
    }

    /// Takes a slot for a user, who may try again after a failed payment.
    pub fn reserve_claim(
        &self,
        faucet_id: i64,
        telegram_id: u64,
        display_name: Option<&str>,
        now: i64,
    ) -> Result<std::result::Result<Faucet, ClaimRefusal>> {
        self.0.write(|tx| {
            let Some(faucet) = load(tx, faucet_id)? else { return Ok(Err(ClaimRefusal::NotFound)) };
            if faucet.status != FaucetStatus::Active {
                return Ok(Err(ClaimRefusal::Inactive));
            }
            if faucet.creator_id == telegram_id {
                return Ok(Err(ClaimRefusal::Creator));
            }
            if faucet.expires_at <= now {
                run(tx, "UPDATE faucets SET status = 'expired' WHERE id = ?", [faucet_id])?;
                return Ok(Err(ClaimRefusal::Expired));
            }
            match load_claim(tx, faucet_id, telegram_id)?.map(|claim| claim.status) {
                Some(ClaimStatus::Paid) => return Ok(Err(ClaimRefusal::AlreadyPaid)),
                Some(ClaimStatus::Processing | ClaimStatus::Submitted) => return Ok(Err(ClaimRefusal::Processing)),
                Some(ClaimStatus::Failed) | None => {}
            }
            if count_paid(tx, faucet_id)? + count_unsettled(tx, faucet_id)? >= faucet.max_claims {
                return Ok(Err(ClaimRefusal::Full));
            }
            run(
                tx,
                "INSERT INTO faucet_claims
                    (faucet_id, telegram_id, claimant_display_name, status, created_at, updated_at)
                VALUES (?1, ?2, ?3, 'processing', ?4, ?4)
                ON CONFLICT(faucet_id, telegram_id) DO UPDATE SET
                    status = 'processing', transaction_signature = NULL, last_error = NULL,
                    claimant_display_name = COALESCE(excluded.claimant_display_name, claimant_display_name),
                    notification_status = NULL, notification_error = NULL, updated_at = excluded.updated_at",
                params![faucet_id, telegram_id.to_string(), display_name, now],
            )?;
            Ok(Ok(faucet))
        })
    }

    /// Stores a transaction before it is sent. An error means: do not send it. A claim takes
    /// another transaction only in place of `expired`, which can no longer land.
    pub fn record_transaction(
        &self,
        faucet_id: i64,
        telegram_id: u64,
        expired: Option<&str>,
        transaction: &Prepared,
        now: i64,
    ) -> Result<()> {
        let user = telegram_id.to_string();
        self.0.write(|tx| {
            let changed = run(
                tx,
                "UPDATE faucet_claims SET status = 'submitted', transaction_signature = ?, updated_at = ?
                WHERE faucet_id = ? AND telegram_id = ? AND (
                    status = 'processing' OR status = 'submitted' AND transaction_signature = ?)",
                params![transaction.signature, now, faucet_id, user, expired],
            )?;
            if changed != 1 {
                return Err(StoreError::Refused("Faucet claim is no longer processing"));
            }
            run(
                tx,
                "INSERT OR REPLACE INTO faucet_transactions
                    (faucet_id, telegram_id, signature, wire, blockhash, last_valid_block_height)
                VALUES (?, ?, ?, ?, ?, ?)",
                params![
                    faucet_id,
                    user,
                    transaction.signature,
                    transaction.wire,
                    transaction.blockhash,
                    Amount(transaction.last_valid_block_height),
                ],
            )?;
            Ok(())
        })
    }

    /// The signed transaction of a claim. Old claims have only its signature.
    pub fn transaction(&self, claim: &Claim) -> Result<Option<Prepared>> {
        let sql = "SELECT * FROM faucet_transactions WHERE faucet_id = ? AND telegram_id = ? AND signature = ?";
        let key = params![claim.faucet_id, claim.telegram_id.to_string(), claim.transaction_signature];
        self.0.one("faucet_transactions", sql, key, read_transaction)
    }

    /// The claims whose payment has no known result. The caller must report unreadable rows.
    pub fn submitted_claims(&self) -> Result<Rows<Claim>> {
        let sql = "SELECT * FROM faucet_claims WHERE status = 'submitted' AND transaction_signature IS NOT NULL";
        self.0.rows("faucet_claims", sql, [], read_claim)
    }

    /// Frees claims that stopped before a transaction existed, except those in `running`.
    /// Returns how many.
    pub fn release_interrupted(&self, cutoff: i64, running: &HashSet<(i64, u64)>, now: i64) -> Result<usize> {
        self.0.write(|tx| {
            let sql = "SELECT * FROM faucet_claims WHERE status = 'processing' AND updated_at <= ?";
            let mut released = 0;
            for claim in readable(rows(tx, "faucet_claims", sql, [cutoff], read_claim)?) {
                if !running.contains(&(claim.faucet_id, claim.telegram_id)) {
                    released += fail(tx, claim.faucet_id, claim.telegram_id, "interrupted before submission", now)?;
                }
            }
            Ok(released)
        })
    }

    /// Stores a payment that is on chain, and ends the faucet after its last one. Returns
    /// `false` when the claim was already settled.
    pub fn complete_claim(&self, faucet_id: i64, telegram_id: u64, signature: &str, now: i64) -> Result<bool> {
        self.0.write(|tx| {
            let changed = run(
                tx,
                "UPDATE faucet_claims SET status = 'paid', transaction_signature = ?, last_error = NULL,
                    updated_at = ?, notification_status = 'pending', notification_error = NULL,
                    notification_attempts = 0, notification_next_attempt_at = NULL
                WHERE faucet_id = ? AND telegram_id = ? AND status IN ('processing', 'submitted')",
                params![signature, now, faucet_id, telegram_id.to_string()],
            )?;
            run(
                tx,
                "UPDATE faucets SET status = 'completed' WHERE id = ?1 AND status = 'active' AND max_claims <= (
                    SELECT COUNT(*) FROM faucet_claims WHERE faucet_id = ?1 AND status = 'paid')",
                [faucet_id],
            )?;
            Ok(changed > 0)
        })
    }

    /// Frees the slot of a claim whose payment did not happen.
    pub fn fail_claim(&self, faucet_id: i64, telegram_id: u64, error: &str, now: i64) -> Result<()> {
        fail(&self.0.conn(), faucet_id, telegram_id, error, now)?;
        Ok(())
    }

    /// The paid claims whose message is due, the oldest first.
    pub fn pending_notifications(&self, now: i64) -> Result<Vec<Claim>> {
        let sql = "SELECT * FROM faucet_claims WHERE status = 'paid' AND notification_status = 'pending'
            AND (notification_next_attempt_at IS NULL OR notification_next_attempt_at <= ?)
            ORDER BY COALESCE(notification_next_attempt_at, updated_at)";
        self.0.rows("faucet_claims", sql, [now], read_claim).map(readable)
    }

    pub fn mark_notified(&self, faucet_id: i64, telegram_id: u64) -> Result<()> {
        self.0.run(
            "UPDATE faucet_claims
            SET notification_status = 'sent', notification_error = NULL, notification_next_attempt_at = NULL
            WHERE faucet_id = ? AND telegram_id = ? AND notification_status = 'pending'",
            params![faucet_id, telegram_id.to_string()],
        )?;
        Ok(())
    }

    /// Without a next attempt, the bot gives up on this message.
    pub fn record_notification_failure(
        &self,
        faucet_id: i64,
        telegram_id: u64,
        error: &str,
        next_attempt_at: Option<i64>,
    ) -> Result<()> {
        let status = if next_attempt_at.is_some() { "pending" } else { "failed" };
        self.0.run(
            "UPDATE faucet_claims SET notification_status = ?, notification_error = ?,
                notification_attempts = notification_attempts + 1, notification_next_attempt_at = ?
            WHERE faucet_id = ? AND telegram_id = ? AND notification_status = 'pending'",
            params![status, clip(error, 500), next_attempt_at, faucet_id, telegram_id.to_string()],
        )?;
        Ok(())
    }

    pub fn mark_empty(&self, faucet_id: i64) -> Result<()> {
        self.0.run("UPDATE faucets SET status = 'empty' WHERE id = ? AND status = 'active'", [faucet_id])?;
        Ok(())
    }

    /// Moves the faucets of a group to its supergroup. A supergroup numbers its messages anew, so the
    /// old numbers would mean other messages there: each open faucet needs a new message.
    pub fn migrate_chat(&self, old: i64, new: i64) -> Result<()> {
        let sql = "UPDATE faucets SET chat_id = ?, message_id = 0 WHERE chat_id = ?";
        self.0.run(sql, [new.to_string(), old.to_string()])?;
        Ok(())
    }

    /// Moves the rows as they are.
    #[cfg(test)]
    pub fn move_chat(&self, old: i64, new: i64) -> Result<()> {
        self.0.run("UPDATE faucets SET chat_id = ? WHERE chat_id = ?", [new.to_string(), old.to_string()])?;
        Ok(())
    }

    /// The open faucets whose chat needs a new message.
    pub fn to_post_again(&self) -> Result<Vec<Faucet>> {
        let sql = "SELECT * FROM faucets WHERE status = 'active' AND message_id = 0";
        self.0.rows("faucets", sql, [], read_faucet).map(readable)
    }

    /// Ends a faucet for its creator, unless a payment is on its way.
    pub fn cancel(&self, faucet_id: i64, creator_id: u64) -> Result<std::result::Result<(), CancelRefusal>> {
        self.0.write(|tx| {
            let Some(faucet) = load(tx, faucet_id)? else { return Ok(Err(CancelRefusal::NotFound)) };
            if faucet.creator_id != creator_id {
                return Ok(Err(CancelRefusal::NotCreator));
            }
            if faucet.status != FaucetStatus::Active {
                return Ok(Err(CancelRefusal::Inactive));
            }
            if count_unsettled(tx, faucet_id)? > 0 {
                return Ok(Err(CancelRefusal::Processing));
            }
            run(tx, "UPDATE faucets SET status = 'cancelled' WHERE id = ?", [faucet_id])?;
            Ok(Ok(()))
        })
    }
}

fn fail(conn: &Connection, faucet_id: i64, telegram_id: u64, error: &str, now: i64) -> Result<usize> {
    run(
        conn,
        "UPDATE faucet_claims SET status = 'failed', last_error = ?, updated_at = ?
        WHERE faucet_id = ? AND telegram_id = ? AND status IN ('processing', 'submitted')",
        params![clip(error, 500), now, faucet_id, telegram_id.to_string()],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_760_000_000_000;

    fn store() -> (Faucets, Connection, tempfile::TempDir) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("faucets.sqlite");
        let faucets = Faucets::open(&path).unwrap();
        (faucets, Connection::open(path).unwrap(), directory)
    }

    fn new_faucet(creator_id: u64, amount_per_claim: u64, max_claims: u32) -> NewFaucet<'static> {
        NewFaucet {
            creator_id,
            chat_id: -100,
            command: None,
            creator_display_name: "Ana",
            token_mint: "Mint",
            token_ticker: "AAA",
            decimals: 6,
            is_sol: false,
            amount_per_claim,
            max_claims,
            display_amount: "1 AAA",
            created_at: NOW,
            expires_at: NOW + 1000,
        }
    }

    fn signed(signature: &str) -> Prepared {
        Prepared {
            signature: signature.into(),
            wire: "wire".into(),
            blockhash: "hash".into(),
            last_valid_block_height: 9,
        }
    }

    #[test]
    fn open_faucets_reserve_their_unpaid_claims() {
        let (faucets, conn, _directory) = store();
        let first = faucets.create(&new_faucet(7, u64::MAX, 3)).unwrap();
        faucets.create(&new_faucet(7, 10, 2)).unwrap();
        faucets.create(&new_faucet(8, 10, 2)).unwrap();
        let reserved = |now| faucets.reserved_amount(7, "Mint", false, now);
        assert_eq!(reserved(NOW).unwrap(), 3 * u128::from(u64::MAX) + 20);
        faucets.reserve_claim(first.id, 9, None, NOW).unwrap().unwrap();
        faucets.record_transaction(first.id, 9, None, &signed("sig"), NOW).unwrap();
        assert_eq!(reserved(NOW).unwrap(), 3 * u128::from(u64::MAX) + 20, "an open payment stays reserved");
        assert!(faucets.complete_claim(first.id, 9, "sig", NOW).unwrap());
        assert!(!faucets.complete_claim(first.id, 9, "sig", NOW).unwrap());
        assert_eq!(reserved(NOW).unwrap(), 2 * u128::from(u64::MAX) + 20);
        assert_eq!(reserved(NOW + 1000).unwrap(), 0, "expired");
        faucets.reserve_claim(first.id, 10, None, NOW).unwrap().unwrap();
        assert_eq!(reserved(NOW).unwrap(), 2 * u128::from(u64::MAX) + 20);
        let ended = "an open payment stays reserved after the end";
        assert_eq!(reserved(NOW + 1000).unwrap(), u64::MAX.into(), "{ended}");
        faucets.mark_empty(first.id).unwrap();
        assert_eq!(reserved(NOW).unwrap(), u128::from(u64::MAX) + 20, "{ended}");
        faucets.fail_claim(first.id, 10, "refused", NOW).unwrap();
        assert_eq!(reserved(NOW).unwrap(), 20);
        assert_eq!(faucets.reserved_amount(7, "Mint", true, NOW).unwrap(), 0);
        conn.execute_batch("UPDATE faucets SET amount_per_claim = 'x' WHERE id = 2").unwrap();
        let error = reserved(NOW).unwrap_err().to_string();
        assert_eq!(error, "unreadable faucets.amount_per_claim: text that is not a number in range");
    }

    #[test]
    fn a_claim_keeps_one_transaction_at_a_time() {
        let (faucets, ..) = store();
        let id = faucets.create(&new_faucet(7, 10, 2)).unwrap().id;
        let record = |expired, signature| faucets.record_transaction(id, 9, expired, &signed(signature), NOW).is_ok();
        assert!(!record(None, "early"), "no claim");
        faucets.reserve_claim(id, 9, None, NOW).unwrap().unwrap();
        assert!(record(None, "first"));
        let kept = || faucets.transaction(&faucets.claim(id, 9).unwrap().unwrap()).unwrap();
        assert_eq!(kept(), Some(signed("first")));
        assert!(!record(None, "second"), "the first one can still land");
        assert!(!record(Some("other"), "second"));
        assert!(record(Some("first"), "second"));
        assert_eq!(kept(), Some(signed("second")));
        assert!(faucets.complete_claim(id, 9, "second", NOW).unwrap());
        assert!(!record(Some("second"), "third"), "paid");
        let old = Claim { transaction_signature: Some("first".into()), ..faucets.claim(id, 9).unwrap().unwrap() };
        assert_eq!(faucets.transaction(&old).unwrap(), None);
    }

    #[test]
    fn a_command_creates_one_faucet() {
        let (faucets, ..) = store();
        let command = NewFaucet { command: Some(5), ..new_faucet(7, 10, 2) };
        assert_eq!(faucets.created_by(-100, 5).unwrap(), None);
        let faucet = faucets.create(&command).unwrap();
        assert!(faucets.create(&command).is_err());
        assert_eq!(faucets.reserved_amount(7, "Mint", false, NOW).unwrap(), 20, "a refused faucet leaves no row");
        assert_eq!(faucets.created_by(-100, 5).unwrap().unwrap(), faucet);
        assert_eq!(faucets.to_post_again().unwrap(), []);
        faucets.migrate_chat(-100, -200).unwrap();
        let moved = Faucet { chat_id: -200, message_id: Some(0), ..faucet };
        assert_eq!(faucets.created_by(-100, 5).unwrap().unwrap(), moved, "the command stays where it was");
        assert_eq!(faucets.to_post_again().unwrap(), [moved]);
        assert_eq!(faucets.created_by(-200, 5).unwrap(), None, "message IDs start again in a new chat");
    }

    #[test]
    fn a_faucet_without_a_message_ends() {
        let (faucets, ..) = store();
        let ids = [(); 2].map(|()| faucets.create(&new_faucet(7, 10, 2)).unwrap().id);
        faucets.set_message(ids[0], 6).unwrap();
        assert_eq!(faucets.cancel_unposted(NOW - 1).unwrap(), 0);
        assert_eq!(faucets.cancel_unposted(NOW).unwrap(), 1);
        let status = ids.map(|id| faucets.faucet(id).unwrap().unwrap().status);
        assert_eq!(status, [FaucetStatus::Active, FaucetStatus::Cancelled]);
    }

    #[test]
    fn a_faucet_ends_for_its_creator_when_no_payment_is_open() {
        let (faucets, ..) = store();
        let id = faucets.create(&new_faucet(7, 10, 2)).unwrap().id;
        assert_eq!(faucets.cancel(id + 1, 7).unwrap(), Err(CancelRefusal::NotFound));
        assert_eq!(faucets.cancel(id, 8).unwrap(), Err(CancelRefusal::NotCreator));
        faucets.reserve_claim(id, 9, None, NOW).unwrap().unwrap();
        assert_eq!(faucets.cancel(id, 7).unwrap(), Err(CancelRefusal::Processing));
        faucets.record_transaction(id, 9, None, &signed("sig"), NOW).unwrap();
        assert_eq!(faucets.cancel(id, 7).unwrap(), Err(CancelRefusal::Processing));
        assert!(faucets.complete_claim(id, 9, "sig", NOW).unwrap());
        assert_eq!(faucets.reserve_claim(id, 9, None, NOW).unwrap(), Err(ClaimRefusal::AlreadyPaid));
        assert_eq!(faucets.cancel(id, 7).unwrap(), Ok(()));
        assert_eq!(faucets.faucet(id).unwrap().unwrap().status, FaucetStatus::Cancelled);
        assert_eq!(faucets.cancel(id, 7).unwrap(), Err(CancelRefusal::Inactive));
    }

    #[test]
    fn a_message_about_a_payment_is_tried_again_until_the_bot_gives_up() {
        let (faucets, conn, _directory) = store();
        let id = faucets.create(&new_faucet(7, 10, 2)).unwrap().id;
        faucets.reserve_claim(id, 9, None, NOW).unwrap().unwrap();
        faucets.record_transaction(id, 9, None, &signed("sig"), NOW).unwrap();
        assert!(faucets.complete_claim(id, 9, "sig", NOW).unwrap());
        let attempts = |now| {
            let claims = faucets.pending_notifications(now).unwrap();
            claims.iter().map(|claim| claim.notification_attempts).collect::<Vec<_>>()
        };
        assert_eq!(attempts(NOW), [0]);
        faucets.record_notification_failure(id, 9, &"x".repeat(501), Some(NOW + 5)).unwrap();
        assert_eq!((attempts(NOW + 4), attempts(NOW + 5)), (vec![], vec![1]));
        faucets.record_notification_failure(id, 9, "last", None).unwrap();
        assert!(attempts(i64::MAX).is_empty());
        let sql = "SELECT notification_status || notification_error || notification_attempts FROM faucet_claims";
        assert_eq!(conn.query_row(sql, [], |row| row.get::<_, String>(0)).unwrap(), "failedlast2");
    }

    #[test]
    fn an_unreadable_payment_reaches_the_caller() {
        let (faucets, conn, _directory) = store();
        let faucet = faucets.create(&new_faucet(7, 10, 3)).unwrap();
        for user in [8, 9] {
            faucets.reserve_claim(faucet.id, user, None, NOW).unwrap().unwrap();
            faucets.record_transaction(faucet.id, user, None, &signed("sig"), NOW).unwrap();
        }
        conn.execute_batch("UPDATE faucet_claims SET telegram_id = 'x' WHERE telegram_id = '8'").unwrap();
        let claims = faucets.submitted_claims().unwrap();
        assert_eq!(claims.iter().filter(|claim| claim.is_ok()).count(), 1);
        assert_eq!(claims.len(), 2);
    }
}
