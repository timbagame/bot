//! `swaps.sqlite`: swaps that are not finished. A row exists from the moment a user confirmed
//! until the user read the result, so a restart can finish every swap. A swap that pays the fees of
//! a game has a row too, until its result is known.

use std::path::Path;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use timba_protocol::Address;

use super::{readable, reader, Amount, Db, Durability, Layout, Record, Result, StoreError};
use crate::telegram::MessageRef;
use crate::tokens::Token;
use crate::wallet::Prepared;

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS open_swaps (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    chat_id INTEGER,
    message_id INTEGER,
    plan TEXT NOT NULL,
    signature TEXT,
    wire TEXT,
    blockhash TEXT,
    last_valid_block_height INTEGER,
    told INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
";

fn upgrade(conn: &Connection) -> Result<()> {
    Ok(conn.execute_batch(TABLES)?)
}

pub(crate) fn layout() -> Layout {
    Layout { upgrade, readers: vec![reader("open_swaps", read)] }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SwapKind {
    /// SOL to wrapped SOL.
    Wrap,
    /// Wrapped SOL to SOL.
    Unwrap,
    /// One token for another, through Jupiter.
    Swap,
}

/// The fee that the bot earns.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwapFee {
    pub mint: Option<Address>,
    pub amount: Option<u64>,
    pub bps: Option<u16>,
}

/// What the operator pays for the user, in lamports.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwapSponsor {
    pub estimate: u64,
    pub repayment: u64,
}

/// A swap as its messages and the history need it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwapPlan {
    pub kind: SwapKind,
    pub from: Token,
    pub to: Token,
    /// In base units, as all amounts.
    pub amount: u64,
    pub amount_out: u64,
    pub fee: SwapFee,
    pub sponsor: Option<SwapSponsor>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenSwap {
    /// The ID of the quote that the user confirmed, or the wallet of a swap for the fees of a game.
    pub id: String,
    /// The wallet of the user.
    pub owner: Address,
    /// The message that shows the swap. A swap for the fees of a game has none.
    pub at: Option<MessageRef>,
    pub plan: SwapPlan,
    /// The transaction, saved before it is sent. Without one, nothing was sent.
    pub signed: Option<Prepared>,
    /// The user may use the message for something else: it said that the result is not known yet, or
    /// Telegram did not say whether it shows the swap.
    pub told: bool,
    pub created_at: i64,
}

/// Enough of a swap to find out whether it is over, also when nobody can read the rest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Trace {
    pub signature: Option<String>,
    pub created_at: i64,
}

fn read_trace(row: &Record) -> Result<Trace> {
    Ok(Trace { signature: row.opt_text("signature")?, created_at: row.int("created_at")? })
}

fn read(row: &Record) -> Result<OpenSwap> {
    let unreadable = |_| StoreError::Unreadable { table: "open_swaps", column: "plan", found: "another plan" };
    let message = row.opt_int("chat_id")?.zip(row.opt_int("message_id")?);
    let signed = match row.opt_text("signature")? {
        None => None,
        Some(signature) => Some(Prepared {
            signature,
            wire: row.text("wire")?,
            blockhash: row.text("blockhash")?,
            last_valid_block_height: row.amount("last_valid_block_height")?,
        }),
    };
    Ok(OpenSwap {
        id: row.text("id")?,
        owner: row.parsed("owner")?,
        at: message.map(|(chat_id, message_id)| MessageRef { chat_id, message_id }),
        plan: serde_json::from_str(&row.text("plan")?).map_err(unreadable)?,
        signed,
        told: row.opt_flag("told")?.unwrap_or_default(),
        created_at: row.int("created_at")?,
    })
}

pub struct Swaps(Db);

impl Swaps {
    pub fn open(path: &Path) -> Result<Self> {
        Db::open(path, Durability::Full, upgrade).map(Self)
    }

