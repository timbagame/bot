//! `swaps.sqlite`: swaps that are not finished. A row exists from the moment a user confirmed
//! until the user read the result, so a restart can finish every swap.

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
    user_id TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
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
    /// The ID of the quote that the user confirmed.
    pub id: String,
    pub user: u64,
    /// The message that shows the swap.
    pub at: MessageRef,
    pub plan: SwapPlan,
    /// The transaction, saved before it is sent. Without one, nothing was sent.
    pub signed: Option<Prepared>,
    /// The user read that the result is not known yet.
    pub told: bool,
    pub created_at: i64,
}

fn read(row: &Record) -> Result<OpenSwap> {
    let unreadable = |_| StoreError::Unreadable { table: "open_swaps", column: "plan", found: "another plan" };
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
        user: row.parsed("user_id")?,
        at: MessageRef { chat_id: row.int("chat_id")?, message_id: row.int("message_id")? },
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
                id, user_id, chat_id, message_id, plan, signature, wire, blockhash, last_valid_block_height, told,
                created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                swap.id,
                swap.user.to_string(),
                swap.at.chat_id,
                swap.at.message_id,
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

    pub fn finish(&self, id: &str) -> Result<()> {
        self.0.run("DELETE FROM open_swaps WHERE id = ?", [id])?;
        Ok(())
    }
}
