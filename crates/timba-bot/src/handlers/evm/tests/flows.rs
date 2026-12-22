//! What the TypeScript bot does, step by step, see `fixtures/evm/generate.ts`.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use timba_runtime::Shutdown;

use crate::handlers::evm::testing::{configure, NODE, ORACLE, VALUES};
use crate::handlers::evm::{cards, journal, message, open, press};
use crate::http::Response;
use crate::testing::{section, test_app, TestApp};

const FLOWS: &str = include_str!("../../../../fixtures/evm/flows.json");
/// The tables and the order of their rows.
const TABLES: [(&str, &str); 8] = [
    ("actions", "id"),
    ("command_networks", "id"),
    ("game_messages", "game, chat, message"),
    ("invitations", "game, user"),
    ("network_preferences", "chat"),
    ("network_tokens", "chat"),
    ("setups", "id"),
    ("token_choices", "id"),
];

type Rows = Vec<Value>;

/// The parameters of a request without what means nothing: the case of an address, and a zero.
fn plain(params: &Value) -> Value {
    let mut params: Value = serde_json::from_str(&params.to_string().to_lowercase()).unwrap();
    if let Some(call) = params.get_mut(0).and_then(Value::as_object_mut) {
        call.retain(|_, field| *field != "0x0");
    }
    params
}

/// The answer that the TypeScript bot got to the same request.
fn recorded(rows: &Value, request: &Value) -> Value {
    let (method, params) = (&request["method"], plain(&request["params"]));
    let row = rows.as_array().unwrap().iter().find(|row| row[0] == *method && plain(&row[1]) == params);
    let row = row.unwrap_or_else(|| panic!("the TypeScript bot does not send {request}\nbut {rows:#}"));
    row[2].clone()
}

/// The part of a call that a user can see.
fn seen(call: &(String, Value)) -> (String, Value) {
    let (method, params) = call;
    let fields = ["chat_id", "message_id", "text", "parse_mode", "reply_markup", "show_alert"];
    let known = fields.iter().filter_map(|field| Some((field.to_string(), params.get(field)?.clone())));
    let mut known: Map<String, Value> = known.filter(|(_, value)| !value.is_null() && *value != "").collect();
    if let Some(rows) = known.get_mut("reply_markup").and_then(|markup| markup["inline_keyboard"].as_array_mut()) {
        rows.retain(|row| *row != json!([]));
    }
    (method.clone(), known.into())
}

fn cell(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Integer(number) => json!(number),
        ValueRef::Text(text) => json!(std::str::from_utf8(text).unwrap()),
        _ => Value::Null,
    }
}

/// The database as the fixture has it: without times and what only the Rust bot stores, and with JSON
/// for JSON.
fn database(test: &TestApp) -> BTreeMap<String, Rows> {
    let database = Connection::open(test.dir.path().join("evm.sqlite")).unwrap();
    let read = |(table, order): (&str, &str)| {
        let mut query = database.prepare(&format!("SELECT * FROM {table} ORDER BY {order}")).unwrap();
        let names: Vec<String> = query.column_names().map(str::to_string).collect();
        let rows = query.query_map([], |row| {
            let cells = names.iter().enumerate().map(|(index, name)| Ok((name.clone(), cell(row.get_ref(index)?))));
            cells.collect::<rusqlite::Result<Map<String, Value>>>()
        });
        let plain = |mut row: Map<String, Value>| {
            row.remove("next_check");
            let body = row.get("body").and_then(Value::as_str).filter(|_| table != "game_messages");
            if let Some(body) = body {
                let mut body: Map<String, Value> = serde_json::from_str(body).unwrap();
                body.retain(|name, _| !["createdAt", "nextNonce", "update"].contains(&name.as_str()));
                row.insert("body".into(), body.into());
            }
            Value::Object(row)
        };
        (table.to_string(), rows.unwrap().map(|row| plain(row.unwrap())).collect())
    };
    TABLES.into_iter().map(read).collect()
}

async fn replay(name: &str, steps: &[Value]) {
    let test = test_app();
    let now: Arc<Mutex<Value>> = Arc::default();
    let answers = now.clone();
    let metadata = section(VALUES, "metadata").remove(0);
    test.http.on(move |request| {
        let step = answers.lock().unwrap();
        let body: Value = request.body.as_deref().map_or(Value::Null, |body| serde_json::from_slice(body).unwrap());
        let answer = if request.url == NODE {
            recorded(&step["rpc"], &body)
        } else if request.url == format!("{ORACLE}evm/config") {
            metadata.clone()
        } else {
            let path = request.url.strip_prefix(ORACLE)?;
            let mut rows = step["oracle"].as_array().unwrap().iter();
            let row = rows.find(|row| row[0] == format!("/{path}") && row[1] == body);
            row.unwrap_or_else(|| panic!("the TypeScript bot does not send {body} to {path}"))[2].clone()
        };
        Some(Ok(Response { status: 200, headers: Vec::new(), body: answer.to_string().into_bytes() }))
    });
    open(&test.app, &configure(&test, |_| ())).unwrap();
    let mut expected = database(&test);
    for (index, step) in steps.iter().enumerate() {
        *now.lock().unwrap() = step.clone();
        test.tg.take_calls();
        match step.get("update") {
            Some(update) => {
                let ctx = test.ctx(update.clone());
                match update["callback_query"]["data"].as_str() {
                    Some(data) => press(&ctx, data).await.unwrap(),
                    None => drop(message(&ctx).await.unwrap()),
                }
            }
            None => {
                test.sql("evm.sqlite", "UPDATE game_messages SET next_check = 0");
                journal::run(test.app.clone(), Shutdown::default()).await.unwrap();
                cards::run(test.app.clone(), Shutdown::default()).await.unwrap();
            }
        }
        let place = format!("step {index} of {name:?}: {}", step["update"]);
        let told: Vec<_> = test.tg.take_calls().iter().map(seen).collect();
        let wanted: Vec<(String, Value)> = serde_json::from_value(step["telegram"].clone()).unwrap();
        assert_eq!(told, wanted.iter().map(seen).collect::<Vec<_>>(), "{place}");
        let changes: BTreeMap<String, Rows> = serde_json::from_value(step["database"].clone()).unwrap();
        expected.extend(changes);
        for (table, rows) in database(&test) {
            assert_eq!(rows, expected[&table], "{table} after {place}");
        }
    }
}

#[tokio::test(start_paused = true)]
async fn every_flow_is_the_one_of_the_typescript_bot() {
    // The Rust bot shows every digit of a stake.
    let flows = FLOWS.replace("🔎 • 1.2k TEST<", "🔎 • 1,234.56789 TEST<");
    let flows: Map<String, Value> = serde_json::from_str(&flows).unwrap();
    assert!(flows.len() >= 10);
    for (name, steps) in &flows {
        replay(name, steps.as_array().unwrap()).await;
    }
}
