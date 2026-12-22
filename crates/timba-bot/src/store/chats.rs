//! `chat-settings.sqlite`: the default token, the game settings and the buy alerts of a chat.

use std::path::Path;

use rusqlite::{named_params, params, Connection};

use super::{add_columns, one, readable, reader, run, Amount, Db, Durability, Layout, Record, Result};
use crate::format::own_ticker;

/// Stands in a media column of a chat that wants text only.
pub const NO_MEDIA: &str = "__DISABLED__";

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS chat_token_configs (
    chat_id INTEGER PRIMARY KEY,
    token_mint TEXT NOT NULL,
    token_ticker TEXT NOT NULL,
    set_by_telegram_id TEXT NOT NULL,
    set_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_settings (
    chat_id INTEGER PRIMARY KEY,
    chat_title TEXT,
    chat_type TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_game_settings (
    chat_id INTEGER PRIMARY KEY,
    coinflip_max_players INTEGER,
    giveaway_max_players INTEGER,
    timeout_seconds INTEGER,
    coinflip_default_privacy TEXT,
    giveaway_default_privacy TEXT,
    coinflip_video_id TEXT,
    giveaway_video_id TEXT,
    coinflip_media_type TEXT,
    giveaway_media_type TEXT,
    set_by_telegram_id TEXT,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_buy_alerts (
    chat_id INTEGER PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    token_mint TEXT,
    token_ticker TEXT,
    min_sol_lamports INTEGER,
    media_file_id TEXT,
    media_type TEXT,
    set_by_telegram_id TEXT,
    updated_at INTEGER NOT NULL
);
";

const ADDED_COLUMNS: &[(&str, &[&str])] = &[
    (
        "chat_game_settings",
        &[
            "coinflip_default_privacy TEXT",
            "giveaway_default_privacy TEXT",
            "coinflip_video_id TEXT",
            "giveaway_video_id TEXT",
            "coinflip_media_type TEXT",
            "giveaway_media_type TEXT",
            "join_notifications_external INTEGER",
            "join_notifications_per_minute INTEGER",
            "global_public_game_feed INTEGER",
        ],
    ),
    ("chat_buy_alerts", &["media_file_id TEXT", "media_type TEXT"]),
];

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct ChatToken {
    pub chat_id: i64,
    pub token_mint: String,
    pub token_ticker: String,
    pub set_by_telegram_id: String,
    pub set_at: i64,
}

names! {
    pub enum Privacy {
        Public = "public",
        Private = "private",
    }
}

names! {
    pub enum MediaType {
        Photo = "photo",
        Video = "video",
        Animation = "animation",
    }
}

/// The game settings of a chat. `None` means the default of the bot.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct GameSettings {
    pub coinflip_max_players: Option<u32>,
    pub giveaway_max_players: Option<u32>,
    pub timeout_seconds: Option<i64>,
    pub coinflip_default_privacy: Option<Privacy>,
    pub giveaway_default_privacy: Option<Privacy>,
    /// A Telegram file ID, or [`NO_MEDIA`].
    pub coinflip_video_id: Option<String>,
    pub giveaway_video_id: Option<String>,
    pub coinflip_media_type: Option<MediaType>,
    pub giveaway_media_type: Option<MediaType>,
    /// Whether the chat hears about joins to games from other chats.
    pub join_notifications_external: Option<bool>,
    /// 0 turns the notifications off.
    pub join_notifications_per_minute: Option<u32>,
    /// Whether the chat gets the new public games of all chats.
    pub global_public_game_feed: Option<bool>,
    pub set_by_telegram_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct BuyAlerts {
    pub enabled: bool,
    pub token_mint: Option<String>,
    pub token_ticker: Option<String>,
    pub min_sol_lamports: Option<u64>,
    /// A Telegram file ID, or [`NO_MEDIA`].
    pub media_file_id: Option<String>,
    pub media_type: Option<MediaType>,
    pub set_by_telegram_id: Option<String>,
}

fn read_token(row: &Record) -> Result<ChatToken> {
    let token_mint = row.text("token_mint")?;
    Ok(ChatToken {
        chat_id: row.int("chat_id")?,
        token_ticker: own_ticker(row.text("token_ticker")?, &token_mint),
        token_mint,
        set_by_telegram_id: row.text("set_by_telegram_id")?,
        set_at: row.int("set_at")?,
    })
}

/// Everything but "public" is private, so an unknown value never shows a private game.
fn read_privacy(row: &Record, column: &'static str) -> Result<Option<Privacy>> {
    let name = row.opt_text(column)?.filter(|name| !name.is_empty());
    Ok(name.map(|name| if name == "public" { Privacy::Public } else { Privacy::Private }))
}

/// An empty text also stands for no choice.
fn read_media(row: &Record, column: &'static str) -> Result<Option<String>> {
    Ok(row.opt_text(column)?.filter(|media| !media.is_empty()))
}

fn read_media_type(row: &Record, column: &'static str) -> Result<Option<MediaType>> {
    Ok(row.opt_text(column)?.and_then(|name| MediaType::parse(&name)))
}

fn read_game_settings(row: &Record) -> Result<GameSettings> {
    Ok(GameSettings {
        coinflip_max_players: row.opt_int("coinflip_max_players")?,
        giveaway_max_players: row.opt_int("giveaway_max_players")?,
        timeout_seconds: row.opt_int("timeout_seconds")?,
        coinflip_default_privacy: read_privacy(row, "coinflip_default_privacy")?,
        giveaway_default_privacy: read_privacy(row, "giveaway_default_privacy")?,
        coinflip_video_id: read_media(row, "coinflip_video_id")?,
        giveaway_video_id: read_media(row, "giveaway_video_id")?,
        coinflip_media_type: read_media_type(row, "coinflip_media_type")?,
        giveaway_media_type: read_media_type(row, "giveaway_media_type")?,
        join_notifications_external: row.opt_flag("join_notifications_external")?,
        join_notifications_per_minute: row.opt_int("join_notifications_per_minute")?,
        global_public_game_feed: row.opt_flag("global_public_game_feed")?,
        set_by_telegram_id: row.opt_text("set_by_telegram_id")?,
    })
}

fn read_buy_alerts(row: &Record) -> Result<BuyAlerts> {
    let token_mint = row.opt_text("token_mint")?;
    let token_ticker = row.opt_text("token_ticker")?;
    Ok(BuyAlerts {
        enabled: row.int::<i64>("enabled")? == 1,
        token_ticker: match &token_mint {
            Some(mint) => token_ticker.map(|ticker| own_ticker(ticker, mint)),
            None => token_ticker,
        },
        token_mint,
        min_sol_lamports: row.opt_amount("min_sol_lamports")?,
        media_file_id: read_media(row, "media_file_id")?,
        media_type: read_media_type(row, "media_type")?,
        set_by_telegram_id: row.opt_text("set_by_telegram_id")?,
    })
}

fn read_chat_buy_alerts(row: &Record) -> Result<(i64, BuyAlerts)> {
    Ok((row.int("chat_id")?, read_buy_alerts(row)?))
}

fn upgrade(conn: &Connection) -> Result<()> {
    conn.execute_batch(TABLES)?;
    ADDED_COLUMNS.iter().try_for_each(|(table, columns)| add_columns(conn, table, columns))
}

fn game_settings(conn: &Connection, chat_id: i64) -> Result<Option<GameSettings>> {
    let sql = "SELECT * FROM chat_game_settings WHERE chat_id = ?";
    one(conn, "chat_game_settings", sql, [chat_id], read_game_settings)
}

fn buy_alerts(conn: &Connection, chat_id: i64) -> Result<Option<BuyAlerts>> {
    one(conn, "chat_buy_alerts", "SELECT * FROM chat_buy_alerts WHERE chat_id = ?", [chat_id], read_buy_alerts)
}

pub(crate) fn layout() -> Layout {
    let readers = vec![
        reader("chat_token_configs", read_token),
        reader("chat_game_settings", |row| Ok((row.int::<i64>("chat_id")?, read_game_settings(row)?))),
        reader("chat_buy_alerts", read_chat_buy_alerts),
    ];
    Layout { upgrade, readers }
}

pub struct Chats(Db);

impl Chats {
    pub fn open(path: &Path) -> Result<Self> {
        Db::open(path, Durability::Normal, upgrade).map(Self)
    }

    pub fn set_default_token(&self, token: &ChatToken) -> Result<()> {
        self.0.run(
            "INSERT OR REPLACE INTO chat_token_configs (chat_id, token_mint, token_ticker, set_by_telegram_id, set_at)
            VALUES (?, ?, ?, ?, ?)",
            params![token.chat_id, token.token_mint, token.token_ticker, token.set_by_telegram_id, token.set_at],
        )?;
        Ok(())
    }

    pub fn default_token(&self, chat_id: i64) -> Result<Option<ChatToken>> {
        let sql = "SELECT * FROM chat_token_configs WHERE chat_id = ?";
        self.0.one("chat_token_configs", sql, [chat_id], read_token)
    }

    pub fn remove_default_token(&self, chat_id: i64) -> Result<()> {
        self.0.run("DELETE FROM chat_token_configs WHERE chat_id = ?", [chat_id])?;
        Ok(())
    }

    /// `None` when the chat never changed a setting.
    pub fn game_settings(&self, chat_id: i64) -> Result<Option<GameSettings>> {
        game_settings(&self.0.conn(), chat_id)
    }

    /// Lets `change` edit the settings of a chat, stores them and returns them.
    pub fn update_game_settings(
        &self,
        chat_id: i64,
        now: i64,
        change: impl FnOnce(&mut GameSettings),
    ) -> Result<GameSettings> {
        self.0.write(|tx| {
            let mut settings = game_settings(tx, chat_id)?.unwrap_or_default();
            change(&mut settings);
            run(
                tx,
                "INSERT OR REPLACE INTO chat_game_settings (
                    chat_id, coinflip_max_players, giveaway_max_players, timeout_seconds,
                    coinflip_default_privacy, giveaway_default_privacy, coinflip_video_id, giveaway_video_id,
                    coinflip_media_type, giveaway_media_type, join_notifications_external,
                    join_notifications_per_minute, global_public_game_feed, set_by_telegram_id, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    chat_id,
                    settings.coinflip_max_players,
                    settings.giveaway_max_players,
                    settings.timeout_seconds,
                    settings.coinflip_default_privacy,
                    settings.giveaway_default_privacy,
                    settings.coinflip_video_id,
                    settings.giveaway_video_id,
                    settings.coinflip_media_type,
                    settings.giveaway_media_type,
                    settings.join_notifications_external,
                    settings.join_notifications_per_minute,
                    settings.global_public_game_feed,
                    settings.set_by_telegram_id,
                    now,
                ],
            )?;
            Ok(settings)
        })
    }

    /// The chats that get the new public games of all chats.
    pub fn public_feed_chats(&self) -> Result<Vec<i64>> {
        let sql = "SELECT chat_id FROM chat_game_settings WHERE global_public_game_feed = 1 ORDER BY chat_id";
        self.0.rows("chat_game_settings", sql, [], |row| row.int("chat_id")).map(readable)
    }

    pub fn buy_alerts(&self, chat_id: i64) -> Result<Option<BuyAlerts>> {
        buy_alerts(&self.0.conn(), chat_id)
    }

    /// Lets `change` edit the buy alerts of a chat, stores them and returns them.
    pub fn update_buy_alerts(&self, chat_id: i64, now: i64, change: impl FnOnce(&mut BuyAlerts)) -> Result<BuyAlerts> {
        self.0.write(|tx| {
            let mut alerts = buy_alerts(tx, chat_id)?.unwrap_or_default();
            change(&mut alerts);
            run(
                tx,
                "INSERT OR REPLACE INTO chat_buy_alerts (
                    chat_id, enabled, token_mint, token_ticker, min_sol_lamports, media_file_id, media_type,
                    set_by_telegram_id, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    chat_id,
                    alerts.enabled,
                    alerts.token_mint,
                    alerts.token_ticker,
                    alerts.min_sol_lamports.map(Amount),
                    alerts.media_file_id,
                    alerts.media_type,
                    alerts.set_by_telegram_id,
                    now,
                ],
            )?;
            Ok(alerts)
        })
    }

    /// The chats with buy alerts, by chat ID.
    pub fn enabled_buy_alerts(&self) -> Result<Vec<(i64, BuyAlerts)>> {
        let sql = "SELECT * FROM chat_buy_alerts WHERE enabled = 1 ORDER BY chat_id";
        let alerts = self.0.rows("chat_buy_alerts", sql, [], read_chat_buy_alerts);
        alerts.map(readable)
    }

    /// Moves everything to the new ID that Telegram gives a group when it becomes a supergroup.
    pub fn migrate_chat(&self, old: i64, new: i64) -> Result<()> {
        self.0.write(|tx| {
            for table in ["chat_token_configs", "chat_settings", "chat_game_settings", "chat_buy_alerts"] {
                let sql = format!("UPDATE OR REPLACE {table} SET chat_id = :new WHERE chat_id = :old");
                run(tx, &sql, named_params! { ":new": new, ":old": old })?;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stored_ticker_of_sol_belongs_to_sol() {
        let directory = tempfile::tempdir().unwrap();
        let chats = Chats::open(&directory.path().join("chat-settings.sqlite")).unwrap();
        let wrapped = "So11111111111111111111111111111111111111112";
        for (mint, ticker, read) in [("Other", "$SOL", "TOKEN_OTHER"), (wrapped, "SOL", "SOL"), ("Wif", "$WIF", "$WIF")]
        {
            let (mint, ticker) = (mint.to_string(), ticker.to_string());
            chats
                .update_buy_alerts(1, 1, |alerts| {
                    alerts.token_mint = Some(mint.clone());
                    alerts.token_ticker = Some(ticker.clone());
                })
                .unwrap();
            assert_eq!(chats.buy_alerts(1).unwrap().unwrap().token_ticker.as_deref(), Some(read));
            let set_by_telegram_id = "7".into();
            let token = ChatToken { chat_id: 1, token_mint: mint, token_ticker: ticker, set_by_telegram_id, set_at: 1 };
            chats.set_default_token(&token).unwrap();
            assert_eq!(chats.default_token(1).unwrap().unwrap().token_ticker, read);
        }
        chats
            .update_buy_alerts(1, 1, |alerts| (alerts.token_mint, alerts.token_ticker) = (None, Some("SOL".into())))
            .unwrap();
        assert_eq!(chats.buy_alerts(1).unwrap().unwrap().token_ticker.as_deref(), Some("SOL"));
    }
}
