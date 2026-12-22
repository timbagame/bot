//! `verify-state`: shows whether this version can take over the files of the running bot.
//!
//! It works on copies in memory, so the files stay as they are. It prints counts and the names of
//! tables and columns, never a stored value.

use std::collections::BTreeMap;
use std::fmt::Display;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, OpenFlags};
use timba_protocol::Address;
use url::Url;

use crate::store::{chats, count, evm, faucets, games, hold_marks, key_messages, lightning, rows, swaps, tokens};
use crate::store::{Layout, Record, Result, StoreError};
use crate::telegram::is_shared_account;

#[derive(Debug, clap::Args)]
pub struct Files {
    /// Directory of the databases.
    #[arg(long, env = "BOT_DB_DIR", default_value = ".")]
    databases: PathBuf,
    /// Database of the Lightning deposits, in the same directory unless the path is absolute.
    #[arg(long, env = "FIXEDFLOAT_DATABASE_FILE", default_value = "lightning.sqlite")]
    lightning: PathBuf,
    /// Database of the EVM games, in the same directory unless the path is absolute.
    #[arg(long, default_value = "evm-bot.sqlite")]
    evm: PathBuf,
}

/// Prints a report, and fails when it has problems. `lightning_secret` is the API secret that
/// opens the Lightning orders, and `address_of` gives the wallet of a Telegram account.
pub fn run(
    files: &Files,
    lightning_secret: Option<&str>,
    address_of: impl Fn(u64) -> anyhow::Result<Address>,
) -> anyhow::Result<()> {
    let report = verify(files, lightning_secret, address_of);
    println!("{}", report.text);
    anyhow::ensure!(report.problems == 0, "The databases have {} problem(s)", report.problems);
    Ok(())
}

#[derive(Default)]
struct Report {
    text: String,
    problems: usize,
}

impl Report {
    fn note(&mut self, line: impl Display) {
        self.text += &format!("  {line}\n");
    }

    fn problem(&mut self, line: impl Display) {
        self.problems += 1;
        self.note(format!("PROBLEM: {line}"));
    }
}

fn verify(
    files: &Files,
    lightning_secret: Option<&str>,
    address_of: impl Fn(u64) -> anyhow::Result<Address>,
) -> Report {
    let mut report = Report::default();
    let bot_files = [
        ("faucets.sqlite", faucets::layout()),
        ("chat-settings.sqlite", chats::layout()),
        ("tokens.sqlite", tokens::layout()),
        ("transaction-history.sqlite", key_messages::layout()),
        ("hold-marks.sqlite", hold_marks::layout()),
    ];
    if let Some(games) = check(&files.databases.join("games.sqlite"), &games::layout(), true, &mut report) {
        check_wallets(&games, address_of, &mut report).unwrap_or_else(|error| report.problem(error));
    }
    for (name, layout) in bot_files {
        check(&files.databases.join(name), &layout, true, &mut report);
    }
    check(&files.databases.join(&files.lightning), &lightning::layout(lightning_secret), false, &mut report);
    if lightning_secret.is_none() {
        report.note("The orders are not opened, because FIXEDFLOAT_API_SECRET is not set");
    }
    check(&files.databases.join(&files.evm), &evm::layout(), false, &mut report);
    // The first start of this bot makes it.
    check(&files.databases.join("swaps.sqlite"), &swaps::layout(), false, &mut report);
    report
}

/// Reports on one file. Returns its copy, with the tables that the bot has after its start.
fn check(path: &Path, layout: &Layout, needed: bool, report: &mut Report) -> Option<Connection> {
    report.text += &format!("{}\n", path.display());
    if !path.exists() {
        let line = "no such file";
        if needed {
            report.problem(line);
        } else {
            report.note(line);
        }
        return None;
    }
    let checked = copy(path).and_then(|copy| {
        check_copy(&copy, layout, report)?;
        Ok(copy)
    });
    checked.map_err(|error| report.problem(error)).ok()
}

