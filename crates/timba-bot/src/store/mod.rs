//! The bot's SQLite files.
//!
//! The files are older than this program, and an earlier image must be able to open them again. So
//! tables, columns and stored values stay as they are. The first bot was written in TypeScript,
//! which has one number type: a column can hold a whole number as REAL, and values from 2^53 up
//! were rounded before they were stored.

/// An enum that a column stores as text.
macro_rules! names {
    ($(#[$about:meta])* pub enum $name:ident { $($(#[$note:meta])* $variant:ident = $text:literal,)+ }) => {
        $(#[$about])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum $name {
            $($(#[$note])* $variant,)+
        }

        impl $name {
            pub fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $text,)+
                }
            }

            pub fn parse(name: &str) -> Option<Self> {
                [$(Self::$variant,)+].into_iter().find(|value| value.as_str() == name)
            }
        }

        impl rusqlite::ToSql for $name {
            fn to_sql(&self, column: rusqlite::types::Assign) -> rusqlite::Result<()> {
                self.as_str().to_sql(column)
            }
        }

        #[cfg(test)]
        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
                serializer.serialize_str(self.as_str())
            }
        }

        #[cfg(test)]
        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
                let name = <String as serde::Deserialize>::deserialize(deserializer)?;
                Self::parse(&name).ok_or_else(|| serde::de::Error::custom(name))
            }
        }
    };
}

pub mod chats;
pub mod evm;
pub mod faucets;
pub mod games;
pub mod history;
pub mod hold_marks;
pub mod key_messages;
pub mod lightning;
pub mod payments;
pub mod swaps;
pub mod tokens;

#[cfg(test)]
mod testing;

use std::collections::HashSet;
use std::fs::Permissions;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::str::FromStr;
use std::sync::{Mutex, MutexGuard, PoisonError};

use anyhow::Context;
use rusqlite::types::{Assign, ValueRef};
use rusqlite::{Connection, Params, Row, ToSql, Transaction, TransactionBehavior};
use timba_runtime::{error, time};

use crate::config::Config;

pub type Result<T> = std::result::Result<T, StoreError>;

/// Rows of a query whose caller must see the unreadable ones too.
pub type Rows<T> = Vec<Result<T>>;

