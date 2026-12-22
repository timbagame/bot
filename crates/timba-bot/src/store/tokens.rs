//! `tokens.sqlite`: the tokens that the bot knows.

use std::path::Path;

use rusqlite::{params, Connection};

use super::{add_columns, count, readable, reader, Db, Durability, Layout, Record, Result};
use crate::format::own_ticker;

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS known_tokens (
    token_mint TEXT PRIMARY KEY,
    token_ticker TEXT NOT NULL,
    decimals INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    token_program_id TEXT
);
";

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct KnownToken {
    pub token_mint: String,
    pub token_ticker: String,
    pub decimals: u8,
    /// The token program that owns the mint, once the bot has seen it.
    pub token_program_id: Option<String>,
}

fn read_token(row: &Record) -> Result<KnownToken> {
    let token_mint = row.text("token_mint")?;
    Ok(KnownToken {
        token_ticker: own_ticker(row.text("token_ticker")?, &token_mint),
        token_mint,
        decimals: row.int("decimals")?,
        token_program_id: row.opt_text("token_program_id")?,
    })
}

fn upgrade(conn: &Connection) -> Result<()> {
    conn.execute_batch(TABLES)?;
    add_columns(conn, "known_tokens", &["token_program_id TEXT"])
}

pub(crate) fn layout() -> Layout {
    Layout { upgrade, readers: vec![reader("known_tokens", read_token)] }
}

pub struct Tokens(Db);

impl Tokens {
    pub fn open(path: &Path) -> Result<Self> {
        Db::open(path, Durability::Normal, upgrade).map(Self)
    }

    /// Adds a token, or replaces the one with the same mint. Forgets its token program.
    pub fn add(&self, mint: &str, ticker: &str, decimals: u8, now: i64) -> Result<()> {
        self.0.run(
            "INSERT OR REPLACE INTO known_tokens (token_mint, token_ticker, decimals, added_at) VALUES (?, ?, ?, ?)",
            params![mint, ticker, decimals, now],
        )?;
        Ok(())
    }

    pub fn set_program(&self, mint: &str, program_id: Option<&str>) -> Result<()> {
        let sql = "UPDATE known_tokens SET token_program_id = ? WHERE token_mint = ?";
        self.0.run(sql, params![program_id, mint])?;
        Ok(())
    }

    /// Every token with this ticker. Ignores the case of ASCII letters only, as SQLite does.
    pub fn by_ticker(&self, ticker: &str) -> Result<Vec<KnownToken>> {
        let sql = "SELECT * FROM known_tokens WHERE UPPER(token_ticker) = UPPER(?)";
        self.0.rows("known_tokens", sql, [ticker], read_token).map(readable)
    }

    pub fn by_mint(&self, mint: &str) -> Result<Option<KnownToken>> {
        self.0.one("known_tokens", "SELECT * FROM known_tokens WHERE token_mint = ?", [mint], read_token)
    }

    /// Sorted by ticker.
    pub fn all(&self) -> Result<Vec<KnownToken>> {
        self.0.rows("known_tokens", "SELECT * FROM known_tokens ORDER BY token_ticker", [], read_token).map(readable)
    }

    pub fn remove(&self, mint: &str) -> Result<()> {
        self.0.run("DELETE FROM known_tokens WHERE token_mint = ?", [mint])?;
        Ok(())
    }

    pub fn count(&self) -> Result<u32> {
        count(&self.0.conn(), "SELECT COUNT(*) FROM known_tokens", [])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stored_ticker_of_sol_belongs_to_sol() {
        let directory = tempfile::tempdir().unwrap();
        let tokens = Tokens::open(&directory.path().join("tokens.sqlite")).unwrap();
        let wrapped = "So11111111111111111111111111111111111111112";
        for (mint, ticker, read) in
            [("Other", "$SOL", "TOKEN_OTHER"), (wrapped, "WSOL", "WSOL"), ("Wif", "$WIF", "$WIF")]
        {
            tokens.add(mint, ticker, 6, 1).unwrap();
            assert_eq!(tokens.by_mint(mint).unwrap().unwrap().token_ticker, read);
        }
    }
}