/// The last commit of a file, also while the bot writes.
fn copy(path: &Path) -> Result<Connection> {
    let absolute = std::path::absolute(path)?;
    let mut url = Url::from_file_path(absolute).map_err(|()| StoreError::Refused("the path is not absolute"))?;
    if is_alone(path)? {
        url.set_query(Some("immutable=1"));
    }
    let source =
        Connection::open_with_flags(url.as_str(), OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI)?;
    // The bot holds a lock only for the time of a commit.
    source.busy_timeout(Duration::from_secs(1))?;
    let mut copy = Connection::open_in_memory()?;
    if Backup::new(&source, &mut copy)?.step(-1)? != StepResult::Done {
        return Err(StoreError::Refused("the file is busy"));
    }
    copy.execute_batch("PRAGMA foreign_keys = OFF;")?;
    Ok(copy)
}

/// Whether a file has a write-ahead log, but nobody uses it now. SQLite would make the log to
/// read the file, which changes the directory and fails when that is read-only.
fn is_alone(path: &Path) -> Result<bool> {
    let mut header = Vec::new();
    File::open(path)?.take(20).read_to_end(&mut header)?;
    let mut log = path.as_os_str().to_owned();
    log.push("-wal");
    Ok(header.get(18) == Some(&2) && !Path::new(&log).exists())
}

/// The definition of each column and index, by table and name.
type Schema = BTreeMap<String, BTreeMap<String, String>>;

const COLUMN: &str = "column ";

fn schema(conn: &Connection) -> Result<Schema> {
    let sql = "SELECT t.name, 'column ' || c.name, upper(c.type) || iif(c.\"notnull\", ' NOT NULL', '')
                || iif(c.pk, ' KEY ' || c.pk, '') || ifnull(' DEFAULT ' || c.dflt_value, '')
            FROM sqlite_schema t, pragma_table_info(t.name) c WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'
        UNION ALL
        SELECT t.name, 'unique ' || (SELECT group_concat(name) FROM pragma_index_info(i.name)), ''
            FROM sqlite_schema t, pragma_index_list(t.name) i WHERE t.type = 'table' AND i.origin = 'u'
        UNION ALL
        SELECT tbl_name, type || ' ' || name, sql FROM sqlite_schema WHERE type <> 'table' AND sql IS NOT NULL";
    let mut schema = Schema::new();
    let mut statement = conn.prepare(sql)?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let definition = row.get::<_, String>(2)?.split_whitespace().collect::<Vec<_>>().join(" ");
        schema.entry(row.get(0)?).or_default().insert(row.get(1)?, definition);
    }
    Ok(schema)
}

