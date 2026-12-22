//! Reads every row of the SQLite files that the bot left behind.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::fakes::fixedfloat::open_stored_order;

fn files(directory: &Path) -> Result<Vec<PathBuf>> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(directory).with_context(|| format!("read {}", directory.display()))? {
        let path = entry?.path();
        if path.is_dir() {
            out.extend(files(&path)?);
        } else if std::fs::read(&path)?.starts_with(b"SQLite format 3\0") {
            out.push(path);
        }
    }
    out.sort();
    Ok(out)
}

fn cell(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) => json!(number),
        ValueRef::Real(number) => json!(number),
        ValueRef::Text(bytes) => {
            let text = String::from_utf8_lossy(bytes).into_owned();
            if let Some(order) = open_stored_order(&text) {
                return json!({ "encrypted": order });
            }
            let nested = text.starts_with('{') || text.starts_with('[');
            let parsed = nested.then(|| serde_json::from_str::<Value>(&text).ok()).flatten();
            parsed.map_or(Value::String(text), |value| json!({ "json": value }))
        }
        ValueRef::Blob(bytes) => {
            json!({ "blob": bytes.len(), "sha256": hex::encode(Sha256::digest(bytes)) })
        }
    }
}

fn table(connection: &Connection, name: &str) -> Result<Value> {
    let quoted = name.replace('"', "\"\"");
    // Tables without a row id come in the order of their primary key.
    let mut statement = connection
        .prepare(&format!("SELECT * FROM \"{quoted}\" ORDER BY rowid"))
        .or_else(|_| connection.prepare(&format!("SELECT * FROM \"{quoted}\"")))?;
    let columns: Vec<String> = statement.column_names().map(str::to_owned).collect();
    let mut rows = statement.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let mut fields = Map::new();
        for (index, column) in columns.iter().enumerate() {
            fields.insert(column.clone(), cell(row.get_ref(index)?));
        }
        out.push(Value::Object(fields));
    }
    Ok(Value::Array(out))
}

/// `{ file: { table: [row] } }`, with files and tables sorted by name.
pub fn dump(directory: &Path) -> Result<Value> {
    let mut out = Map::new();
    for path in files(directory)? {
        let connection = Connection::open(&path).with_context(|| format!("open {}", path.display()))?;
        let mut names = connection.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )?;
        let names: Vec<String> = names.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?;
        let mut tables = Map::new();
        for name in names {
            let rows = table(&connection, &name).with_context(|| format!("table {name} of {}", path.display()))?;
            tables.insert(name, rows);
        }
        let name = path.strip_prefix(directory).unwrap_or(&path).display().to_string();
        out.insert(name, Value::Object(tables));
    }
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_kind_of_cell_is_readable() {
        let directory = std::env::temp_dir().join(format!("parity-database-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let connection = Connection::open(directory.join("a.db")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT, raw BLOB);
                 INSERT INTO t VALUES (2, '{\"a\":1}', x'00ff'), (1, 'plain', NULL);
                 CREATE TABLE k (name TEXT PRIMARY KEY) WITHOUT ROWID;
                 INSERT INTO k VALUES ('b'), ('a');",
            )
            .unwrap();
        drop(connection);
        std::fs::write(directory.join("notes.txt"), "not a database").unwrap();
        let dump = dump(&directory).unwrap();
        std::fs::remove_dir_all(&directory).unwrap();
        assert_eq!(dump.pointer("/a.db/k"), Some(&json!([{ "name": "a" }, { "name": "b" }])));
        assert_eq!(dump.pointer("/a.db/t/0"), Some(&json!({ "id": 1, "body": "plain", "raw": null })));
        assert_eq!(dump.pointer("/a.db/t/1/body/json/a"), Some(&json!(1)));
        assert_eq!(dump.pointer("/a.db/t/1/raw/blob"), Some(&json!(2)));
        assert_eq!(dump.as_object().unwrap().len(), 1);
    }
}