    /// Stores a swap, or its newest state.
    pub fn save(&self, swap: &OpenSwap) -> Result<()> {
        let plan = serde_json::to_string(&swap.plan).map_err(|_| StoreError::Refused("the plan is not JSON"))?;
        let signed = swap.signed.as_ref();
        self.0.run(
            "INSERT OR REPLACE INTO open_swaps (
                id, owner, chat_id, message_id, plan, signature, wire, blockhash, last_valid_block_height, told,
                created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                swap.id,
                swap.owner.to_base58(),
                swap.at.map(|at| at.chat_id),
                swap.at.map(|at| at.message_id),
                plan,
                signed.map(|signed| &signed.signature),
                signed.map(|signed| &signed.wire),
                signed.map(|signed| &signed.blockhash),
                signed.map(|signed| Amount(signed.last_valid_block_height)),
                swap.told,
                swap.created_at,
            ],
        )?;
        Ok(())
    }

    /// From old to new.
    pub fn all(&self) -> Result<Vec<OpenSwap>> {
        let sql = "SELECT * FROM open_swaps ORDER BY created_at, id";
        self.0.rows("open_swaps", sql, [], read).map(readable)
    }

    pub fn get(&self, id: &str) -> Result<Option<OpenSwap>> {
        self.0.one("open_swaps", "SELECT * FROM open_swaps WHERE id = ?", [id], read)
    }

    pub fn trace(&self, id: &str) -> Result<Option<Trace>> {
        self.0.one("open_swaps", "SELECT * FROM open_swaps WHERE id = ?", [id], read_trace)
    }

    pub fn finish(&self, id: &str) -> Result<()> {
        self.0.run("DELETE FROM open_swaps WHERE id = ?", [id])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn swap(id: &str, created_at: i64) -> OpenSwap {
        let token = |mint: u8, ticker: &str, native: bool| Token {
            mint: Address([mint; 32]),
            ticker: ticker.into(),
            decimals: mint,
            native,
        };
        let plan = SwapPlan {
            kind: SwapKind::Swap,
            from: token(9, "SOL", true),
            to: token(6, "<USD>", false),
            amount: u64::MAX,
            amount_out: u64::MAX - 1,
            fee: SwapFee { mint: Some(Address([6; 32])), amount: Some(u64::MAX - 2), bps: Some(255) },
            sponsor: Some(SwapSponsor { estimate: 5_000, repayment: 7 }),
        };
        let at = Some(MessageRef { chat_id: -100, message_id: 5 });
        OpenSwap { id: id.into(), owner: Address([7; 32]), at, plan, signed: None, told: false, created_at }
    }

    #[test]
    fn a_swap_stays_until_it_is_finished() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("swaps.sqlite");
        let swaps = Swaps::open(&path).unwrap();
        let (mut new, mut old) = (swap("a", 20), swap("b", 10));
        old.at = None;
        swaps.save(&new).unwrap();
        swaps.save(&old).unwrap();
        assert_eq!(swaps.all().unwrap(), [old.clone(), new.clone()]);
        let prepared = |height: u64| Prepared {
            signature: "sig".into(),
            wire: "wire".into(),
            blockhash: "hash".into(),
            last_valid_block_height: height,
        };
        (new.signed, new.told) = (Some(prepared(1_150)), true);
        swaps.save(&new).unwrap();
        drop(swaps);

        let swaps = Swaps::open(&path).unwrap();
        assert_eq!(swaps.all().unwrap(), [old, new.clone()]);
        swaps.finish("b").unwrap();
        swaps.finish("unknown").unwrap();
        assert_eq!(swaps.all().unwrap(), [new]);
        swaps.finish("a").unwrap();
        assert!(swaps.all().unwrap().is_empty());
    }

    #[test]
    fn a_plan_that_nobody_understands_is_left_alone() {
        let directory = tempfile::tempdir().unwrap();
        let swaps = Swaps::open(&directory.path().join("swaps.sqlite")).unwrap();
        swaps.save(&swap("a", 1)).unwrap();
        swaps.save(&swap("b", 2)).unwrap();
        swaps.0.run("UPDATE open_swaps SET plan = '{}' WHERE id = 'a'", []).unwrap();
        assert_eq!(swaps.all().unwrap(), [swap("b", 2)]);
        assert_eq!(swaps.get("b").unwrap(), Some(swap("b", 2)));
        assert_eq!(swaps.get("c").unwrap(), None);
        assert!(matches!(swaps.get("a"), Err(StoreError::Unreadable { table: "open_swaps", column: "plan", .. })));
        assert_eq!(swaps.trace("a").unwrap(), Some(Trace { signature: None, created_at: 1 }));
        swaps.0.run("UPDATE open_swaps SET signature = 'sig' WHERE id = 'a'", []).unwrap();
        assert_eq!(swaps.trace("a").unwrap(), Some(Trace { signature: Some("sig".into()), created_at: 1 }));
        assert_eq!(swaps.trace("c").unwrap(), None);
    }
}