fn check_copy(copy: &Connection, layout: &Layout, report: &mut Report) -> Result<()> {
    let faults = count(copy, "SELECT COUNT(*) FROM pragma_integrity_check WHERE integrity_check <> 'ok'", [])?;
    if faults > 0 {
        report.problem(format!("the integrity check finds {faults} fault(s)"));
    }
    let new = Connection::open_in_memory()?;
    (layout.upgrade)(&new)?;
    let wanted = schema(&new)?;
    let old = schema(copy)?;
    for (table, parts) in &wanted {
        let Some(old) = old.get(table) else {
            report.note(format!("{table}: the start adds this table"));
            continue;
        };
        for part in parts.keys().filter(|part| !old.contains_key(*part)) {
            report.note(format!("{table}: the start adds {part}"));
        }
    }
    (layout.upgrade)(copy)?;
    for (table, parts) in &schema(copy)? {
        let total = count(copy, &format!("SELECT COUNT(*) FROM {}", quoted(table)), [])?;
        let Some(wanted) = wanted.get(table) else {
            report.note(format!("{table}: {total} row(s) that the bot does not use"));
            continue;
        };
        report.note(format!("{table}: {total} row(s)"));
        compare(table, parts, wanted, report);
        for (part, definition) in parts {
            if let Some(column) = part.strip_prefix(COLUMN) {
                check_values(copy, table, column, definition, report)?;
            }
        }
    }
    for (table, read) in &layout.readers {
        let mut errors = BTreeMap::<String, u32>::new();
        for error in rows(copy, table, &format!("SELECT * FROM {table}"), [], read)?.into_iter().filter_map(Result::err)
        {
            *errors.entry(error.to_string()).or_default() += 1;
        }
        for (error, count) in errors {
            report.problem(format!("{table}: {count} row(s) fail: {error}"));
        }
    }
    Ok(())
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// SQLite keeps the spaces of the statement that made an index.
fn without_spaces(definition: &str) -> String {
    definition.split_whitespace().collect()
}

fn without_default(definition: &str) -> &str {
    definition.split(" DEFAULT ").next().unwrap_or_default()
}

/// Compares a table after the start with a new one.
fn compare(table: &str, parts: &BTreeMap<String, String>, wanted: &BTreeMap<String, String>, report: &mut Report) {
    for (part, definition) in parts {
        match wanted.get(part) {
            None => report.note(format!("{table}: the bot does not use {part}")),
            Some(wanted) if without_spaces(wanted) == without_spaces(definition) => {}
            Some(wanted) => {
                let line = format!("{table}: {part} is {definition}, not {wanted}");
                // The only default that changed is of a value that the bot always gives.
                if without_default(wanted) == without_default(definition) {
                    report.note(line);
                } else {
                    report.problem(line);
                }
            }
        }
    }
    for part in wanted.keys().filter(|part| !parts.contains_key(*part)) {
        report.problem(format!("{table}: {part} is missing"));
    }
}

/// Notes values that are unusual for their column. The readers decide whether that is a problem.
fn check_values(copy: &Connection, table: &str, column: &str, definition: &str, report: &mut Report) -> Result<()> {
    let name = quoted(column);
    let sql = format!(
        "SELECT typeof({name}), COUNT(*), COUNT(*) FILTER (WHERE typeof({name}) IN ('integer', 'real')
            AND ({name} >= 9007199254740992 OR {name} <= -9007199254740992)) FROM {} GROUP BY 1",
        quoted(table)
    );
    let declared = definition.split(' ').next().unwrap_or_default();
    let mut statement = copy.prepare(&sql)?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let (kind, count, large): (String, u32, u32) = (row.get(0)?, row.get(1)?, row.get(2)?);
        if kind != "null" && !kind.eq_ignore_ascii_case(declared) {
            report.note(format!("{table}.{column}: {count} {kind} value(s), but the column is {declared}"));
        }
        if large > 0 {
            report.note(format!("{table}.{column}: {large} {kind} value(s) from 2^53 up"));
        }
    }
    Ok(())
}

/// A wallet that this version derives differently is a wallet that its owner loses.
fn check_wallets(
    games: &Connection,
    address_of: impl Fn(u64) -> anyhow::Result<Address>,
    report: &mut Report,
) -> Result<()> {
    let read = |row: &Record| Ok((row.parsed::<u64>("telegram_id")?, row.text("public_key")?));
    // A player of another app has no Telegram account: both columns have the wallet.
    let sql = "SELECT telegram_id, public_key FROM player_mappings WHERE telegram_id <> public_key";
    let players = rows(games, "player_mappings", sql, [], read)?;
    let (mut same, mut different, mut failed, mut shared) = (0, 0, 0, 0);
    for player in &players {
        match player.as_ref().map(|(id, stored)| (address_of(*id), stored)) {
            _ if player.as_ref().is_ok_and(|(id, _)| is_shared_account(*id)) => shared += 1,
            Ok((Ok(address), stored)) if address.to_string() == *stored => same += 1,
            Ok((Ok(_), _)) => different += 1,
            Ok((Err(_), _)) | Err(_) => failed += 1,
        }
    }
    let line = format!("wallets: {same} match, {different} differ, {failed} cannot be checked");
    if shared > 0 {
        report.note(format!("wallets: {shared} belong to accounts of many people, which have no wallet"));
    }
    if same + shared == players.len() {
        report.note(line);
    } else {
        report.problem(line);
    }
    Ok(())
}

