//! `transaction-history.sqlite`: the swaps, the income of the bot and the state of its backfill.

use std::path::Path;

use rusqlite::{params, Connection};

use super::{add_columns, clip, readable, reader, Amount, Db, Durability, Layout, Record, Result};

/// Nothing reads `transaction_history`, but its table belongs to the file.
const TABLES: &str = "
CREATE TABLE IF NOT EXISTS transaction_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    transaction_type TEXT NOT NULL,
    signature TEXT NOT NULL UNIQUE,
    from_token TEXT NOT NULL,
    to_token TEXT NOT NULL,
    amount_in TEXT NOT NULL,
    amount_out TEXT,
    price_impact TEXT,
    fee TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING',
    timestamp INTEGER NOT NULL,
    network TEXT DEFAULT 'mainnet',
    block_height INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_user_timestamp ON transaction_history(user_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_signature ON transaction_history(signature);
CREATE INDEX IF NOT EXISTS idx_type_user ON transaction_history(transaction_type, user_id);
CREATE TABLE IF NOT EXISTS swap_stats (
    signature TEXT PRIMARY KEY,
    wallet TEXT NOT NULL,
    input_mint TEXT NOT NULL,
    output_mint TEXT NOT NULL,
    fee_mint TEXT,
    input_ticker TEXT NOT NULL,
    output_ticker TEXT NOT NULL,
    amount_in TEXT NOT NULL,
    amount_out TEXT,
    referral_applied INTEGER NOT NULL DEFAULT 0,
    fee_amount TEXT,
    fee_bps INTEGER,
    sponsor_cost_lamports TEXT,
    sponsor_reimbursement_lamports TEXT,
    sponsor_cost_estimated INTEGER,
    timestamp INTEGER NOT NULL,
    network TEXT NOT NULL DEFAULT 'mainnet',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_swap_stats_timestamp ON swap_stats(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_swap_stats_wallet ON swap_stats(wallet);
CREATE INDEX IF NOT EXISTS idx_swap_stats_fee_mint ON swap_stats(fee_mint);
CREATE TABLE IF NOT EXISTS finance_events (
    event_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    category TEXT NOT NULL,
    kind TEXT NOT NULL,
    signature TEXT NOT NULL,
    account TEXT,
    mint TEXT NOT NULL,
    amount_raw TEXT NOT NULL,
    network_fee_lamports TEXT,
    timestamp INTEGER NOT NULL,
    slot INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_finance_events_period ON finance_events(timestamp, category, kind);
CREATE TABLE IF NOT EXISTS finance_backfill_state (
    source_key TEXT PRIMARY KEY,
    source_type TEXT NOT NULL,
    address TEXT NOT NULL,
    before_signature TEXT,
    start_time_ms INTEGER NOT NULL,
    completed INTEGER NOT NULL DEFAULT 0,
    processed_transactions INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_finance_backfill_pending ON finance_backfill_state(completed, updated_at);
";

const ADDED_COLUMNS: &[&str] = &[
    "fee_amount TEXT",
    "fee_bps INTEGER",
    "sponsor_cost_lamports TEXT",
    "sponsor_reimbursement_lamports TEXT",
    "sponsor_cost_estimated INTEGER",
];

/// A finished swap to record. Amounts are in base units.
#[derive(Debug, Clone, Copy)]
pub struct NewSwap<'a> {
    pub signature: &'a str,
    pub wallet: &'a str,
    pub input_mint: &'a str,
    pub output_mint: &'a str,
    pub fee_mint: Option<&'a str>,
    pub input_ticker: &'a str,
    pub output_ticker: &'a str,
    pub amount_in: u64,
    pub amount_out: Option<u64>,
    /// The bot earned a fee.
    pub referral_applied: bool,
    pub fee_amount: Option<u64>,
    pub fee_bps: Option<u32>,
    /// Set when the bot paid the network fee for the user.
    pub sponsor: Option<Sponsor>,
    pub network: &'a str,
}

/// What the bot paid for a swap of a user, in lamports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sponsor {
    pub cost: Option<u64>,
    pub reimbursement: Option<u64>,
    /// The cost comes from the quote and not from the transaction.
    pub estimated: bool,
}

/// A swap of a wallet.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct Swap {
    pub signature: String,
    pub input_mint: String,
    pub output_mint: String,
    pub input_ticker: String,
    pub output_ticker: String,
    pub amount_in: u64,
    pub amount_out: Option<u64>,
    pub timestamp: i64,
}

names! {
    pub enum FinanceSource {
        Program = "program",
        Jupiter = "jupiter",
        Sweeper = "sweeper",
    }
}

names! {
    pub enum FinanceCategory {
        GameFee = "game_fee",
        SwapFee = "swap_fee",
    }
}

names! {
    pub enum FinanceKind {
        Earned = "earned",
        /// Moved to the wallet of the operator.
        Claimed = "claimed",
    }
}

/// Income of the bot.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct FinanceEvent {
    pub event_id: String,
    pub source: FinanceSource,
    pub category: FinanceCategory,
    pub kind: FinanceKind,
    pub signature: String,
    pub account: Option<String>,
    pub mint: String,
    pub amount_raw: u64,
    pub network_fee_lamports: Option<u64>,
    pub timestamp: i64,
    pub slot: Option<u64>,
}

names! {
    pub enum BackfillType {
        /// Finds the fee accounts, which become sources of their own.
        Discovery = "discovery",
        Program = "program",
        Jupiter = "jupiter",
    }
}

/// An account whose old transactions the backfill reads, from new to old.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct BackfillSource {
    pub source_key: String,
    pub source_type: BackfillType,
    pub address: String,
    /// The last transaction that was read. A finished source goes on from it to newer ones.
    pub before_signature: Option<String>,
    pub start_time_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct BackfillProgress {
    pub total_sources: u32,
    pub completed_sources: u32,
    pub processed_transactions: u32,
    pub last_error: Option<String>,
}

/// How often swaps used a token.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct TokenUse {
    pub mint: String,
    pub input_swaps: u32,
    pub output_swaps: u32,
    pub fee_mint_selections: u32,
    pub last_traded_at: i64,
}

