//! The EVM database: the chosen network of each chat and the signed EVM transactions.
//!
//! One file belongs to one deployment of the contract. Its name comes from the configuration.

use std::path::Path;

use rusqlite::{params, Connection};
use serde::de::IgnoredAny;

use super::{one, reader, run, Db, Durability, Keep, Layout, Record, Result, Rows, StoreError};

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS command_networks (
    id TEXT PRIMARY KEY,
    chain TEXT NOT NULL CHECK(chain IN ('solana', 'evm'))
);
CREATE TABLE IF NOT EXISTS network_tokens (chat TEXT PRIMARY KEY, token TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS network_preferences (
    chat TEXT PRIMARY KEY,
    chain TEXT NOT NULL CHECK(chain IN ('solana', 'evm'))
);
CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS actions (
    id TEXT PRIMARY KEY,
    user TEXT NOT NULL,
    chat INTEGER NOT NULL,
    message INTEGER NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    phase TEXT NOT NULL,
    raw TEXT,
    hash TEXT,
    notified INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS invitations (
    game TEXT NOT NULL,
    user TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (game, user)
);
CREATE TABLE IF NOT EXISTS game_messages (
    game TEXT NOT NULL,
    chat INTEGER NOT NULL,
    message INTEGER NOT NULL,
    body TEXT NOT NULL,
    creator TEXT NOT NULL,
    next_check INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (game, chat, message)
);
CREATE TABLE IF NOT EXISTS setups (id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS token_choices (id TEXT PRIMARY KEY, body TEXT NOT NULL, selected TEXT);
";

names! {
    pub enum Network {
        Solana = "solana",
        Evm = "evm",
    }
}

names! {
    pub enum ActionKind {
        Create = "create",
        Join = "join",
        Refund = "refund",
        Close = "close",
        Withdraw = "withdraw",
    }
}

names! {
    pub enum ActionPhase {
        /// Waits for the confirmation of the user.
        Proposal = "proposal",
        /// Nothing is signed.
        New = "new",
        /// The signed approval of a token is stored.
        Approval = "approval",
        /// The signed transaction is stored.
        Transaction = "transaction",
        Done = "done",
        Failed = "failed",
    }
}

/// Something that a user does with an EVM wallet.
#[derive(Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize, serde::Deserialize))]
pub struct Action {
    pub id: String,
    pub user: u64,
    pub chat: i64,
    pub message: i32,
    pub kind: ActionKind,
    /// JSON that depends on `kind`.
    pub body: String,
    pub phase: ActionPhase,
    /// The signed transaction, stored before the first broadcast.
    pub raw: Option<String>,
    pub hash: Option<String>,
}

/// The message that shows a game.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize, serde::Deserialize))]
pub struct GameMessage {
    pub game: String,
    pub chat: i64,
    pub message: i32,
    /// The text that the message has now.
    pub body: String,
    pub creator: u64,
}

/// The question whether a command means the Solana or the EVM token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenChoice {
    pub body: String,
    pub selected: Option<Network>,
}

fn read_action(row: &Record) -> Result<Action> {
    Ok(Action {
        id: row.text("id")?,
        user: row.parsed("user")?,
        chat: row.int("chat")?,
        message: row.int("message")?,
        kind: row.name("kind", ActionKind::parse)?,
        body: row.text("body")?,
        phase: row.name("phase", ActionPhase::parse)?,
        raw: row.opt_text("raw")?,
        hash: row.opt_text("hash")?,
    })
}

fn read_message(row: &Record) -> Result<GameMessage> {
    Ok(GameMessage {
        game: row.text("game")?,
        chat: row.int("chat")?,
        message: row.int("message")?,
        body: row.text("body")?,
        creator: row.parsed("creator")?,
    })
}

fn read_token_choice(row: &Record) -> Result<TokenChoice> {
    let selected = row.opt_text("selected")?.map(|_| row.name("selected", Network::parse));
    Ok(TokenChoice { body: row.text("body")?, selected: selected.transpose()? })
}

fn read_network(row: &Record) -> Result<Network> {
    row.name("chain", Network::parse)
}

pub(crate) fn layout() -> Layout {
    let json = |row: &Record| {
        let body = row.text("body")?;
        serde_json::from_str::<IgnoredAny>(&body).map_err(|_| row.unreadable("body", "text that is not JSON"))
    };
    let readers = vec![
        reader("command_networks", read_network),
        reader("network_tokens", |row| row.text("token")),
        reader("network_preferences", read_network),
        reader("identity", |row| row.text("value")),
        reader("actions", read_action),
        reader("actions", json),
        reader("invitations", json),
        reader("game_messages", read_message),
        reader("setups", json),
        reader("token_choices", read_token_choice),
        reader("token_choices", json),
    ];
    Layout { upgrade: |conn| Ok(conn.execute_batch(TABLES)?), readers }
}

fn update(conn: &Connection, action: &Action) -> Result<()> {
    let sql = "UPDATE actions SET body = ?, phase = ?, raw = ?, hash = ? WHERE id = ?";
    run(conn, sql, params![action.body, action.phase, action.raw, action.hash, action.id])?;
    Ok(())
}

fn is_busy(conn: &Connection, user: u64) -> Result<bool> {
    let sql = "SELECT 1 FROM actions WHERE user = ? AND phase IN ('new', 'approval', 'transaction')";
    Ok(conn.prepare_cached(sql)?.exists([user.to_string()])?)
}

fn network(conn: &Connection, chat: i64) -> Result<Network> {
    let sql = "SELECT chain FROM network_preferences WHERE chat = ?";
    let chain = one(conn, "network_preferences", sql, [chat.to_string()], read_network)?;
    Ok(chain.unwrap_or(Network::Solana))
}

fn save_message(conn: &Connection, message: &GameMessage) -> Result<()> {
    run(
        conn,
        "INSERT INTO game_messages (game, chat, message, body, creator) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(game, chat, message) DO UPDATE SET body = excluded.body",
        params![message.game, message.chat, message.message, message.body, message.creator.to_string()],
    )?;
    Ok(())
}

pub struct Evm(Db);

impl Evm {
    /// `identity` names the deployment. A file of another one is refused.
    pub fn open(path: &Path, identity: &str) -> Result<Self> {
        let upgrade = |conn: &Connection| {
            conn.execute_batch(TABLES)?;
            run(conn, "INSERT OR IGNORE INTO identity VALUES (1, ?)", [identity])?;
            let stored = one(conn, "identity", "SELECT value FROM identity", [], |row| row.text("value"))?;
            if stored.as_deref() != Some(identity) {
                return Err(StoreError::Refused("EVM bot database deployment mismatch"));
            }
            Ok(())
        };
        Db::open(path, Durability::Full, upgrade).map(Self)
    }

    /// The network of an update. The first answer stays: a repeated update must not go to
    /// another chain because someone changed the setting of the chat.
    pub fn command_network(&self, update_id: &str, chat: i64, selected: Option<Network>) -> Result<Network> {
        self.0.write(|tx| {
            let is_action = tx.prepare_cached("SELECT 1 FROM actions WHERE id = ?")?.exists([update_id])?;
            let first = match (is_action, selected) {
                (true, _) => Network::Evm,
                (false, Some(selected)) => selected,
                (false, None) => network(tx, chat)?,
            };
            run(tx, "INSERT OR IGNORE INTO command_networks VALUES (?, ?)", params![update_id, first])?;
            let sql = "SELECT chain FROM command_networks WHERE id = ?";
            let chain = one(tx, "command_networks", sql, [update_id], read_network)?;
            Ok(chain.unwrap_or(first))
        })
    }

    /// The address of the default token of a chat.
    pub fn token(&self, chat: i64) -> Result<Option<String>> {
        let sql = "SELECT token FROM network_tokens WHERE chat = ?";
        self.0.one("network_tokens", sql, [chat.to_string()], |row| row.text("token"))
    }

    pub fn set_token(&self, chat: i64, token: &str) -> Result<()> {
        let sql = "INSERT INTO network_tokens VALUES (?, ?) ON CONFLICT(chat) DO UPDATE SET token = excluded.token";
        self.0.run(sql, params![chat.to_string(), token])?;
        Ok(())
    }

    /// The network that a chat chose, or Solana.
    pub fn network(&self, chat: i64) -> Result<Network> {
        network(&self.0.conn(), chat)
    }

    pub fn set_network(&self, chat: i64, network: Network) -> Result<()> {
        let sql =
            "INSERT INTO network_preferences VALUES (?, ?) ON CONFLICT(chat) DO UPDATE SET chain = excluded.chain";
        self.0.run(sql, params![chat.to_string(), network])?;
        Ok(())
    }

    pub fn action(&self, id: &str) -> Result<Option<Action>> {
        self.0.one("actions", "SELECT * FROM actions WHERE id = ?", [id], read_action)
    }

    /// Actions with work to do, the oldest first.
    pub fn pending(&self) -> Result<Rows<Action>> {
        let sql = "SELECT * FROM actions WHERE phase IN ('new', 'approval', 'transaction') ORDER BY rowid";
        self.0.rows("actions", sql, [], read_action)
    }

    /// Every action of a user, also the finished ones.
    pub fn of_user(&self, user: u64) -> Result<Rows<Action>> {
        self.0.rows("actions", "SELECT * FROM actions WHERE user = ?", [user.to_string()], read_action)
    }

    /// Whether a user has a pending action. A second one would use the same nonce.
    pub fn is_busy(&self, user: u64) -> Result<bool> {
        is_busy(&self.0.conn(), user)
    }

    pub fn add(&self, action: &Action) -> Result<()> {
        self.0.write(|tx| {
            if is_busy(tx, action.user)? {
                return Err(StoreError::Refused("This wallet has a transaction awaiting confirmation"));
            }
            run(
                tx,
                "INSERT INTO actions (id, user, chat, message, kind, body, phase, raw, hash)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    action.id,
                    action.user.to_string(),
                    action.chat,
                    action.message,
                    action.kind,
                    action.body,
                    action.phase,
                    action.raw,
                    action.hash,
                ],
            )?;
            Ok(())
        })
    }

    /// Stores the body, the phase and the transaction of an action.
    pub fn update(&self, action: &Action) -> Result<()> {
        update(&self.0.conn(), action)
    }

    /// Stores the last phase of an action. A created game gets its message at the same time.
    pub fn finish(&self, action: &Action) -> Result<()> {
        self.0.write(|tx| {
            update(tx, action)?;
            if action.phase == ActionPhase::Done && action.kind == ActionKind::Create {
                let body: serde_json::Value = serde_json::from_str(&action.body).unwrap_or_default();
                let game = body.get("game").and_then(|game| game.as_str());
                let message = GameMessage {
                    game: game.ok_or(StoreError::Refused("The created game has no ID"))?.to_string(),
                    chat: action.chat,
                    message: action.message,
                    body: String::new(),
                    creator: action.user,
                };
                save_message(tx, &message)?;
            }
            Ok(())
        })
    }

    /// Finished actions whose user has no answer yet.
    pub fn unnotified(&self) -> Result<Rows<Action>> {
        let sql = "SELECT * FROM actions WHERE phase IN ('done', 'failed') AND notified = 0";
        self.0.rows("actions", sql, [], read_action)
    }

    pub fn mark_notified(&self, id: &str) -> Result<()> {
        self.0.run("UPDATE actions SET notified = 1 WHERE id = ?", [id])?;
        Ok(())
    }

    /// Stores the signed invitation of a player to a private game.
    pub fn invite(&self, game: &str, user: u64, body: &str) -> Result<()> {
        let sql = "INSERT INTO invitations VALUES (?, ?, ?) ON CONFLICT(game, user) DO UPDATE SET body = excluded.body";
        self.0.run(sql, params![game, user.to_string(), body])?;
        Ok(())
    }

    pub fn invitation(&self, game: &str, user: u64) -> Result<Option<String>> {
        let sql = "SELECT body FROM invitations WHERE game = ? AND user = ?";
        self.0.one("invitations", sql, params![game, user.to_string()], |row| row.text("body"))
    }

    /// Up to 100 game messages to check, the longest wait first.
    pub fn messages(&self, now: i64) -> Result<Rows<GameMessage>> {
        let sql = "SELECT * FROM game_messages WHERE next_check <= ? ORDER BY next_check LIMIT 100";
        self.0.rows("game_messages", sql, [now], read_message)
    }

    /// Checks a message again at `next_check`.
    pub fn defer_message(&self, message: &GameMessage, next_check: i64) -> Result<()> {
        let sql = "UPDATE game_messages SET next_check = ? WHERE game = ? AND chat = ? AND message = ?";
        self.0.run(sql, params![next_check, message.game, message.chat, message.message])?;
        Ok(())
    }

    /// Adds a message, or changes the text of a known one.
    pub fn save_message(&self, message: &GameMessage) -> Result<()> {
        save_message(&self.0.conn(), message)
    }

    /// The JSON of an unfinished game setup.
    pub fn setup(&self, id: &str) -> Result<Option<String>> {
        self.0.one("setups", "SELECT body FROM setups WHERE id = ?", [id], |row| row.text("body"))
    }

    pub fn save_setup(&self, id: &str, body: &str) -> Result<()> {
        let sql = "INSERT INTO setups VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body";
        self.0.run(sql, [id, body])?;
        Ok(())
    }

    /// The unfinished setup whose question a user answers. `question` is the message that asked.
    pub fn asking_setup(&self, user: u64, chat: i64, question: i32) -> Result<Option<String>> {
        let sql = "SELECT body FROM setups WHERE json_extract(body, '$.user') = ? AND json_extract(body, '$.chat') = ?
            AND json_extract(body, '$.prompt') = ? AND coalesce(json_extract(body, '$.done'), 0) = 0";
        self.0.one("setups", sql, params![user.to_string(), chat, question], |row| row.text("body"))
    }

    pub fn token_choice(&self, id: &str) -> Result<Option<TokenChoice>> {
        let sql = "SELECT body, selected FROM token_choices WHERE id = ?";
        self.0.one("token_choices", sql, [id], read_token_choice)
    }

    pub fn ask_token_choice(&self, id: &str, body: &str) -> Result<()> {
        self.0.run("INSERT OR IGNORE INTO token_choices (id, body) VALUES (?, ?)", [id, body])?;
        Ok(())
    }

    /// Stores the answer. The first one stays.
    pub fn choose_token(&self, id: &str, network: Network) -> Result<()> {
        let sql = "UPDATE token_choices SET selected = ? WHERE id = ? AND selected IS NULL";
        self.0.run(sql, params![network, id])?;
        Ok(())
    }

    /// Moves the choices of a group to the ID that it got as a supergroup. The messages with games
    /// stay behind, because no one can edit them any more.
    pub fn migrate_chat(&self, old: i64, new: i64, keep: Keep) -> Result<()> {
        let tables = ["network_preferences", "network_tokens"];
        self.0.write(|tx| keep.move_rows(tx, &tables, "chat", old.to_string(), new.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    fn store() -> (Evm, Connection, tempfile::TempDir) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("evm.sqlite");
        let evm = Evm::open(&path, "1:0xa").unwrap();
        (evm, Connection::open(path).unwrap(), directory)
    }

    fn action(id: &str, user: u64) -> Action {
        Action {
            id: id.into(),
            user,
            chat: -100,
            message: 4,
            kind: ActionKind::Create,
            body: "{}".into(),
            phase: ActionPhase::New,
            raw: None,
            hash: None,
        }
    }

    #[test]
    fn a_file_belongs_to_one_deployment() {
        let (evm, _, directory) = store();
        let path = directory.path().join("evm.sqlite");
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let pragma = |name| -> String {
            let sql = format!("SELECT CAST((SELECT * FROM pragma_{name}) AS TEXT)");
            evm.0.conn().query_row(&sql, [], |row| row.get(0)).unwrap()
        };
        assert_eq!(["journal_mode", "synchronous"].map(pragma), ["wal", "2"]);
        assert!(Evm::open(&path, "1:0xa").is_ok());
        let error = Evm::open(&path, "1:0xb").err().unwrap();
        assert_eq!(error.to_string(), "EVM bot database deployment mismatch");
    }

    #[test]
    fn a_wallet_has_one_pending_action() {
        let (evm, conn, _directory) = store();
        evm.add(&action("a", 7)).unwrap();
        assert!(evm.is_busy(7).unwrap());
        assert!(!evm.is_busy(8).unwrap());
        let refused = "This wallet has a transaction awaiting confirmation";
        assert_eq!(evm.add(&action("b", 7)).unwrap_err().to_string(), refused);
        evm.add(&action("c", 8)).unwrap();
        // An unreadable action still blocks the wallet, and reaches the caller.
        conn.execute_batch("UPDATE actions SET message = 'x' WHERE id = 'a'").unwrap();
        assert_eq!(evm.add(&action("b", 7)).unwrap_err().to_string(), refused);
        let pending = evm.pending().unwrap();
        assert_eq!(pending.len(), 2);
        assert_eq!(
            pending[0].as_ref().err().unwrap().to_string(),
            "unreadable actions.message: text instead of a number"
        );
        assert!(evm.action("a").is_err());
    }

    #[test]
    fn a_created_game_without_an_id_stays_unfinished() {
        let (evm, ..) = store();
        evm.add(&action("a", 7)).unwrap();
        let done = |body: &str| Action { phase: ActionPhase::Done, body: body.into(), ..action("a", 7) };
        for body in ["{}", "", "{\"game\":5}"] {
            assert_eq!(evm.finish(&done(body)).unwrap_err().to_string(), "The created game has no ID");
        }
        assert_eq!(evm.action("a").unwrap().unwrap().phase, ActionPhase::New);
        evm.finish(&done("{\"game\":\"0x1\"}")).unwrap();
        let message = GameMessage { game: "0x1".into(), chat: -100, message: 4, body: String::new(), creator: 7 };
        assert_eq!(evm.messages(0).unwrap().into_iter().collect::<Result<Vec<_>>>().unwrap(), [message]);
    }

    #[test]
    fn a_repeated_update_stays_on_its_network() {
        let (evm, ..) = store();
        assert_eq!(evm.command_network("1", -100, Some(Network::Evm)).unwrap(), Network::Evm);
        assert_eq!(evm.command_network("1", -100, Some(Network::Solana)).unwrap(), Network::Evm);
        assert_eq!(evm.command_network("2", -100, None).unwrap(), Network::Solana);
        evm.set_network(-100, Network::Evm).unwrap();
        assert_eq!(evm.command_network("2", -100, None).unwrap(), Network::Solana);
        assert_eq!(evm.command_network("3", -100, None).unwrap(), Network::Evm);
        evm.add(&action("4", 7)).unwrap();
        assert_eq!(evm.command_network("4", -100, Some(Network::Solana)).unwrap(), Network::Evm);
    }

    #[test]
    fn setups_change_and_the_first_token_choice_stays() {
        let (evm, ..) = store();
        assert_eq!(evm.setup("a").unwrap(), None);
        evm.save_setup("a", "1").unwrap();
        evm.save_setup("a", "2").unwrap();
        assert_eq!(evm.setup("a").unwrap().as_deref(), Some("2"));
        assert_eq!(evm.token_choice("1").unwrap(), None);
        let choice = |body: &str, selected| Some(TokenChoice { body: body.into(), selected });
        evm.ask_token_choice("1", "a").unwrap();
        evm.ask_token_choice("1", "b").unwrap();
        assert_eq!(evm.token_choice("1").unwrap(), choice("a", None));
        evm.choose_token("1", Network::Evm).unwrap();
        evm.choose_token("1", Network::Solana).unwrap();
        assert_eq!(evm.token_choice("1").unwrap(), choice("a", Some(Network::Evm)));
    }

    #[test]
    fn a_reply_finds_the_setup_that_asked() {
        let (evm, ..) = store();
        let setup = |chat: i64, rest: &str| format!(r#"{{"user":"7","chat":{chat},"prompt":5{rest}}}"#);
        evm.save_setup("done", &setup(-100, r#","done":true"#)).unwrap();
        assert_eq!(evm.asking_setup(7, -100, 5).unwrap(), None);
        evm.save_setup("open", &setup(-100, "")).unwrap();
        evm.save_setup("other", &setup(-200, r#","done":false"#)).unwrap();
        evm.save_setup("quiet", r#"{"user":"7","chat":-100}"#).unwrap();
        assert_eq!(evm.asking_setup(7, -100, 5).unwrap(), Some(setup(-100, "")));
        assert_eq!(evm.asking_setup(7, -200, 5).unwrap(), Some(setup(-200, r#","done":false"#)));
        for (user, chat, question) in [(8, -100, 5), (7, -300, 5), (7, -100, 6)] {
            assert_eq!(evm.asking_setup(user, chat, question).unwrap(), None, "{user} {chat} {question}");
        }
    }

    #[test]
    fn a_group_keeps_its_choices_as_a_supergroup() {
        for (keep, token) in [(Keep::Old, "0x1"), (Keep::New, "0x2")] {
            let (evm, ..) = store();
            evm.set_network(-5, Network::Evm).unwrap();
            evm.set_token(-5, "0x1").unwrap();
            evm.set_token(-100, "0x2").unwrap();
            evm.set_token(-6, "0x3").unwrap();
            evm.migrate_chat(-5, -100, keep).unwrap();
            evm.migrate_chat(-6, -6, keep).unwrap();
            let choices = |chat| (evm.network(chat).unwrap(), evm.token(chat).unwrap());
            assert_eq!(choices(-100), (Network::Evm, Some(token.into())), "{keep:?}");
            assert_eq!(choices(-5), (Network::Solana, None));
            assert_eq!(choices(-6), (Network::Solana, Some("0x3".into())));
        }
    }
}
