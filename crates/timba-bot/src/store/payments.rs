//! `wallet_payments` in `transaction-history.sqlite`: the payments that users asked for, each one
//! from before the bot pays until its user saw the result.
//!
//! Telegram can send an update again, also after a crash. An action is claimed once, so the second
//! update finds what became of the first.

use std::path::Path;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use super::{one, readable, reader, run, Db, Durability, Layout, Record, Result, StoreError};
use crate::telegram::MessageRef;
use crate::wallet::Prepared;

/// `progress` is the JSON of [`Progress`].
const TABLES: &str = "
CREATE TABLE IF NOT EXISTS wallet_payments (
    action TEXT PRIMARY KEY,
    claimed_at INTEGER NOT NULL,
    finished INTEGER NOT NULL DEFAULT 0,
    progress TEXT NOT NULL
);
";

/// How far a payment came.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Progress {
    /// The message that shows the payment.
    pub message: Option<MessageRef>,
    /// The message is a menu of the wallet.
    pub menu: bool,
    pub tip: Option<Tip>,
    /// Set before the transaction is sent.
    pub sent: Option<Sent>,
    /// The user read that nobody knows the result yet, or nobody knows what the menu shows. Once the
    /// user presses something in the menu, the end comes in a new message.
    pub unclear: bool,
    /// The user may not have read yet that nobody knows the result.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub untold: bool,
    /// Set before the user sees it.
    pub ending: Option<Ending>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tip {
    pub from: u64,
    pub to: u64,
    /// HTML for the person who gets the tip.
    pub notice: String,
    /// `None` in a payment from before the lists of tips.
    pub details: Option<TipDetails>,
}

/// What `/tips` and `/tipboard` show about a tip.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TipDetails {
    /// Where the sender used the command.
    pub chat_id: i64,
    pub sender_name: String,
    pub recipient_name: String,
    /// In base units.
    pub amount: u64,
    pub ticker: String,
    pub decimals: u8,
    /// The value in dollars at the time of the tip. `None` without a price.
    pub usd: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sent {
    pub transaction: Prepared,
    /// When it was signed, in milliseconds.
    pub at: i64,
    /// HTML for the user once it is confirmed.
    pub receipt: String,
}

/// What became of a payment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ending {
    pub paid: bool,
    /// HTML for the user.
    pub text: String,
}

/// A claimed payment.
#[derive(Debug, Clone, PartialEq)]
pub struct Claim {
    pub claimed_at: i64,
    /// The user saw the result, or can no longer see it.
    pub finished: bool,
    pub progress: Progress,
}

impl Claim {
    /// The payment was sent or has an end. Without a transaction, nothing was paid before the bot
    /// stopped.
    pub fn is_made(&self) -> bool {
        self.finished || self.progress.sent.is_some() || self.progress.ending.is_some()
    }
}

fn read_claim(row: &Record) -> Result<Claim> {
    let progress = serde_json::from_str(&row.text("progress")?);
    Ok(Claim {
        claimed_at: row.int("claimed_at")?,
        finished: row.opt_flag("finished")?.unwrap_or(false),
        progress: progress.map_err(|_| row.unreadable("progress", "JSON of another version"))?,
    })
}

fn json(progress: &Progress) -> Result<String> {
    serde_json::to_string(progress).map_err(|_| StoreError::Refused("the progress of a payment has no JSON"))
}

fn upgrade(conn: &Connection) -> Result<()> {
    Ok(conn.execute_batch(TABLES)?)
}

/// The layout of the whole file, which this table shares with [`super::history`].
pub(crate) fn layout() -> Layout {
    let mut readers = super::history::layout().readers;
    readers.push(reader("wallet_payments", read_claim));
    let upgrade = |conn: &Connection| {
        (super::history::layout().upgrade)(conn)?;
        upgrade(conn)
    };
    Layout { upgrade, readers }
}