fn read_swap(row: &Record) -> Result<Swap> {
    Ok(Swap {
        signature: row.text("signature")?,
        input_mint: row.text("input_mint")?,
        output_mint: row.text("output_mint")?,
        input_ticker: row.text("input_ticker")?,
        output_ticker: row.text("output_ticker")?,
        amount_in: row.parsed("amount_in")?,
        amount_out: row.opt_parsed("amount_out")?,
        timestamp: row.int("timestamp")?,
    })
}

fn read_sponsor(row: &Record) -> Result<Sponsor> {
    Ok(Sponsor {
        cost: row.opt_parsed("sponsor_cost_lamports")?,
        reimbursement: row.opt_parsed("sponsor_reimbursement_lamports")?,
        estimated: row.opt_flag("sponsor_cost_estimated")?.unwrap_or(false),
    })
}

fn read_backfill(row: &Record) -> Result<BackfillSource> {
    Ok(BackfillSource {
        source_key: row.text("source_key")?,
        source_type: row.name("source_type", BackfillType::parse)?,
        address: row.text("address")?,
        before_signature: row.opt_text("before_signature")?,
        start_time_ms: row.int("start_time_ms")?,
    })
}

fn read_event(row: &Record) -> Result<FinanceEvent> {
    Ok(FinanceEvent {
        event_id: row.text("event_id")?,
        source: row.name("source", FinanceSource::parse)?,
        category: row.name("category", FinanceCategory::parse)?,
        kind: row.name("kind", FinanceKind::parse)?,
        signature: row.text("signature")?,
        account: row.opt_text("account")?,
        mint: row.text("mint")?,
        amount_raw: row.parsed("amount_raw")?,
        network_fee_lamports: row.opt_parsed("network_fee_lamports")?,
        timestamp: row.int("timestamp")?,
        slot: row.opt_int("slot")?,
    })
}

