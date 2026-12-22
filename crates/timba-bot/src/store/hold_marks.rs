//! `hold-marks.sqlite`: the price of a token when the bot first saw it in a wallet.

use std::path::Path;

use rusqlite::{params, Connection};

use super::{readable, reader, Db, Durability, Layout, Result};

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS hold_marks (
    wallet TEXT NOT NULL,
    mint TEXT NOT NULL,
    price_usd REAL NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (wallet, mint)
);
";

fn upgrade(conn: &Connection) -> Result<()> {
    Ok(conn.execute_batch(TABLES)?)
}

pub(crate) fn layout() -> Layout {
    Layout { upgrade, readers: vec![reader("hold_marks", |row| Ok((row.text("mint")?, row.real("price_usd")?)))] }
}

pub struct HoldMarks(Db);

fn is_price(price: f64) -> bool {
    price > 0.0 && price.is_finite()
}

impl HoldMarks {
    pub fn open(path: &Path) -> Result<Self> {
        Db::open(path, Durability::Normal, upgrade).map(Self)
    }

    pub fn price(&self, wallet: &str, mint: &str) -> Result<Option<f64>> {
        let sql = "SELECT price_usd FROM hold_marks WHERE wallet = ? AND mint = ?";
        let price = self.0.one("hold_marks", sql, [wallet, mint], |row| row.real("price_usd"))?;
        Ok(price.filter(|price| is_price(*price)))
    }

    /// Keeps the first price of a token. A later one only replaces a price that nobody can use.
    pub fn set_price(&self, wallet: &str, mint: &str, price: f64, now: i64) -> Result<()> {
        if is_price(price) {
            self.0.run(
                "INSERT INTO hold_marks (wallet, mint, price_usd, seen_at) VALUES (?, ?, ?, ?)
                ON CONFLICT(wallet, mint) DO UPDATE SET price_usd = excluded.price_usd, seen_at = excluded.seen_at
                WHERE hold_marks.price_usd <= 0 OR hold_marks.price_usd > ?",
                params![wallet, mint, price, now, f64::MAX],
            )?;
        }
        Ok(())
    }

    pub fn mints(&self, wallet: &str) -> Result<Vec<String>> {
        let sql = "SELECT mint FROM hold_marks WHERE wallet = ?";
        self.0.rows("hold_marks", sql, [wallet], |row| row.text("mint")).map(readable)
    }

    pub fn delete(&self, wallet: &str, mint: &str) -> Result<()> {
        self.0.run("DELETE FROM hold_marks WHERE wallet = ? AND mint = ?", [wallet, mint])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stored_price_that_nobody_can_use_is_replaced() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("hold-marks.sqlite");
        let marks = HoldMarks::open(&path).unwrap();
        let conn = rusqlite::Connection::open(path).unwrap();
        for stored in ["0", "-1", "9e999"] {
            conn.execute(&format!("INSERT OR REPLACE INTO hold_marks VALUES ('w', 'm', {stored}, 1)"), []).unwrap();
            assert_eq!(marks.price("w", "m").unwrap(), None);
            for useless in [f64::NAN, f64::INFINITY, 0.0] {
                marks.set_price("w", "m", useless, 2).unwrap();
                assert_eq!(marks.price("w", "m").unwrap(), None);
            }
            marks.set_price("w", "m", f64::MAX, 2).unwrap();
            marks.set_price("w", "m", 3.0, 2).unwrap();
            assert_eq!(marks.price("w", "m").unwrap(), Some(f64::MAX));
        }
    }
}