/// Never contains a stored value: values are IDs, addresses and signatures.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("database error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("cannot prepare the database file: {0}")]
    File(#[from] std::io::Error),
    #[error("unreadable {table}.{column}: {found}")]
    Unreadable { table: &'static str, column: &'static str, found: &'static str },
    #[error("{0}")]
    Refused(&'static str),
}

/// The rows that can be read. Every other row is logged, and does not stop the good ones.
pub fn readable<T>(rows: Rows<T>) -> Vec<T> {
    let log = |error: StoreError| error!("Skipped a database row: {error}");
    rows.into_iter().filter_map(|row| row.map_err(log).ok()).collect()
}

/// The files that the parts of the bot share. The tokens are in [`crate::tokens::Tokens`].
pub struct Stores {
    pub games: games::Games,
    pub faucets: faucets::Faucets,
    pub chats: chats::Chats,
    pub history: history::History,
    pub payments: payments::Payments,
    pub key_messages: key_messages::KeyMessages,
    pub hold_marks: hold_marks::HoldMarks,
    pub swaps: swaps::Swaps,
    /// `None` without Lightning deposits.
    pub lightning: Option<lightning::Journal>,
}

impl Stores {
    pub fn open(config: &Config) -> anyhow::Result<(Self, tokens::Tokens)> {
        /// Opens one file and names it in the error.
        fn open<T>(config: &Config, name: &str, store: impl FnOnce(&Path) -> Result<T>) -> anyhow::Result<T> {
            store(&config.database(name)).with_context(|| format!("Could not open the database {name}"))
        }
        let lightning = config.lightning.as_ref().map(|lightning| {
            open(config, &config.lightning_database, |path| lightning::Journal::open(path, &lightning.secret))
        });
        let stores = Self {
            games: open(config, "games.sqlite", |path| games::Games::open(path, time::now_ms()))?,
            faucets: open(config, "faucets.sqlite", faucets::Faucets::open)?,
            chats: open(config, "chat-settings.sqlite", chats::Chats::open)?,
            history: open(config, "transaction-history.sqlite", history::History::open)?,
            payments: open(config, "transaction-history.sqlite", payments::Payments::open)?,
            key_messages: open(config, "transaction-history.sqlite", key_messages::KeyMessages::open)?,
            hold_marks: open(config, "hold-marks.sqlite", hold_marks::HoldMarks::open)?,
            swaps: open(config, "swaps.sqlite", swaps::Swaps::open)?,
            lightning: lightning.transpose()?,
        };
        Ok((stores, open(config, "tokens.sqlite", tokens::Tokens::open)?))
    }
}

/// How a file keeps its commits.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Durability {
    /// A power cut can lose the last commits, not the file.
    Normal,
    /// A commit survives a power cut. Only the owner of the file can read it.
    Full,
    /// The same with a rollback journal, which is the default of SQLite.
    FullRollback,
}

pub(crate) struct Db(Mutex<Connection>);

impl Db {
    /// Opens a file and brings its tables up to date. A failed upgrade changes nothing.
    pub fn open(path: &Path, durability: Durability, upgrade: impl FnOnce(&Connection) -> Result<()>) -> Result<Self> {
        path.parent().map_or(Ok(()), std::fs::create_dir_all)?;
        let conn = Connection::open(path)?;
        if durability != Durability::Normal {
            std::fs::set_permissions(path, Permissions::from_mode(0o600))?;
        }
        conn.execute_batch(match durability {
            Durability::Normal => "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
            Durability::Full => "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;",
            Durability::FullRollback => "PRAGMA synchronous = FULL;",
        })?;
        // This SQLite build turns foreign keys on. Older files have rows without the game they
        // point to, so the check would refuse them.
        conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF;")?;
        conn.set_prepared_statement_cache_capacity(256);
        let db = Self(Mutex::new(conn));
        db.write(|tx| upgrade(tx))?;
        Ok(db)
    }

    /// The connection. Every method of a store takes it once, so its reads and writes are one step.
    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Runs `work` in a transaction. An error undoes all of it.
    pub fn write<T>(&self, work: impl FnOnce(&Transaction) -> Result<T>) -> Result<T> {
        let mut conn = self.conn();
        // Takes the write lock at the start: a read that later writes could fail when an admin
        // script wrote in between.
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = work(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn run(&self, sql: &str, params: impl Params) -> Result<usize> {
        run(&self.conn(), sql, params)
    }

    pub fn one<T>(
        &self,
        table: &'static str,
        sql: &str,
        params: impl Params,
        read: impl Fn(&Record) -> Result<T>,
    ) -> Result<Option<T>> {
        one(&self.conn(), table, sql, params, read)
    }

    pub fn rows<T>(
        &self,
        table: &'static str,
        sql: &str,
        params: impl Params,
        read: impl Fn(&Record) -> Result<T>,
    ) -> Result<Rows<T>> {
        rows(&self.conn(), table, sql, params, read)
    }
}

/// How the bot reads the rows of one table.
pub(crate) type Reader = (&'static str, Box<dyn Fn(&Record) -> Result<()>>);

pub(crate) fn reader<T>(table: &'static str, read: impl Fn(&Record) -> Result<T> + 'static) -> Reader {
    (table, Box::new(move |row| read(row).map(drop)))
}

/// What `verify_state` needs to know about a file.
pub(crate) struct Layout {
    pub upgrade: fn(&Connection) -> Result<()>,
    /// Tables that only SQL statements use have no reader.
    pub readers: Vec<Reader>,
}

/// Runs a statement and returns the number of changed rows.
pub(crate) fn run(conn: &Connection, sql: &str, params: impl Params) -> Result<usize> {
    Ok(conn.prepare_cached(sql)?.execute(params)?)
}

pub(crate) fn one<T>(
    conn: &Connection,
    table: &'static str,
    sql: &str,
    params: impl Params,
    read: impl Fn(&Record) -> Result<T>,
) -> Result<Option<T>> {
    let mut statement = conn.prepare_cached(sql)?;
    let mut rows = statement.query(params)?;
    rows.next()?.map(|row| read(&Record { table, row })).transpose()
}

pub(crate) fn rows<T>(
    conn: &Connection,
    table: &'static str,
    sql: &str,
    params: impl Params,
    read: impl Fn(&Record) -> Result<T>,
) -> Result<Rows<T>> {
    let mut statement = conn.prepare_cached(sql)?;
    let mut rows = statement.query(params)?;
    let mut records = Vec::new();
    while let Some(row) = rows.next()? {
        records.push(read(&Record { table, row }));
    }
    Ok(records)
}

/// A query for one number that always has a row, such as `SELECT COUNT(*)`.
pub(crate) fn count(conn: &Connection, sql: &str, params: impl Params) -> Result<u32> {
    Ok(conn.prepare_cached(sql)?.query_row(params, |row| row.get(0))?)
}

/// Which settings a group keeps when both of its IDs have some.
#[derive(Debug, Clone, Copy)]
pub enum Keep {
    /// Those of the old ID, because the group gets its new one now.
    Old,
    /// Those of the new ID, because the group can have it for a long time.
    New,
}

impl Keep {
    /// Moves a group to its new ID in tables with one row for each chat.
    pub(crate) fn move_rows<T: ToSql>(
        self,
        conn: &Connection,
        tables: &[&str],
        column: &str,
        old: T,
        new: T,
    ) -> Result<()> {
        let conflict = match self {
            Self::Old => "REPLACE",
            Self::New => "IGNORE",
        };
        for table in tables {
            let moved = format!("UPDATE OR {conflict} {table} SET {column} = ?1 WHERE {column} = ?2");
            run(conn, &moved, [&new, &old])?;
            let rest = format!("DELETE FROM {table} WHERE {column} = ?2 AND {column} != ?1");
            run(conn, &rest, [&new, &old])?;
        }
        Ok(())
    }
}

/// Adds the columns that a file from an older version lacks.
pub(crate) fn add_columns(conn: &Connection, table: &str, columns: &[&str]) -> Result<()> {
    let mut statement = conn.prepare("SELECT name FROM pragma_table_info(?)")?;
    let existing = statement.query_map([table], |row| row.get(0))?.collect::<rusqlite::Result<HashSet<String>>>()?;
    for column in columns {
        let name = column.split(' ').next().unwrap_or(column);
        if !existing.contains(name) {
            conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {column}"), [])?;
        }
    }
    Ok(())
}

/// One row, read by column name.
pub(crate) struct Record<'a> {
    table: &'static str,
    row: &'a Row<'a>,
}

impl Record<'_> {
    pub fn unreadable(&self, column: &'static str, found: &'static str) -> StoreError {
        StoreError::Unreadable { table: self.table, column, found }
    }

    pub fn opt_text(&self, column: &'static str) -> Result<Option<String>> {
        let found = match self.row.get_ref(column)? {
            ValueRef::Null => return Ok(None),
            ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
                Ok(text) => return Ok(Some(text.into())),
                Err(_) => "text that is not UTF-8",
            },
            ValueRef::Blob(_) => "a blob instead of text",
            ValueRef::Integer(_) | ValueRef::Real(_) => "a number instead of text",
        };
        Err(self.unreadable(column, found))
    }

    pub fn text(&self, column: &'static str) -> Result<String> {
        self.opt_text(column)?.ok_or_else(|| self.unreadable(column, "no value"))
    }

    /// A number that is stored as text.
    pub fn opt_parsed<T: FromStr>(&self, column: &'static str) -> Result<Option<T>> {
        let number = self.opt_text(column)?.map(|text| text.parse());
        number.transpose().map_err(|_| self.unreadable(column, "text that is not a number in range"))
    }

    pub fn parsed<T: FromStr>(&self, column: &'static str) -> Result<T> {
        self.opt_parsed(column)?.ok_or_else(|| self.unreadable(column, "no value"))
    }

    /// Text with a fixed set of values.
    pub fn name<T>(&self, column: &'static str, parse: fn(&str) -> Option<T>) -> Result<T> {
        parse(&self.text(column)?).ok_or_else(|| self.unreadable(column, "an unknown name"))
    }

    fn whole(&self, column: &'static str) -> Result<Option<i128>> {
        let found = match self.row.get_ref(column)? {
            ValueRef::Null => return Ok(None),
            ValueRef::Integer(number) => return Ok(Some(number.into())),
            // Far above every range that is read, and far below the limits of i128.
            ValueRef::Real(number) if number.fract() == 0.0 && number.abs() < 1e30 => return Ok(Some(number as i128)),
            ValueRef::Real(_) => "a number that is not whole",
            ValueRef::Text(_) => "text instead of a number",
            ValueRef::Blob(_) => "a blob instead of a number",
        };
        Err(self.unreadable(column, found))
    }

    /// A whole number: an ID, a count, or a time in milliseconds.
    pub fn opt_int<T: TryFrom<i128>>(&self, column: &'static str) -> Result<Option<T>> {
        let number = self.whole(column)?;
        number
            .map(|number| T::try_from(number).map_err(|_| self.unreadable(column, "a number out of range")))
            .transpose()
    }

    pub fn int<T: TryFrom<i128>>(&self, column: &'static str) -> Result<T> {
        self.opt_int(column)?.ok_or_else(|| self.unreadable(column, "no value"))
    }

    /// An amount in base units.
    pub fn opt_amount(&self, column: &'static str) -> Result<Option<u64>> {
        // JavaScript rounds the highest u64 amounts to 2^64.
        let highest = |number: i128| if number == 1 << 64 { number - 1 } else { number };
        let number = self.whole(column)?.map(highest);
        number
            .map(|number| number.try_into().map_err(|_| self.unreadable(column, "an amount out of range")))
            .transpose()
    }

    pub fn amount(&self, column: &'static str) -> Result<u64> {
        self.opt_amount(column)?.ok_or_else(|| self.unreadable(column, "no value"))
    }

    pub fn real(&self, column: &'static str) -> Result<f64> {
        self.opt_real(column)?.ok_or_else(|| self.unreadable(column, "no value"))
    }

    pub fn opt_real(&self, column: &'static str) -> Result<Option<f64>> {
        let found = match self.row.get_ref(column)? {
            ValueRef::Real(number) => return Ok(Some(number)),
            ValueRef::Integer(number) => return Ok(Some(number as f64)),
            ValueRef::Null => return Ok(None),
            ValueRef::Text(_) => "text instead of a number",
            ValueRef::Blob(_) => "a blob instead of a number",
        };
        Err(self.unreadable(column, found))
    }

    /// 0 and 1 as SQLite stores a JavaScript boolean.
    pub fn opt_flag(&self, column: &'static str) -> Result<Option<bool>> {
        Ok(self.whole(column)?.map(|number| number != 0))
    }
}

/// An amount as a column value. SQLite integers end at 2^63 - 1. Above that it is a REAL.
pub(crate) struct Amount(pub u64);

impl ToSql for Amount {
    fn to_sql(&self, column: Assign) -> rusqlite::Result<()> {
        match i64::try_from(self.0) {
            Ok(amount) => column.assign_int(amount),
            Err(_) => column.assign_real(self.0 as f64),
        }
    }
}

/// The first `units` UTF-16 units, as JavaScript `text.slice(0, units)` stores them.
pub(crate) fn clip(text: &str, units: usize) -> String {
    let start: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&start)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_one<T>(value: &str, read: impl Fn(&Record) -> Result<T>) -> std::result::Result<T, String> {
        let conn = Connection::open_in_memory().unwrap();
        let row = one(&conn, "t", &format!("SELECT {value} AS c"), [], read);
        row.map(Option::unwrap).map_err(|error| error.to_string())
    }

    #[test]
    fn numbers_are_read_from_both_storage_types() {
        assert_eq!(read_one("7", |r| r.int::<i64>("c")), Ok(7));
        assert_eq!(read_one("7.0", |r| r.int::<i64>("c")), Ok(7));
        assert_eq!(read_one("-7.0", |r| r.int::<i32>("c")), Ok(-7));
        assert_eq!(read_one("NULL", |r| r.opt_int::<i64>("c")), Ok(None));
        assert_eq!(read_one("NULL", |r| r.opt_amount("c")), Ok(None));
        assert_eq!(read_one("9007199254740993", |r| r.amount("c")), Ok(9_007_199_254_740_993));
        assert_eq!(read_one("9223372036854775808.0", |r| r.amount("c")), Ok(1 << 63));
        assert_eq!(read_one("18446744073709551616.0", |r| r.amount("c")), Ok(u64::MAX));
        assert_eq!(read_one("18446744073709549568.0", |r| r.amount("c")), Ok(18_446_744_073_709_549_568));
        assert_eq!(read_one("7", |r| r.real("c")), Ok(7.0));
        assert_eq!(read_one("7.5", |r| r.real("c")), Ok(7.5));
        assert_eq!(read_one("'7'", |r| r.parsed::<u8>("c")), Ok(7));
        assert_eq!(read_one("NULL", |r| r.opt_parsed::<u8>("c")), Ok(None));
        assert_eq!(read_one("0", |r| r.opt_flag("c")), Ok(Some(false)));
        assert_eq!(read_one("1", |r| r.opt_flag("c")), Ok(Some(true)));
        assert_eq!(read_one("NULL", |r| r.opt_flag("c")), Ok(None));
    }

    #[test]
    fn a_bad_value_names_its_place_and_not_its_content() {
        let int = |value| read_one(value, |r| r.int::<i32>("c")).unwrap_err();
        assert_eq!(int("NULL"), "unreadable t.c: no value");
        assert_eq!(int("1.5"), "unreadable t.c: a number that is not whole");
        assert_eq!(int("9e999"), "unreadable t.c: a number that is not whole");
        assert_eq!(int("1e30"), "unreadable t.c: a number that is not whole");
        assert_eq!(int("'secret'"), "unreadable t.c: text instead of a number");
        assert_eq!(int("x'01'"), "unreadable t.c: a blob instead of a number");
        assert_eq!(int("2147483648"), "unreadable t.c: a number out of range");
        let amount = |value| read_one(value, |r| r.amount("c")).unwrap_err();
        assert_eq!(amount("-1"), "unreadable t.c: an amount out of range");
        assert_eq!(amount("NULL"), "unreadable t.c: no value");
        assert_eq!(amount("18446744073709555712.0"), "unreadable t.c: an amount out of range");
        let real = |value| read_one(value, |r| r.real("c")).unwrap_err();
        assert_eq!(real("NULL"), "unreadable t.c: no value");
        assert_eq!(real("'1'"), "unreadable t.c: text instead of a number");
        assert_eq!(real("x'01'"), "unreadable t.c: a blob instead of a number");
        let parsed = |value| read_one(value, |r| r.parsed::<u8>("c")).unwrap_err();
        assert_eq!(parsed("NULL"), "unreadable t.c: no value");
        assert_eq!(parsed("'256'"), "unreadable t.c: text that is not a number in range");
        let text = |value| read_one(value, |r| r.text("c")).unwrap_err();
        assert_eq!(text("NULL"), "unreadable t.c: no value");
        assert_eq!(text("7"), "unreadable t.c: a number instead of text");
        assert_eq!(text("7.5"), "unreadable t.c: a number instead of text");
        assert_eq!(text("x'01'"), "unreadable t.c: a blob instead of text");
        assert_eq!(text("CAST(x'ff' AS TEXT)"), "unreadable t.c: text that is not UTF-8");
        assert_eq!(read_one("'b'", |r| r.name("c", |_| None::<u8>)).unwrap_err(), "unreadable t.c: an unknown name");
    }

    #[test]
    fn one_bad_row_does_not_stop_the_others() {
        let conn = Connection::open_in_memory().unwrap();
        let sql = "SELECT 1 AS c UNION ALL SELECT 'x' UNION ALL SELECT 3";
        let all = rows(&conn, "t", sql, [], |r| r.int::<i64>("c")).unwrap();
        assert_eq!(all.len(), 3);
        assert!(all[1].is_err());
        assert_eq!(readable(all), [1, 3]);
    }

    #[test]
    fn amounts_keep_their_value_up_to_the_highest_integer() {
        let conn = Connection::open_in_memory().unwrap();
        let stored = |amount: u64| -> (String, String) {
            conn.query_row("SELECT typeof(?1), quote(?1)", [Amount(amount)], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
        };
        assert_eq!(stored(i64::MAX as u64), ("integer".into(), "9223372036854775807".into()));
        assert_eq!(stored(1 << 63).0, "real");
    }

    #[test]
    fn a_file_that_is_no_database_stays_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file.sqlite");
        std::fs::write(&path, "x".repeat(4096)).unwrap();
        let error = Db::open(&path, Durability::Normal, |_| Ok(())).err().unwrap().to_string();
        assert_eq!(error, "database error: file is not a database");
        assert_eq!(std::fs::read(&path).unwrap(), "x".repeat(4096).as_bytes());
    }

    #[test]
    fn a_failed_upgrade_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("new/file.sqlite");
        let failed = Db::open(&path, Durability::Normal, |conn| {
            conn.execute_batch("CREATE TABLE a (b)")?;
            Err(StoreError::Refused("stop"))
        });
        assert_eq!(failed.err().unwrap().to_string(), "stop");
        let db = Db::open(&path, Durability::Normal, |_| Ok(())).unwrap();
        assert_eq!(count(&db.conn(), "SELECT COUNT(*) FROM sqlite_master", []).unwrap(), 0);
        let pragma = |name| -> String {
            let sql = format!("SELECT CAST((SELECT * FROM pragma_{name}) AS TEXT)");
            db.conn().query_row(&sql, [], |row| row.get(0)).unwrap()
        };
        assert_eq!(
            ["journal_mode", "synchronous", "foreign_keys", "busy_timeout"].map(pragma),
            ["wal", "1", "0", "5000"]
        );
    }

    #[test]
    fn text_is_cut_as_javascript_cuts_it() {
        assert_eq!(clip("abc", 5), "abc");
        assert_eq!(clip("abc", 2), "ab");
        assert_eq!(clip("a😀b", 3), "a😀");
        assert_eq!(clip("a😀b", 2), "a\u{fffd}");
    }
}