fn upgrade(conn: &Connection) -> Result<()> {
    conn.execute_batch(TABLES)?;
    add_columns(conn, "swap_stats", ADDED_COLUMNS)
}

pub(crate) fn layout() -> Layout {
    let readers = vec![
        reader("swap_stats", |row| Ok((read_swap(row)?, read_sponsor(row)?))),
        reader("finance_events", read_event),
        reader("finance_backfill_state", read_backfill),
    ];
    Layout { upgrade, readers }
}

pub struct History(Db);

impl History {
    pub fn open(path: &Path) -> Result<Self> {
        Db::open(path, Durability::Normal, upgrade).map(Self)
    }

    /// Records a swap once.
    pub fn record_swap(&self, swap: &NewSwap, now: i64) -> Result<()> {
        let text = |amount: Option<u64>| amount.map(|amount| amount.to_string());
        let sponsor_cost = swap.sponsor.and_then(|sponsor| sponsor.cost);
        let reimbursement = swap.sponsor.and_then(|sponsor| sponsor.reimbursement);
        let estimated = swap.sponsor.map(|sponsor| sponsor.estimated);
        self.0.run(
            "INSERT OR IGNORE INTO swap_stats (
                signature, wallet, input_mint, output_mint, fee_mint, input_ticker, output_ticker, amount_in,
                amount_out, referral_applied, fee_amount, fee_bps, sponsor_cost_lamports,
                sponsor_reimbursement_lamports, sponsor_cost_estimated, timestamp, network
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                swap.signature,
                swap.wallet,
                swap.input_mint,
                swap.output_mint,
                swap.fee_mint,
                swap.input_ticker,
                swap.output_ticker,
                swap.amount_in.to_string(),
                text(swap.amount_out),
                swap.referral_applied,
                text(swap.fee_amount),
                swap.fee_bps,
                text(sponsor_cost),
                text(reimbursement),
                estimated,
                now,
                swap.network,
            ],
        )?;
        Ok(())
    }

    /// From old to new.
    pub fn swaps(&self, wallet: &str) -> Result<Vec<Swap>> {
        let sql = "SELECT * FROM swap_stats WHERE wallet = ? ORDER BY timestamp ASC";
        self.0.rows("swap_stats", sql, [wallet], read_swap).map(readable)
    }

    /// What the bot paid for the swaps that earned a fee, from `start` until before `end`.
    pub fn sponsored(&self, start: i64, end: i64) -> Result<Vec<Sponsor>> {
        let sql = "SELECT sponsor_cost_lamports, sponsor_reimbursement_lamports, sponsor_cost_estimated
            FROM swap_stats
            WHERE referral_applied = 1 AND fee_mint IS NOT NULL AND timestamp >= ? AND timestamp < ?
            ORDER BY timestamp DESC";
        self.0.rows("swap_stats", sql, [start, end], read_sponsor).map(readable)
    }

    /// Records income once.
    pub fn record_event(&self, event: &FinanceEvent) -> Result<()> {
        let network_fee = event.network_fee_lamports.map(|fee| fee.to_string());
        self.0.run(
            "INSERT OR IGNORE INTO finance_events (
                event_id, source, category, kind, signature, account, mint, amount_raw, network_fee_lamports,
                timestamp, slot
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                event.event_id,
                event.source,
                event.category,
                event.kind,
                event.signature,
                event.account,
                event.mint,
                event.amount_raw.to_string(),
                network_fee,
                event.timestamp,
                event.slot.map(Amount),
            ],
        )?;
        Ok(())
    }

    /// The income from `start` until before `end`, from new to old.
    pub fn events(&self, start: i64, end: i64) -> Result<Vec<FinanceEvent>> {
        let sql = "SELECT * FROM finance_events WHERE timestamp >= ? AND timestamp < ? ORDER BY timestamp DESC";
        self.0.rows("finance_events", sql, [start, end], read_event).map(readable)
    }

    /// Adds a source once. A known source keeps its progress.
    pub fn add_backfill(&self, key: &str, kind: BackfillType, address: &str, start: i64, now: i64) -> Result<()> {
        self.0.run(
            "INSERT OR IGNORE INTO finance_backfill_state (source_key, source_type, address, start_time_ms, updated_at)
            VALUES (?, ?, ?, ?, ?)",
            params![key, kind, address, start, now],
        )?;
        Ok(())
    }

    /// The unfinished source that waited longest.
    pub fn next_backfill(&self) -> Result<Option<BackfillSource>> {
        let sql = "SELECT * FROM finance_backfill_state WHERE completed = 0
            ORDER BY updated_at ASC, source_key ASC LIMIT 1";
        self.0.one("finance_backfill_state", sql, [], read_backfill)
    }

    /// Every source, also the finished ones.
    pub fn backfills(&self) -> Result<Vec<BackfillSource>> {
        let sql = "SELECT * FROM finance_backfill_state ORDER BY source_key ASC";
        self.0.rows("finance_backfill_state", sql, [], read_backfill).map(readable)
    }

    /// Stores how far the backfill of a source is, and `processed` more transactions.
    pub fn advance_backfill(
        &self,
        key: &str,
        before_signature: Option<&str>,
        completed: bool,
        processed: u32,
        now: i64,
    ) -> Result<()> {
        self.0.run(
            "UPDATE finance_backfill_state
            SET before_signature = ?, completed = ?, processed_transactions = processed_transactions + ?,
                last_error = NULL, updated_at = ?
            WHERE source_key = ?",
            params![before_signature, completed, processed, now, key],
        )?;
        Ok(())
    }

    /// Stores an error. The source goes to the end of the queue.
    pub fn record_backfill_error(&self, key: &str, error: &str, now: i64) -> Result<()> {
        let sql = "UPDATE finance_backfill_state SET last_error = ?, updated_at = ? WHERE source_key = ?";
        self.0.run(sql, params![clip(error, 500), now, key])?;
        Ok(())
    }

    pub fn backfill_progress(&self) -> Result<BackfillProgress> {
        let sql = "SELECT COUNT(*) AS total, COALESCE(SUM(completed), 0) AS completed,
                COALESCE(SUM(processed_transactions), 0) AS processed,
                (SELECT last_error FROM finance_backfill_state WHERE last_error IS NOT NULL
                    ORDER BY updated_at DESC LIMIT 1) AS last_error
            FROM finance_backfill_state";
        let progress = self.0.one("finance_backfill_state", sql, [], |row| {
            Ok(BackfillProgress {
                total_sources: row.int("total")?,
                completed_sources: row.int("completed")?,
                processed_transactions: row.int("processed")?,
                last_error: row.opt_text("last_error")?,
            })
        });
        Ok(progress?.unwrap_or_default())
    }

    /// The use of every swapped token. The tokens that the bot takes fees in come first.
    pub fn token_uses(&self) -> Result<Vec<TokenUse>> {
        let sql = "WITH mints AS (
                SELECT input_mint AS mint FROM swap_stats
                UNION SELECT output_mint FROM swap_stats
                UNION SELECT fee_mint FROM swap_stats WHERE fee_mint IS NOT NULL
            )
            SELECT mint,
                (SELECT COUNT(*) FROM swap_stats WHERE input_mint = mint) AS inputs,
                (SELECT COUNT(*) FROM swap_stats WHERE output_mint = mint) AS outputs,
                (SELECT COUNT(*) FROM swap_stats WHERE fee_mint = mint AND referral_applied = 1) AS fees,
                (SELECT MAX(timestamp) FROM swap_stats
                    WHERE input_mint = mint OR output_mint = mint OR fee_mint = mint) AS last_traded_at
            FROM mints ORDER BY fees DESC, inputs + outputs DESC, last_traded_at DESC";
        let uses = self.0.rows("swap_stats", sql, [], |row| {
            Ok(TokenUse {
                mint: row.text("mint")?,
                input_swaps: row.int("inputs")?,
                output_swaps: row.int("outputs")?,
                fee_mint_selections: row.int("fees")?,
                last_traded_at: row.int("last_traded_at")?,
            })
        });
        uses.map(readable)
    }
}