/// Opens the file so that a commit of this connection survives a power cut. The rest of the file
/// can lose its last commits, and it keeps its permissions, so this is not [`Durability::Full`].
pub(super) fn open_synced(path: &Path, upgrade: impl FnOnce(&Connection) -> Result<()>) -> Result<Db> {
    let db = Db::open(path, Durability::Normal, upgrade)?;
    db.conn().execute_batch("PRAGMA synchronous = FULL;")?;
    Ok(db)
}

pub struct Payments(Db);

impl Payments {
    /// A claim that a power cut undoes could be paid twice.
    pub fn open(path: &Path) -> Result<Self> {
        open_synced(path, upgrade).map(Self)
    }

    /// Claims an action, which then has this progress. When it was claimed before, nothing changes
    /// and the earlier claim comes back.
    pub fn claim(&self, action: &str, progress: &Progress, now: i64) -> Result<Option<Claim>> {
        self.0.write(|tx| {
            let sql = "INSERT OR IGNORE INTO wallet_payments (action, claimed_at, progress) VALUES (?, ?, ?)";
            if run(tx, sql, params![action, now, json(progress)?])? == 1 {
                return Ok(None);
            }
            load(tx, action)
        })
    }

    pub fn get(&self, action: &str) -> Result<Option<Claim>> {
        load(&self.0.conn(), action)
    }

    /// Stores the progress of a claimed action. An action that is not claimed is an error, so that
    /// nothing is paid without a record.
    pub fn save(&self, action: &str, progress: &Progress) -> Result<()> {
        let sql = "UPDATE wallet_payments SET progress = ? WHERE action = ? AND finished = 0";
        match self.0.run(sql, params![json(progress)?, action])? {
            0 => Err(StoreError::Refused("the payment is not claimed")),
            _ => Ok(()),
        }
    }

    /// Nothing is left to do for this action. It stays claimed.
    pub fn finish(&self, action: &str) -> Result<()> {
        self.0.run("UPDATE wallet_payments SET finished = 1 WHERE action = ?", [action])?;
        Ok(())
    }

    /// Forgets a claim, so that a test can use its action again.
    #[cfg(test)]
    pub fn release(&self, action: &str) -> Result<()> {
        self.0.run("DELETE FROM wallet_payments WHERE action = ?", [action])?;
        Ok(())
    }

    /// The actions that are not finished, from old to new.
    pub fn open_actions(&self) -> Result<Vec<String>> {
        let sql = "SELECT action FROM wallet_payments WHERE finished = 0 ORDER BY claimed_at, action";
        self.0.rows("wallet_payments", sql, [], |row| row.text("action")).map(readable)
    }

    /// Forgets the finished actions from before this time.
    pub fn forget_finished(&self, before: i64) -> Result<()> {
        self.0.run("DELETE FROM wallet_payments WHERE finished = 1 AND claimed_at < ?", [before])?;
        Ok(())
    }
}

