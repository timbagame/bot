//! Tables of `games.sqlite`, and the upgrades that files from older versions need.

use rusqlite::Connection;

use crate::store::{add_columns, run, Result};

/// Index statements are apart from the tables, because an old table can lack their columns.
const TABLES: &str = "
CREATE TABLE IF NOT EXISTS games (
    game_address TEXT PRIMARY KEY,
    creator_telegram_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    winner_address TEXT,
    completed_at INTEGER,
    message_id INTEGER,
    chat_id INTEGER,
    game_type TEXT NOT NULL,
    token_mint TEXT,
    token_ticker TEXT,
    max_players INTEGER,
    min_players INTEGER,
    last_slot TEXT,
    last_slot_timestamp INTEGER,
    total_amount INTEGER,
    participant_addresses TEXT,
    fee_amount_raw TEXT,
    completion_signature TEXT,
    completion_network_fee_lamports TEXT
);
CREATE TABLE IF NOT EXISTS wrapped_announcements (chat_id INTEGER NOT NULL, year INTEGER NOT NULL, PRIMARY KEY(chat_id,year));
CREATE TABLE IF NOT EXISTS wrapped_tips (
    signature TEXT PRIMARY KEY,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    recorded_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS moved_chats (old_id INTEGER PRIMARY KEY, new_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS player_mappings (
    public_key TEXT PRIMARY KEY,
    telegram_id TEXT NOT NULL,
    display_name TEXT
);
CREATE TABLE IF NOT EXISTS game_participants (
    game_address TEXT NOT NULL,
    telegram_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'confirmed',
    join_signature TEXT,
    last_verified_at INTEGER,
    PRIMARY KEY (game_address, telegram_id),
    FOREIGN KEY (game_address) REFERENCES games(game_address)
);
CREATE TABLE IF NOT EXISTS game_messages (
    game_address TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (game_address, chat_id),
    FOREIGN KEY (game_address) REFERENCES games(game_address)
);
CREATE TABLE IF NOT EXISTS game_message_deliveries (
    game_address TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'reserved',
    message_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (game_address, chat_id),
    FOREIGN KEY (game_address) REFERENCES games(game_address)
);
CREATE TABLE IF NOT EXISTS pending_game_creations (
    game_address TEXT PRIMARY KEY,
    creator_telegram_id TEXT NOT NULL,
    creator_display_name TEXT,
    amount INTEGER NOT NULL,
    game_type TEXT NOT NULL,
    token_mint TEXT NOT NULL,
    token_ticker TEXT NOT NULL,
    max_players INTEGER NOT NULL,
    min_players INTEGER NOT NULL,
    chat_id INTEGER NOT NULL,
    timeout_seconds INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    transaction_signature TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'confirmed',
    is_private INTEGER,
    transaction_blockhash TEXT,
    last_valid_block_height INTEGER,
    signed_transaction_base64 TEXT,
    reply_to_message_id INTEGER,
    on_chain_created_at INTEGER,
    submission_lease_id TEXT,
    submission_lease_expires_at INTEGER,
    resolution_reason TEXT,
    resolved_by TEXT,
    resolved_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_attempt_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS game_challenges (
    game_address TEXT PRIMARY KEY,
    challenged_telegram_id TEXT NOT NULL,
    challenged_display_name TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
-- The challenged players after the first one, who stays in game_challenges:
-- a bot from before several could be named then lets only them in.
CREATE TABLE IF NOT EXISTS game_challenge_extra_players (
    game_address TEXT NOT NULL,
    position INTEGER NOT NULL,
    telegram_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (game_address, position)
);
CREATE TABLE IF NOT EXISTS username_mappings (
    normalized_username TEXT PRIMARY KEY,
    telegram_id TEXT NOT NULL,
    display_name TEXT,
    updated_at INTEGER NOT NULL,
    trusted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS chat_membership_cache (
    chat_id INTEGER NOT NULL,
    telegram_id TEXT NOT NULL,
    is_member INTEGER NOT NULL,
    checked_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, telegram_id)
);
CREATE TABLE IF NOT EXISTS game_creation_requests (
    creator TEXT NOT NULL, chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
    game_address TEXT NOT NULL, PRIMARY KEY (creator, chat_id, message_id));
-- The chats that miss the last state of a game. With is_new, the chat waits for the message of a game
-- that somebody made there. It replies to one message and replaces another one.
CREATE TABLE IF NOT EXISTS late_game_messages (
    game_address TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    is_new INTEGER NOT NULL DEFAULT 0,
    request_message_id INTEGER,
    placeholder_message_id INTEGER,
    PRIMARY KEY (game_address, chat_id)
);
-- The messages that say that a game is on its way, while pending_game_creations does not have it.
CREATE TABLE IF NOT EXISTS creating_messages (
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    PRIMARY KEY (chat_id, message_id)
);
";

const INDEXES: &str = "
CREATE INDEX IF NOT EXISTS idx_wrapped_tips_sender_recorded_at ON wrapped_tips(sender, recorded_at);
CREATE INDEX IF NOT EXISTS idx_wrapped_tips_recipient_recorded_at ON wrapped_tips(recipient, recorded_at);
CREATE INDEX IF NOT EXISTS idx_wrapped_tips_chat_recorded_at ON wrapped_tips(chat_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_game_message_deliveries_retry ON game_message_deliveries(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_pending_game_creations_retry ON pending_game_creations(next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_game_participants_game_status ON game_participants (game_address, status);
CREATE INDEX IF NOT EXISTS idx_game_participants_game_status_joined ON game_participants (game_address, status, joined_at);
CREATE INDEX IF NOT EXISTS idx_game_participants_telegram_status ON game_participants (telegram_id, status);
CREATE INDEX IF NOT EXISTS idx_player_mappings_telegram_id ON player_mappings (telegram_id);
CREATE INDEX IF NOT EXISTS idx_username_mappings_telegram_id ON username_mappings (telegram_id);
CREATE INDEX IF NOT EXISTS idx_games_chat_id ON games (chat_id);
CREATE INDEX IF NOT EXISTS idx_games_creator_id ON games (creator_telegram_id);
CREATE INDEX IF NOT EXISTS idx_games_winner_address ON games (winner_address);
CREATE INDEX IF NOT EXISTS idx_games_expires_at ON games (expires_at);
CREATE INDEX IF NOT EXISTS idx_games_status_expires_created ON games (status, expires_at, created_at);
CREATE INDEX IF NOT EXISTS idx_membership_cache_checked_at ON chat_membership_cache (checked_at);
";

/// New files get these columns here too, so both versions create them in the same order.
const ADDED_COLUMNS: &[(&str, &[&str])] = &[
    (
        "game_participants",
        &["status TEXT NOT NULL DEFAULT 'confirmed'", "join_signature TEXT", "last_verified_at INTEGER"],
    ),
    // The details of a tip. They are empty in the tips from before these columns, and in the tips
    // that are too old for the lists. Timba Wrapped still counts those.
    (
        "wrapped_tips",
        &[
            "chat_id INTEGER",
            "sender_name TEXT",
            "recipient_name TEXT",
            "amount INTEGER",
            "token_ticker TEXT",
            "token_decimals INTEGER",
            "usd REAL",
        ],
    ),
    ("player_mappings", &["display_name TEXT"]),
    // Old rows can come from display names, which anyone can choose. They stay unused until
    // Telegram reports the username.
    ("username_mappings", &["trusted INTEGER NOT NULL DEFAULT 0"]),
    (
        "games",
        &[
            "timeout_seconds INTEGER",
            "expires_at INTEGER",
            "total_amount INTEGER",
            "participant_addresses TEXT",
            "fee_amount_raw TEXT",
            "completion_signature TEXT",
            "completion_network_fee_lamports TEXT",
        ],
    ),
    (
        "pending_game_creations",
        &[
            // Rows from before this column do not prove a broadcast, so they stay ambiguous.
            "state TEXT NOT NULL DEFAULT 'unknown'",
            "is_private INTEGER",
            "transaction_blockhash TEXT",
            "transaction_prepared_at INTEGER",
            "recovery_checkpoint TEXT",
            "recovery_started_at INTEGER",
            "delivery_recovery_started_at INTEGER",
            "recovery_retry_not_before INTEGER",
            "recovery_paused_at INTEGER",
            "last_valid_block_height INTEGER",
            "signed_transaction_base64 TEXT",
            "reply_to_message_id INTEGER",
            "creation_message_id INTEGER",
            "replacement_count INTEGER NOT NULL DEFAULT 0",
            "replacement_history TEXT",
            "on_chain_created_at INTEGER",
            "submission_lease_id TEXT",
            "submission_lease_expires_at INTEGER",
            "resolution_reason TEXT",
            "resolved_by TEXT",
            "resolved_at INTEGER",
        ],
    ),
];

pub(super) fn upgrade(conn: &Connection, now: i64) -> Result<()> {
    conn.execute_batch(TABLES)?;
    for (table, columns) in ADDED_COLUMNS {
        add_columns(conn, table, columns)?;
    }
    conn.execute_batch(INDEXES)?;
    // `games` held the only message of a game before `game_messages`.
    run(
        conn,
        "INSERT INTO game_messages (game_address, chat_id, message_id, created_at)
        SELECT game_address, chat_id, message_id, ? FROM games
        WHERE chat_id IS NOT NULL AND message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM game_messages)",
        [now],
    )?;
    run(
        conn,
        "INSERT OR IGNORE INTO game_creation_requests
        SELECT creator_telegram_id, chat_id, reply_to_message_id, game_address
        FROM pending_game_creations WHERE reply_to_message_id IS NOT NULL",
        [],
    )?;
    Ok(())
}