/// The problems of a file that a test made.
#[cfg(test)]
pub(crate) fn problems(path: &Path, layout: &Layout) -> Vec<String> {
    let mut report = Report::default();
    check(path, layout, true, &mut report);
    report.text.lines().filter(|line| line.contains("PROBLEM")).map(String::from).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::games::Games;
    use crate::store::{history, payments};
    use crate::testing::section;

    const SECRET: &str = "test-secret";

    /// A wallet for each account.
    fn wallet(id: u64) -> anyhow::Result<Address> {
        anyhow::ensure!(id != 13, "no wallet for {id}");
        Ok(Address([id as u8; 32]))
    }

    fn files(directory: &Path) -> Files {
        Files { databases: directory.into(), lightning: "lightning.sqlite".into(), evm: "evm-bot.sqlite".into() }
    }

    /// Every file with its tables, as the bot makes them.
    fn new_files() -> tempfile::TempDir {
        let directory = tempfile::tempdir().unwrap();
        let path = |name| directory.path().join(name);
        drop(Games::open(&path("games.sqlite"), 0).unwrap());
        drop(faucets::Faucets::open(&path("faucets.sqlite")).unwrap());
        drop(chats::Chats::open(&path("chat-settings.sqlite")).unwrap());
        drop(tokens::Tokens::open(&path("tokens.sqlite")).unwrap());
        drop(history::History::open(&path("transaction-history.sqlite")).unwrap());
        drop(payments::Payments::open(&path("transaction-history.sqlite")).unwrap());
        drop(key_messages::KeyMessages::open(&path("transaction-history.sqlite")).unwrap());
        drop(hold_marks::HoldMarks::open(&path("hold-marks.sqlite")).unwrap());
        drop(lightning::Journal::open(&path("lightning.sqlite"), SECRET).unwrap());
        drop(evm::Evm::open(&path("evm-bot.sqlite"), "31337:proxy").unwrap());
        drop(swaps::Swaps::open(&path("swaps.sqlite")).unwrap());
        directory
    }

    fn change(directory: &Path, file: &str, sql: &str) {
        Connection::open(directory.join(file)).unwrap().execute_batch(sql).unwrap();
    }

    /// The lines of the report about one file.
    fn about(directory: &Path, file: &str) -> Vec<String> {
        let text = verify(&files(directory), Some(SECRET), wallet).text;
        let start = directory.join(file).display().to_string();
        let lines = text.lines().skip_while(|line| **line != start).skip(1);
        lines.take_while(|line| line.starts_with("  ")).map(|line| line[2..].to_string()).collect()
    }

    #[test]
    fn new_files_have_no_problems_and_stay_as_they_are() {
        let directory = new_files();
        let games = Games::open(&directory.path().join("games.sqlite"), 0).unwrap();
        games.save_player(&wallet(7).unwrap().to_string(), "7", Some("Ann")).unwrap();
        drop(games);
        let state = || {
            let paths = std::fs::read_dir(directory.path()).unwrap().map(|entry| entry.unwrap().path());
            paths.map(|path| (path.clone(), std::fs::read(path).unwrap())).collect::<BTreeMap<_, _>>()
        };
        let before = state();
        assert_eq!(before.len(), 9);
        let report = verify(&files(directory.path()), Some(SECRET), wallet);
        assert_eq!(report.problems, 0, "{}", report.text);
        assert!(before == state(), "the check changed the files");
        assert!(!report.text.contains("start adds") && !report.text.contains("not use"), "{}", report.text);
        assert!(!report.text.contains("not opened"));
        let games = about(directory.path(), "games.sqlite");
        assert!(games.contains(&"player_mappings: 1 row(s)".into()));
        assert_eq!(games.last().unwrap(), "wallets: 1 match, 0 differ, 0 cannot be checked");
        run(&files(directory.path()), None, wallet).unwrap();
    }

    #[test]
    fn a_running_bot_shows_its_last_commit() {
        let directory = new_files();
        let games = Games::open(&directory.path().join("games.sqlite"), 0).unwrap();
        games.save_player(&wallet(7).unwrap().to_string(), "7", None).unwrap();
        assert!(directory.path().join("games.sqlite-wal").exists());
        let line = "wallets: 1 match, 0 differ, 0 cannot be checked";
        assert_eq!(about(directory.path(), "games.sqlite").last().unwrap(), line);
    }

    #[test]
    fn a_locked_file_is_not_read_halfway() {
        let directory = new_files();
        let writer = Connection::open(directory.path().join("lightning.sqlite")).unwrap();
        writer.execute_batch("BEGIN EXCLUSIVE").unwrap();
        assert_eq!(about(directory.path(), "lightning.sqlite"), ["PROBLEM: the file is busy"]);
        writer.execute_batch("COMMIT").unwrap();
        assert_eq!(about(directory.path(), "lightning.sqlite")[0], "lightning_deposits: 0 row(s)");
    }

    #[test]
    fn wallets_are_compared_and_only_counted() {
        let directory = new_files();
        let games = Games::open(&directory.path().join("games.sqlite"), 0).unwrap();
        for (id, owner) in [("7", 7), ("8", 8), ("9", 8 + 1), ("10", 77), ("13", 13), ("Ann", 6)] {
            games.save_player(&Address([owner; 32]).to_string(), id, None).unwrap();
        }
        let elsewhere = Address([5; 32]).to_string();
        games.save_player(&elsewhere, &elsewhere, None).unwrap();
        // Telegram uses this account for many people, so it has no wallet.
        games.save_player(&Address([4; 32]).to_string(), "777000", None).unwrap();
        let problem = "PROBLEM: wallets: 3 match, 1 differ, 2 cannot be checked";
        let shared = "wallets: 1 belong to accounts of many people, which have no wallet";
        assert!(about(directory.path(), "games.sqlite").ends_with(&[shared.into(), problem.into()]));
        let error = run(&files(directory.path()), Some(SECRET), wallet).unwrap_err();
        assert_eq!(error.to_string(), "The databases have 1 problem(s)");
    }

    #[test]
    fn an_account_of_many_people_is_a_note_and_no_problem() {
        let directory = new_files();
        let games = Games::open(&directory.path().join("games.sqlite"), 0).unwrap();
        let wallets = || {
            let mut lines = about(directory.path(), "games.sqlite");
            lines.retain(|line| line.contains("wallets: "));
            lines
        };
        games.save_player(&wallet(7).unwrap().to_string(), "7", None).unwrap();
        let line = "wallets: 1 match, 0 differ, 0 cannot be checked";
        assert_eq!(wallets(), [line]);
        games.save_player(&Address([4; 32]).to_string(), "777000", None).unwrap();
        assert_eq!(wallets(), ["wallets: 1 belong to accounts of many people, which have no wallet", line]);
    }

    #[test]
    fn rows_that_the_bot_cannot_read_are_counted_without_their_content() {
        let directory = new_files();
        let game = |address: &str, amount: &str| {
            format!(
                "INSERT INTO games (game_address, creator_telegram_id, amount, created_at, game_type)
                VALUES ('{address}', '1', {amount}, 1, 'classic');"
            )
        };
        let rows = [("a", "5"), ("b", "'hidden'"), ("c", "'hidden'"), ("d", "1.5"), ("e", "9007199254740992")];
        let large = [("f", "18446744073709551616.0"), ("g", "-9007199254740992"), ("h", "9007199254740991")];
        let sql: String = rows.iter().chain(&large).map(|(address, amount)| game(address, amount)).collect();
        change(directory.path(), "games.sqlite", &sql);
        let lines = about(directory.path(), "games.sqlite");
        let games: Vec<_> = lines.iter().filter(|line| line.contains("games")).map(String::as_str).collect();
        assert_eq!(
            games,
            [
                "games: 8 row(s)",
                "games.amount: 2 integer value(s) from 2^53 up",
                "games.amount: 2 real value(s), but the column is INTEGER",
                "games.amount: 1 real value(s) from 2^53 up",
                "games.amount: 2 text value(s), but the column is INTEGER",
                "PROBLEM: games: 1 row(s) fail: unreadable games.amount: a number that is not whole",
                "PROBLEM: games: 1 row(s) fail: unreadable games.amount: an amount out of range",
                "PROBLEM: games: 2 row(s) fail: unreadable games.amount: text instead of a number",
            ]
        );
    }

    #[test]
    fn other_tables_and_columns_are_named() {
        let directory = new_files();
        let sql = "CREATE TABLE \"odd \"\" name\" (a); INSERT INTO \"odd \"\" name\" VALUES (1), (2);
            ALTER TABLE hold_marks ADD COLUMN extra BLOB; CREATE TRIGGER t AFTER DELETE ON hold_marks BEGIN SELECT 1; END;";
        change(directory.path(), "hold-marks.sqlite", sql);
        assert_eq!(
            about(directory.path(), "hold-marks.sqlite"),
            [
                "hold_marks: 0 row(s)",
                "hold_marks: the bot does not use column extra",
                "hold_marks: the bot does not use trigger t",
                "odd \" name: 2 row(s) that the bot does not use",
            ]
        );
    }

    #[test]
    fn another_default_or_other_spaces_are_no_problem() {
        let directory = new_files();
        let sql = "DROP TABLE pending_game_creations; DROP INDEX idx_games_chat_id;
            CREATE INDEX idx_games_chat_id  ON games(\n chat_id );
            CREATE TABLE lines (a);";
        change(directory.path(), "games.sqlite", sql);
        let old = "ALTER TABLE hold_marks RENAME TO old; CREATE TABLE hold_marks (wallet TEXT NOT NULL,
            mint TEXT NOT NULL, price_usd REAL NOT NULL DEFAULT 1, seen_at INTEGER NOT NULL, PRIMARY KEY (wallet, mint));
            DROP TABLE old;";
        change(directory.path(), "hold-marks.sqlite", old);
        let report = verify(&files(directory.path()), Some(SECRET), wallet);
        assert_eq!(report.problems, 0, "{}", report.text);
        assert!(report.text.contains("  pending_game_creations: the start adds this table\n"));
        assert_eq!(
            about(directory.path(), "hold-marks.sqlite"),
            ["hold_marks: 0 row(s)", "hold_marks: column price_usd is REAL NOT NULL DEFAULT 1, not REAL NOT NULL",]
        );
    }

    #[test]
    fn a_wrong_table_is_a_problem() {
        let directory = new_files();
        std::fs::remove_file(directory.path().join("hold-marks.sqlite")).unwrap();
        change(
            directory.path(),
            "hold-marks.sqlite",
            "CREATE TABLE hold_marks (wallet TEXT, mint TEXT, price_usd TEXT)",
        );
        change(directory.path(), "hold-marks.sqlite", "INSERT INTO hold_marks VALUES ('w', 'm', '2')");
        assert_eq!(
            about(directory.path(), "hold-marks.sqlite"),
            [
                "hold_marks: the start adds column seen_at",
                "hold_marks: 1 row(s)",
                "PROBLEM: hold_marks: column mint is TEXT, not TEXT NOT NULL KEY 2",
                "PROBLEM: hold_marks: column price_usd is TEXT, not REAL NOT NULL",
                "PROBLEM: hold_marks: column wallet is TEXT, not TEXT NOT NULL KEY 1",
                "PROBLEM: hold_marks: column seen_at is missing",
                "PROBLEM: hold_marks: 1 row(s) fail: unreadable hold_marks.price_usd: text instead of a number",
            ]
        );
    }

    #[test]
    fn a_damaged_file_is_a_problem() {
        let directory = new_files();
        // SQLite checks NOT NULL only on a write, so a changed definition leaves a bad row.
        change(
            directory.path(),
            "tokens.sqlite",
            "DROP TABLE known_tokens;
            CREATE TABLE known_tokens (token_mint TEXT PRIMARY KEY, token_ticker TEXT, decimals INTEGER NOT NULL,
                added_at INTEGER NOT NULL);
            INSERT INTO known_tokens VALUES ('m', NULL, 6, 1);
            PRAGMA writable_schema = ON;
            UPDATE sqlite_schema SET sql = replace(sql, 'token_ticker TEXT', 'token_ticker TEXT NOT NULL');",
        );
        let lines = about(directory.path(), "tokens.sqlite");
        assert_eq!(lines[0], "PROBLEM: the integrity check finds 1 fault(s)");
        assert_eq!(lines[1], "known_tokens: the start adds column token_program_id");
        std::fs::write(directory.path().join("tokens.sqlite"), "x".repeat(4096)).unwrap();
        let lines = about(directory.path(), "tokens.sqlite");
        assert_eq!(lines, ["PROBLEM: database error: file is not a database"]);
    }

    #[test]
    fn only_the_files_of_optional_parts_can_be_missing() {
        let directory = tempfile::tempdir().unwrap();
        for file in ["games", "faucets", "chat-settings", "tokens", "transaction-history", "hold-marks"] {
            assert_eq!(about(directory.path(), &format!("{file}.sqlite")), ["PROBLEM: no such file"]);
        }
        for file in ["lightning.sqlite", "evm-bot.sqlite", "swaps.sqlite"] {
            assert_eq!(about(directory.path(), file), ["no such file"]);
        }
        assert_eq!(verify(&files(directory.path()), Some(SECRET), wallet).problems, 6);
        assert!(std::fs::read_dir(directory.path()).unwrap().next().is_none());
    }

    #[test]
    fn lightning_orders_need_the_secret() {
        let directory = new_files();
        let sql = "INSERT INTO lightning_deposits (id, owner, destination, sats, quotedSol, state, created, payload)
            VALUES ('a', '1', 'w', '1', '1', 'active', 1, 'closed')";
        change(directory.path(), "lightning.sqlite", sql);
        let error = "unreadable lightning_deposits.payload: an order that this secret does not open";
        let problem = format!("PROBLEM: lightning_deposits: 1 row(s) fail: {error}");
        assert_eq!(about(directory.path(), "lightning.sqlite").last(), Some(&problem));
        let report = verify(&files(directory.path()), None, wallet);
        assert_eq!(report.problems, 0);
        assert!(report.text.contains("  The orders are not opened, because FIXEDFLOAT_API_SECRET is not set\n"));
    }

    #[test]
    fn evm_bodies_must_be_json() {
        let directory = new_files();
        let sql = "INSERT INTO invitations VALUES ('g', '1', '{\"a\": [1]}'), ('g', '2', '{');";
        change(directory.path(), "evm-bot.sqlite", sql);
        let lines = about(directory.path(), "evm-bot.sqlite");
        let problem = "PROBLEM: invitations: 1 row(s) fail: unreadable invitations.body: text that is not JSON";
        assert_eq!(lines.last().unwrap(), problem);
        assert_eq!(lines.iter().filter(|line| line.starts_with("PROBLEM")).count(), 1);
    }

    #[test]
    fn every_table_with_data_for_the_bot_has_a_reader() {
        let layouts = [
            games::layout(),
            faucets::layout(),
            chats::layout(),
            tokens::layout(),
            history::layout(),
            hold_marks::layout(),
            lightning::layout(None),
            evm::layout(),
            swaps::layout(),
        ];
        let mut unread = Vec::new();
        for layout in layouts {
            let conn = Connection::open_in_memory().unwrap();
            (layout.upgrade)(&conn).unwrap();
            let tables = schema(&conn).unwrap().into_keys();
            unread.extend(tables.filter(|table| layout.readers.iter().all(|(read, _)| read != table)));
        }
        // The bot only writes these, or only uses them in conditions and counts.
        assert_eq!(
            unread,
            [
                "game_creation_requests",
                "game_message_deliveries",
                "wrapped_announcements",
                "wrapped_tips",
                "faucet_commands",
                "chat_settings",
                "transaction_history",
                "lightning_recovery_audit",
            ]
        );
    }

    #[test]
    fn files_of_every_older_version_have_the_right_tables_after_the_start() {
        let recorded = [
            ("games.sqlite", include_str!("../fixtures/stores/games.json")),
            ("faucets.sqlite", include_str!("../fixtures/stores/faucets.json")),
            ("chat-settings.sqlite", include_str!("../fixtures/stores/chats.json")),
            ("tokens.sqlite", include_str!("../fixtures/stores/tokens.json")),
            ("transaction-history.sqlite", include_str!("../fixtures/stores/history.json")),
            ("hold-marks.sqlite", include_str!("../fixtures/stores/hold-marks.json")),
            ("lightning.sqlite", include_str!("../fixtures/stores/lightning.json")),
            ("evm-bot.sqlite", include_str!("../fixtures/stores/evm.json")),
        ];
        let directory = tempfile::tempdir().unwrap();
        let mut broken = Vec::new();
        for (file, fixture) in recorded {
            for old in section(fixture, "upgrades") {
                let path = directory.path().join(file);
                if path.exists() {
                    std::fs::remove_file(path).unwrap();
                }
                for sql in old["sql"].as_array().unwrap() {
                    change(directory.path(), file, sql.as_str().unwrap());
                }
                let lines = about(directory.path(), file);
                if lines.iter().any(|line| line.starts_with("PROBLEM") && line.contains(": column ")) {
                    broken.push(old["commit"].as_str().unwrap().to_string());
                }
                assert!(!lines.iter().any(|line| line.starts_with("PROBLEM") && line.contains(" index ")), "{lines:?}");
            }
        }
        // The TypeScript bot does not upgrade these three either: it could not save a game in them.
        assert_eq!(broken, ["43cd05a", "41a30d3", "8865c2e"]);
    }
}