fn load(conn: &Connection, action: &str) -> Result<Option<Claim>> {
    one(conn, "wallet_payments", "SELECT * FROM wallet_payments WHERE action = ?", [action], read_claim)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::history::History;

    fn open() -> (tempfile::TempDir, Payments) {
        let directory = tempfile::tempdir().unwrap();
        let payments = Payments::open(&directory.path().join("transaction-history.sqlite")).unwrap();
        (directory, payments)
    }

    fn progress() -> Progress {
        Progress {
            message: Some(MessageRef { chat_id: -100, message_id: 5 }),
            menu: true,
            tip: Some(Tip {
                from: 7,
                to: 8,
                notice: "a tip".into(),
                details: Some(TipDetails {
                    chat_id: -100,
                    sender_name: "@ana".into(),
                    recipient_name: "Bob".into(),
                    amount: u64::MAX,
                    ticker: "TIMBA".into(),
                    decimals: 6,
                    usd: Some(9.99999983),
                }),
            }),
            sent: Some(Sent {
                transaction: Prepared {
                    signature: "Sig".into(),
                    wire: "AA==".into(),
                    blockhash: "Hash".into(),
                    last_valid_block_height: 9,
                },
                at: 3,
                receipt: "done".into(),
            }),
            unclear: true,
            untold: true,
            ending: Some(Ending { paid: true, text: "done".into() }),
        }
    }

    #[test]
    fn a_tip_of_an_older_version_can_be_read() {
        let (directory, payments) = open();
        let tip = Tip { from: 7, to: 8, notice: "a tip".into(), details: None };
        payments.claim("a", &Progress { tip: Some(tip.clone()), ..Progress::default() }, 1).unwrap();
        let file = Connection::open(directory.path().join("transaction-history.sqlite")).unwrap();
        let sql = "UPDATE wallet_payments SET progress = json_remove(progress, '$.tip.details')";
        file.execute_batch(sql).unwrap();
        let stored: String = file.query_row("SELECT progress FROM wallet_payments", [], |row| row.get(0)).unwrap();
        assert!(stored.contains("a tip") && !stored.contains("details") && !stored.contains("untold"), "{stored}");
        assert_eq!(payments.get("a").unwrap().unwrap().progress, Progress { tip: Some(tip), ..Progress::default() });
    }

    #[test]
    fn an_action_is_claimed_once() {
        let (directory, payments) = open();
        assert_eq!(payments.claim("a", &Progress::default(), 1).unwrap(), None);
        let claim = Claim { claimed_at: 1, finished: false, progress: Progress::default() };
        assert_eq!(payments.claim("a", &progress(), 2).unwrap(), Some(claim.clone()));
        payments.save("a", &progress()).unwrap();
        // Another process sees the same.
        let payments = Payments::open(&directory.path().join("transaction-history.sqlite")).unwrap();
        let claim = Claim { progress: progress(), ..claim };
        assert_eq!(payments.get("a").unwrap(), Some(claim.clone()));
        payments.finish("a").unwrap();
        assert_eq!(payments.claim("a", &Progress::default(), 3).unwrap(), Some(Claim { finished: true, ..claim }));
    }

    #[test]
    fn only_a_claimed_payment_has_progress() {
        let (_directory, payments) = open();
        let refused = |action| payments.save(action, &progress()).unwrap_err().to_string();
        assert_eq!(refused("a"), "the payment is not claimed");
        payments.claim("a", &progress(), 1).unwrap();
        payments.finish("a").unwrap();
        assert_eq!(refused("a"), "the payment is not claimed");
        payments.release("a").unwrap();
        assert_eq!(payments.claim("a", &progress(), 2).unwrap(), None);
    }

    #[test]
    fn finished_actions_are_kept_for_a_while() {
        let (_directory, payments) = open();
        for (action, at) in [("late", 9), ("b", 2), ("a", 2), ("old", 1), ("older", 0)] {
            payments.claim(action, &Progress::default(), at).unwrap();
        }
        assert_eq!(payments.open_actions().unwrap(), ["older", "old", "a", "b", "late"]);
        for action in ["old", "a"] {
            payments.finish(action).unwrap();
        }
        payments.forget_finished(2).unwrap();
        assert_eq!(payments.open_actions().unwrap(), ["older", "b", "late"]);
        assert!(payments.get("old").unwrap().is_none());
        assert!(payments.get("a").unwrap().unwrap().finished);
    }

    #[test]
    fn a_commit_survives_a_power_cut_and_the_file_stays_readable() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("transaction-history.sqlite");
        drop(History::open(&path).unwrap());
        let mode = || std::fs::metadata(&path).unwrap().permissions().mode();
        let before = mode();
        let payments = Payments::open(&path).unwrap();
        assert_eq!(mode(), before);
        let level: i64 = payments.0.conn().query_row("PRAGMA synchronous", [], |row| row.get(0)).unwrap();
        assert_eq!(level, 2, "FULL");
    }

    #[test]
    fn progress_of_another_version_is_unreadable() {
        let (_directory, payments) = open();
        payments.0.run("INSERT INTO wallet_payments VALUES ('a', 1, 0, '[]')", []).unwrap();
        let error = payments.get("a").unwrap_err().to_string();
        assert_eq!(error, "unreadable wallet_payments.progress: JSON of another version");
    }
}
