//! `lightning.sqlite`: the journal of Lightning deposits through FixedFloat.
//!
//! FixedFloat cannot repeat a request safely, so a deposit is `creating` before the request is
//! sent. When the result is unclear it becomes `unknown`, and only a person can close it. The
//! order is encrypted, because its token gives access to the payment.

use std::fmt;
use std::path::Path;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::prelude::{Engine, BASE64_STANDARD};
use rusqlite::{params, Connection, Params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use timba_runtime::env::js_trim;

use super::{add_columns, one, reader, run, Db, Durability, Layout, Record, Result, Rows, StoreError};

/// The time a user has to accept a quote.
pub const QUOTE_TTL_MS: i64 = 60_000;

/// An expired order is still checked for this long, because a late payment reopens it.
const EXPIRED_CHECK_MS: i64 = 7 * 86_400_000;

const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS lightning_recovery_audit (
    deposit TEXT NOT NULL,
    reason TEXT NOT NULL,
    created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS lightning_deposits (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    destination TEXT NOT NULL,
    sats TEXT NOT NULL,
    quotedSol TEXT NOT NULL,
    state TEXT NOT NULL,
    created INTEGER NOT NULL,
    payload TEXT,
    nextPoll INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    notified TEXT NOT NULL DEFAULT '',
    messageId INTEGER
);
CREATE INDEX IF NOT EXISTS lightning_pending ON lightning_deposits(state, nextPoll);
CREATE UNIQUE INDEX IF NOT EXISTS lightning_active_owner ON lightning_deposits(owner)
    WHERE state IN ('quoted', 'creating', 'unknown');
";

names! {
    pub enum DepositState {
        /// The user sees the price.
        Quoted = "quoted",
        /// Accepted. The request to FixedFloat may be on its way.
        Creating = "creating",
        /// Nobody knows whether FixedFloat has an order.
        Unknown = "unknown",
        /// The order waits for the payment or for its confirmation.
        Active = "active",
        /// FixedFloat reports the end. The bot still has to see the SOL on chain.
        Settling = "settling",
        Completed = "completed",
        Expired = "expired",
        /// FixedFloat needs a decision about the payment.
        Emergency = "emergency",
        Failed = "failed",
    }
}

/// An order as FixedFloat returned it. Amounts stay text: they are decimals of the provider.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Order {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(rename = "type")]
    pub kind: OrderType,
    pub status: OrderStatus,
    pub time: OrderTime,
    pub from: OrderSide,
    pub to: OrderSide,
}

/// Without the token, the addresses and the transactions.
impl fmt::Debug for Order {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.debug_struct("Order").field("status", &self.status).finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderType {
    Fixed,
    Float,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum OrderStatus {
    New,
    Pending,
    Exchange,
    Withdraw,
    Done,
    Expired,
    Emergency,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrderTime {
    /// In seconds.
    pub expiration: i64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrderSide {
    pub code: String,
    pub amount: String,
    pub address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tx: Option<OrderTransaction>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrderTransaction {
    pub id: Option<String>,
    pub amount: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(Serialize), serde(rename_all = "camelCase"))]
pub struct Deposit {
    pub id: String,
    pub owner: u64,
    /// The wallet that receives the SOL.
    pub destination: String,
    pub sats: u64,
    pub quoted_sol: String,
    pub pay_usd: Option<String>,
    pub receive_usd: Option<String>,
    pub state: DepositState,
    pub created: i64,
    pub order: Option<Order>,
    pub attempts: u32,
    /// The message that shows the deposit.
    pub message_id: Option<i32>,
}

pub struct NewDeposit<'a> {
    pub owner: u64,
    pub destination: &'a str,
    pub sats: u64,
    pub quoted_sol: &'a str,
    pub pay_usd: Option<&'a str>,
    pub receive_usd: Option<&'a str>,
}

const BY_ID: &str = "SELECT * FROM lightning_deposits WHERE id = ?";

/// Deposits in one round. Unreadable ones come on top: after a change of the secret they would
/// fill every round, and no new deposit would get its turn.
fn first_page<T>(rows: Rows<T>) -> Rows<T> {
    let mut left = 20;
    let mut takes_place = |row: &Result<T>| {
        left -= i32::from(row.is_ok());
        left >= 0 || row.is_err()
    };
    rows.into_iter().filter(|row| takes_place(row)).collect()
}

fn upgrade(conn: &Connection) -> Result<()> {
    conn.execute_batch(TABLES)?;
    add_columns(conn, "lightning_deposits", &["payUsd TEXT", "receiveUsd TEXT"])
}

fn new_id() -> String {
    let mut bytes: [u8; 16] = rand::random();
    // Version 4, variant 1, as `randomUUID` in JavaScript.
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let digits = hex::encode(bytes);
    let part = |range| digits.get(range).unwrap_or_default();
    [part(0..8), part(8..12), part(12..16), part(16..20), part(20..32)].join("-")
}

pub(crate) fn layout(secret: Option<&str>) -> Layout {
    let cipher = secret.map(cipher);
    let read = move |row: &Record| read_deposit(row, cipher.as_ref());
    Layout { upgrade, readers: vec![reader("lightning_deposits", read)] }
}

/// Only the same secret opens the stored orders.
fn cipher(secret: &str) -> Aes256Gcm {
    let key = Sha256::new().chain_update("timba-fixedfloat-v1:").chain_update(secret).finalize();
    Aes256Gcm::new(&key)
}

fn unseal(cipher: &Aes256Gcm, payload: &str) -> Option<Order> {
    let bytes = BASE64_STANDARD.decode(payload).ok()?;
    let (nonce, rest) = bytes.split_first_chunk::<NONCE_BYTES>()?;
    let (tag, text) = rest.split_at_checked(TAG_BYTES)?;
    let plain = cipher.decrypt(&Nonce::from(*nonce), [text, tag].concat().as_slice()).ok()?;
    serde_json::from_slice(&plain).ok()
}

/// Without a cipher, a stored order stays closed.
fn read_deposit(row: &Record, cipher: Option<&Aes256Gcm>) -> Result<Deposit> {
    let payload = row.opt_text("payload")?.filter(|payload| !payload.is_empty());
    let unreadable = || row.unreadable("payload", "an order that this secret does not open");
    let order = cipher.zip(payload).map(|(cipher, payload)| unseal(cipher, &payload).ok_or_else(unreadable));
    Ok(Deposit {
        id: row.text("id")?,
        owner: row.parsed("owner")?,
        destination: row.text("destination")?,
        sats: row.parsed("sats")?,
        quoted_sol: row.text("quotedSol")?,
        pay_usd: row.opt_text("payUsd")?,
        receive_usd: row.opt_text("receiveUsd")?,
        state: row.name("state", DepositState::parse)?,
        created: row.int("created")?,
        order: order.transpose()?,
        attempts: row.int("attempts")?,
        message_id: row.opt_int("messageId")?,
    })
}

pub struct Journal {
    db: Db,
    cipher: Aes256Gcm,
}

impl Journal {
    /// `secret` is the API secret of FixedFloat. Only the same secret opens the stored orders.
    pub fn open(path: &Path, secret: &str) -> Result<Self> {
        Ok(Self { db: Db::open(path, Durability::FullRollback, upgrade)?, cipher: cipher(secret) })
    }

    /// Closes what the last run left open. Only the bot calls this, and once at the start: a
    /// request that was running can have an order, and a quote needs a fresh look.
    pub fn recover(&self) -> Result<()> {
        self.db.write(|tx| {
            run(tx, "UPDATE lightning_deposits SET state = 'unknown' WHERE state = 'creating'", [])?;
            run(tx, "UPDATE lightning_deposits SET state = 'expired' WHERE state = 'quoted'", [])?;
            Ok(())
        })
    }

    /// Base64 of the nonce, the tag and the encrypted JSON.
    fn seal(&self, order: &Order) -> Result<String> {
        const FAILED: StoreError = StoreError::Refused("The order cannot be encrypted");
        let plain = serde_json::to_vec(order).map_err(|_| FAILED)?;
        let nonce: [u8; NONCE_BYTES] = rand::random();
        let sealed = self.cipher.encrypt(&Nonce::from(nonce), plain.as_slice()).map_err(|_| FAILED)?;
        let (text, tag) = sealed.split_at_checked(plain.len()).ok_or(FAILED)?;
        Ok(BASE64_STANDARD.encode([&nonce, tag, text].concat()))
    }

    fn deposit_from(&self, row: &Record) -> Result<Deposit> {
        read_deposit(row, Some(&self.cipher))
    }

    fn one(&self, conn: &Connection, sql: &str, params: impl Params) -> Result<Option<Deposit>> {
        one(conn, "lightning_deposits", sql, params, |row| self.deposit_from(row))
    }

    fn rows(&self, sql: &str, params: impl Params) -> Result<Rows<Deposit>> {
        self.db.rows("lightning_deposits", sql, params, |row| self.deposit_from(row))
    }

    pub fn deposit(&self, id: &str) -> Result<Option<Deposit>> {
        self.one(&self.db.conn(), BY_ID, [id])
    }

    /// The deposit that a user has to finish before the next one. An old quote does not count.
    pub fn active(&self, owner: u64, now: i64) -> Result<Option<Deposit>> {
        let owner = owner.to_string();
        self.db.write(|tx| {
            let expire = "UPDATE lightning_deposits SET state = 'expired'
                WHERE owner = ? AND state = 'quoted' AND created < ?";
            run(tx, expire, params![owner, now - QUOTE_TTL_MS])?;
            let sql = "SELECT * FROM lightning_deposits
                WHERE owner = ? AND state IN ('quoted', 'creating', 'unknown', 'active', 'settling', 'emergency')
                ORDER BY created DESC LIMIT 1";
            self.one(tx, sql, [owner])
        })
    }

    /// Fails when the user has another quote or an unclear request.
    pub fn quote(&self, deposit: &NewDeposit, now: i64) -> Result<Deposit> {
        let id = new_id();
        self.db.write(|tx| {
            run(
                tx,
                "INSERT INTO lightning_deposits (
                    id, owner, destination, sats, quotedSol, state, created, payUsd, receiveUsd
                ) VALUES (?, ?, ?, ?, ?, 'quoted', ?, ?, ?)",
                params![
                    id,
                    deposit.owner.to_string(),
                    deposit.destination,
                    deposit.sats.to_string(),
                    deposit.quoted_sol,
                    now,
                    deposit.pay_usd,
                    deposit.receive_usd,
                ],
            )?;
            self.one(tx, BY_ID, [id])?.ok_or(StoreError::Refused("The new deposit is missing"))
        })
    }

    /// Accepts a quote. Only the caller that gets `true` may ask FixedFloat for an order.
    pub fn admit(&self, id: &str, owner: u64, now: i64) -> Result<bool> {
        let sql = "UPDATE lightning_deposits SET state = 'creating'
            WHERE id = ? AND owner = ? AND state = 'quoted' AND created >= ?";
        Ok(self.db.run(sql, params![id, owner.to_string(), now - QUOTE_TTL_MS])? == 1)
    }

    pub fn cancel_quote(&self, id: &str, owner: u64) -> Result<()> {
        let sql = "UPDATE lightning_deposits SET state = 'expired' WHERE id = ? AND owner = ? AND state = 'quoted'";
        self.db.run(sql, params![id, owner.to_string()])?;
        Ok(())
    }

    /// Stores what is known now. Without an order, the stored one stays. A new status of the
    /// order makes the deposit appear in [`Self::notifications`] again.
    pub fn update(
        &self,
        id: &str,
        state: DepositState,
        order: Option<&Order>,
        next_poll: i64,
        attempts: u32,
    ) -> Result<()> {
        self.db.write(|tx| self.store(tx, id, state, order, next_poll, attempts))
    }

    /// The same for a deposit that the bot checked. One that changed in the meantime stays as it
    /// is, because an operator can close it from another process.
    pub fn update_checked(
        &self,
        checked: &Deposit,
        state: DepositState,
        order: Option<&Order>,
        next_poll: i64,
        attempts: u32,
    ) -> Result<()> {
        self.db.write(|tx| match self.one(tx, BY_ID, [&checked.id])? {
            Some(now) if now.state == checked.state => self.store(tx, &checked.id, state, order, next_poll, attempts),
            _ => Ok(()),
        })
    }

    fn store(
        &self,
        tx: &Connection,
        id: &str,
        state: DepositState,
        order: Option<&Order>,
        next_poll: i64,
        attempts: u32,
    ) -> Result<()> {
        let payload = order.map(|order| self.seal(order)).transpose()?;
        let is_news = order.is_some_and(|order| {
            // An unreadable old order must not stop the new one.
            let old = self.one(tx, BY_ID, [id]).ok().flatten().and_then(|deposit| deposit.order);
            old.map(|old| old.status) != Some(order.status)
        });
        run(
            tx,
            "UPDATE lightning_deposits SET state = ?, payload = COALESCE(?, payload), nextPoll = ?, attempts = ?,
                notified = CASE WHEN ? THEN '' ELSE notified END
            WHERE id = ?",
            params![state, payload, next_poll, attempts, is_news, id],
        )?;
        Ok(())
    }

    /// Orders to check, the longest wait first.
    pub fn due(&self, now: i64) -> Result<Rows<Deposit>> {
        let sql = "SELECT * FROM lightning_deposits
            WHERE (state IN ('active', 'settling', 'emergency')
                    OR (state = 'expired' AND payload IS NOT NULL AND created > ?))
                AND nextPoll <= ?
            ORDER BY nextPoll";
        self.rows(sql, params![now - EXPIRED_CHECK_MS, now]).map(first_page)
    }

    /// Deposits whose message shows an old state, each with the ID of that message.
    pub fn notifications(&self) -> Result<Rows<(Deposit, i32)>> {
        let sql = "SELECT * FROM lightning_deposits
            WHERE state IN ('active', 'settling', 'completed', 'expired', 'emergency') AND notified <> state
                AND messageId IS NOT NULL";
        let read = |row: &Record| Ok((self.deposit_from(row)?, row.int("messageId")?));
        self.db.rows("lightning_deposits", sql, [], read).map(first_page)
    }

    /// Stores that the user sees `shown`. A deposit that changed in the meantime still needs its
    /// message.
    pub fn mark_notified(&self, shown: &Deposit) -> Result<()> {
        let news = |deposit: &Deposit| (deposit.state, deposit.order.as_ref().map(|order| order.status));
        self.db.write(|tx| {
            let deposit = self.one(tx, BY_ID, [&shown.id])?;
            if deposit.is_some_and(|deposit| news(&deposit) == news(shown)) {
                run(tx, "UPDATE lightning_deposits SET notified = state WHERE id = ?", [&shown.id])?;
            }
            Ok(())
        })
    }

    /// Another page took over the message, so it must not get news about deposits.
    pub fn detach_message(&self, owner: u64, message_id: i32) -> Result<()> {
        let sql = "UPDATE lightning_deposits SET messageId = NULL WHERE owner = ? AND messageId = ?";
        self.db.run(sql, params![owner.to_string(), message_id])?;
        Ok(())
    }

    pub fn remember_message(&self, id: &str, message_id: i32) -> Result<()> {
        self.db.run("UPDATE lightning_deposits SET messageId = ? WHERE id = ?", params![message_id, id])?;
        Ok(())
    }

    /// Deposits that only an operator can close, because no new one can start before.
    pub fn unresolved(&self) -> Result<Rows<Deposit>> {
        self.rows("SELECT * FROM lightning_deposits WHERE state IN ('unknown', 'settling', 'emergency')", [])
    }

    /// Closes one of them, so its owner can start again. `reason` is the evidence of the operator
    /// that no payment is open.
    pub fn abandon(&self, id: &str, reason: &str, now: i64) -> Result<()> {
        if js_trim(reason).is_empty() {
            return Err(StoreError::Refused("Recovery reason is required"));
        }
        self.db.write(|tx| {
            let sql = "UPDATE lightning_deposits SET state = 'failed'
                WHERE id = ? AND state IN ('unknown', 'settling', 'emergency')";
            if run(tx, sql, [id])? != 1 {
                return Err(StoreError::Refused("Only unknown, settling and emergency deposits can be closed"));
            }
            let audit = "INSERT INTO lightning_recovery_audit (deposit, reason, created) VALUES (?, ?, ?)";
            run(tx, audit, params![id, reason, now])?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    const NOW: i64 = 1_760_000_000_000;

    fn open(secret: &str, directory: &tempfile::TempDir) -> (Journal, Connection) {
        let path = directory.path().join("lightning.sqlite");
        (Journal::open(&path, secret).unwrap(), Connection::open(path).unwrap())
    }

    fn new_deposit(owner: u64) -> NewDeposit<'static> {
        NewDeposit { owner, destination: "wallet", sats: 1000, quoted_sol: "0.05", pay_usd: None, receive_usd: None }
    }

    fn order(status: OrderStatus) -> Order {
        let side = |code: &str| OrderSide {
            code: code.into(),
            amount: "1".into(),
            address: "address".into(),
            usd: None,
            tx: None,
        };
        Order {
            id: "ABC123".into(),
            token: Some("secret-token".into()),
            kind: OrderType::Float,
            status,
            time: OrderTime { expiration: 1 },
            from: side("BTCLN"),
            to: side("SOL"),
        }
    }

    #[test]
    fn the_file_is_private_and_every_commit_reaches_the_disk() {
        let directory = tempfile::tempdir().unwrap();
        let (journal, _) = open("secret", &directory);
        let path = directory.path().join("lightning.sqlite");
        assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
        let pragma = |name| -> String {
            let sql = format!("SELECT CAST((SELECT * FROM pragma_{name}) AS TEXT)");
            journal.db.conn().query_row(&sql, [], |row| row.get(0)).unwrap()
        };
        assert_eq!(["journal_mode", "synchronous"].map(pragma), ["delete", "2"]);
    }

    #[test]
    fn deposit_ids_fit_the_buttons() {
        let uuid = regex::Regex::new("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").unwrap();
        let ids: std::collections::HashSet<_> = (0..200).map(|_| new_id()).collect();
        assert_eq!(ids.len(), 200);
        assert!(ids.iter().all(|id| uuid.is_match(id)));
    }

    #[test]
    fn a_quote_can_be_accepted_once_and_for_one_minute() {
        let directory = tempfile::tempdir().unwrap();
        let (journal, _) = open("secret", &directory);
        let deposit = journal.quote(&new_deposit(7), NOW).unwrap();
        assert_eq!((deposit.state, deposit.sats, deposit.created), (DepositState::Quoted, 1000, NOW));
        assert!(journal.quote(&new_deposit(7), NOW).is_err(), "one open quote for each user");
        assert!(!journal.admit(&deposit.id, 7, NOW + QUOTE_TTL_MS + 1).unwrap());
        assert!(!journal.admit(&deposit.id, 8, NOW).unwrap());
        assert_eq!(journal.active(7, NOW + QUOTE_TTL_MS).unwrap().unwrap().state, DepositState::Quoted);
        assert!(journal.admit(&deposit.id, 7, NOW + QUOTE_TTL_MS).unwrap());
        assert!(!journal.admit(&deposit.id, 7, NOW).unwrap());
        assert_eq!(journal.active(7, NOW + 9 * QUOTE_TTL_MS).unwrap().unwrap().state, DepositState::Creating);
        let quote = journal.quote(&new_deposit(8), NOW).unwrap();
        assert_eq!(journal.active(8, NOW + QUOTE_TTL_MS + 1).unwrap(), None);
        assert_eq!(journal.deposit(&quote.id).unwrap().unwrap().state, DepositState::Expired);
    }

    #[test]
    fn an_expired_order_is_checked_for_a_week() {
        let directory = tempfile::tempdir().unwrap();
        let (journal, _) = open("secret", &directory);
        let deposit = journal.quote(&new_deposit(7), NOW).unwrap();
        let expire = |order| journal.update(&deposit.id, DepositState::Expired, order, NOW, 0).unwrap();
        expire(None);
        assert_eq!(journal.due(NOW).unwrap().len(), 0, "nothing to check without an order");
        expire(Some(&order(OrderStatus::Expired)));
        assert_eq!(journal.due(NOW - 1).unwrap().len(), 0);
        let week = 7 * 24 * 60 * 60 * 1000;
        assert_eq!(journal.due(NOW + week - 1).unwrap().len(), 1);
        assert_eq!(journal.due(NOW + week).unwrap().len(), 0);
    }

    #[test]
    fn a_message_that_another_page_took_over_gets_no_news() {
        let directory = tempfile::tempdir().unwrap();
        let (journal, _) = open("secret", &directory);
        let deposits = [(7, 4), (7, 5), (8, 4)].map(|(owner, message)| {
            let id = journal.quote(&new_deposit(owner), NOW).unwrap().id;
            journal.update(&id, DepositState::Active, Some(&order(OrderStatus::New)), NOW, 0).unwrap();
            journal.remember_message(&id, message).unwrap();
            id
        });
        journal.detach_message(7, 4).unwrap();
        let messages = deposits.map(|id| journal.deposit(&id).unwrap().unwrap().message_id);
        assert_eq!(messages, [None, Some(5), Some(4)]);
        assert_eq!(journal.notifications().unwrap().len(), 2);
    }

    #[test]
    fn orders_of_another_secret_do_not_stop_new_ones() {
        let directory = tempfile::tempdir().unwrap();
        let (old, _) = open("old", &directory);
        let add = |journal: &Journal, owner| {
            let deposit = journal.quote(&new_deposit(owner), NOW).unwrap();
            journal.update(&deposit.id, DepositState::Active, Some(&order(OrderStatus::New)), NOW, 0).unwrap();
            journal.remember_message(&deposit.id, 4).unwrap();
            deposit.id
        };
        let first = add(&old, 0);
        (1..21).for_each(|owner| drop(add(&old, owner)));
        let (new, _) = open("new", &directory);
        (21..43).for_each(|owner| drop(add(&new, owner)));
        let due = new.due(NOW).unwrap().iter().map(|row| row.is_ok()).collect::<Vec<_>>();
        let shown = new.notifications().unwrap().iter().map(|row| row.is_ok()).collect::<Vec<_>>();
        for rows in [due, shown] {
            assert_eq!(rows.iter().filter(|is_readable| !**is_readable).count(), 21);
            assert_eq!(rows.iter().filter(|is_readable| **is_readable).count(), 20);
        }
        let error = new.deposit(&first).unwrap_err().to_string();
        assert_eq!(error, "unreadable lightning_deposits.payload: an order that this secret does not open");
        // An unreadable order can still be replaced.
        new.update(&first, DepositState::Unknown, Some(&order(OrderStatus::New)), NOW, 0).unwrap();
        assert_eq!(new.unresolved().unwrap().len(), 1);
        assert!(new.deposit(&first).unwrap().unwrap().order.is_some());
    }

    #[test]
    fn broken_payloads_are_errors() {
        let directory = tempfile::tempdir().unwrap();
        let (journal, conn) = open("secret", &directory);
        let deposit = journal.quote(&new_deposit(7), NOW).unwrap();
        for payload in ["!", "AAAA", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]
        {
            conn.execute("UPDATE lightning_deposits SET payload = ?", [payload]).unwrap();
            assert!(journal.deposit(&deposit.id).is_err(), "{payload}");
        }
        conn.execute("UPDATE lightning_deposits SET payload = ''", []).unwrap();
        assert_eq!(journal.deposit(&deposit.id).unwrap().unwrap().order, None);
    }

    #[test]
    fn a_change_during_the_edit_of_the_message_still_gets_its_message() {
        let directory = tempfile::tempdir().unwrap();
        let (journal, _) = open("secret", &directory);
        let id = journal.quote(&new_deposit(7), NOW).unwrap().id;
        let update = |state, status| journal.update(&id, state, Some(&order(status)), NOW, 0).unwrap();
        journal.remember_message(&id, 4).unwrap();
        let notified = || {
            let shown = journal.deposit(&id).unwrap().unwrap();
            move |journal: &Journal| {
                journal.mark_notified(&shown).unwrap();
                journal.notifications().unwrap().is_empty()
            }
        };
        update(DepositState::Active, OrderStatus::New);
        assert!(notified()(&journal));
        update(DepositState::Active, OrderStatus::New);
        assert!(journal.notifications().unwrap().is_empty(), "nothing new");
        update(DepositState::Active, OrderStatus::Pending);
        let edit = notified();
        update(DepositState::Settling, OrderStatus::Done);
        assert!(!edit(&journal), "another state");
        update(DepositState::Active, OrderStatus::Pending);
        let edit = notified();
        update(DepositState::Active, OrderStatus::Exchange);
        assert!(!edit(&journal), "another status in the same state");
        assert!(notified()(&journal));
    }

    #[test]
    fn a_restart_leaves_no_running_request() {
        let directory = tempfile::tempdir().unwrap();
        let (journal, _) = open("secret", &directory);
        let running = journal.quote(&new_deposit(7), NOW).unwrap().id;
        journal.admit(&running, 7, NOW).unwrap();
        let quote = journal.quote(&new_deposit(8), NOW).unwrap().id;
        let states = |journal: &Journal| [&running, &quote].map(|id| journal.deposit(id).unwrap().unwrap().state);
        // The command of the operator opens the file while the bot runs.
        let (journal, _) = open("secret", &directory);
        assert_eq!(states(&journal), [DepositState::Creating, DepositState::Quoted]);
        journal.recover().unwrap();
        assert_eq!(states(&journal), [DepositState::Unknown, DepositState::Expired]);
    }

    #[test]
    fn closing_a_deposit_leaves_a_record() {
        let directory = tempfile::tempdir().unwrap();
        let (journal, conn) = open("secret", &directory);
        let id = journal.quote(&new_deposit(7), NOW).unwrap().id;
        let abandon = |id: &str, reason| journal.abandon(id, reason, NOW).map_err(|error| error.to_string());
        let refused = "Only unknown, settling and emergency deposits can be closed";
        assert_eq!(abandon(&id, " \n").unwrap_err(), "Recovery reason is required");
        assert_eq!(abandon(&id, "evidence").unwrap_err(), refused);
        for state in [DepositState::Unknown, DepositState::Settling, DepositState::Emergency] {
            journal.update(&id, state, None, NOW, 0).unwrap();
            assert_eq!(journal.unresolved().unwrap().len(), 1, "{state:?}");
            abandon(&id, "evidence").unwrap();
            assert_eq!(journal.deposit(&id).unwrap().unwrap().state, DepositState::Failed);
            assert_eq!(journal.active(7, NOW).unwrap(), None, "the owner can start again");
        }
        for state in [DepositState::Active, DepositState::Completed] {
            journal.update(&id, state, None, NOW, 0).unwrap();
            assert_eq!(journal.unresolved().unwrap().len(), 0, "{state:?}");
            assert_eq!(abandon(&id, "evidence").unwrap_err(), refused);
        }
        let audit = "SELECT group_concat(deposit || reason || created) FROM lightning_recovery_audit";
        let audit = conn.query_row(audit, [], |row| row.get::<_, String>(0)).unwrap();
        assert_eq!(audit, vec![format!("{id}evidence{NOW}"); 3].join(","));
    }

    #[test]
    fn a_deposit_that_was_closed_during_a_check_stays_closed() {
        let directory = tempfile::tempdir().unwrap();
        let (journal, _) = open("secret", &directory);
        let id = journal.quote(&new_deposit(7), NOW).unwrap().id;
        let state = || journal.deposit(&id).unwrap().unwrap().state;
        journal.update(&id, DepositState::Settling, None, NOW, 0).unwrap();
        let checked = journal.deposit(&id).unwrap().unwrap();
        let store = |new| journal.update_checked(&checked, new, None, NOW, 0).unwrap();
        store(DepositState::Settling);
        assert_eq!(state(), DepositState::Settling);
        journal.abandon(&id, "evidence", NOW).unwrap();
        store(DepositState::Settling);
        assert_eq!(state(), DepositState::Failed);
    }

    #[test]
    fn logs_do_not_show_the_token_of_an_order() {
        assert_eq!(format!("{:?}", order(OrderStatus::Done)), "Order { status: Done, .. }");
    }
}
