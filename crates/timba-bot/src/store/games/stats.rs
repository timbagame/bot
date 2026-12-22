//! Player statistics over all completed games except giveaways.

use std::collections::{BTreeMap, HashSet};

use rusqlite::params;

use super::Games;
use crate::store::{readable, Record, Result};

/// The token of a game without a stored mint.
const NATIVE_TOKEN: &str = "SOL";

/// What one player did in completed games. Amounts are in base units, by token mint.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PlayerStats {
    pub telegram_id: String,
    pub total_games: u32,
    pub games_won: u32,
    pub games_created: u32,
    pub games_joined: u32,
    /// The sum of the bets, over all tokens.
    pub total_volume: u128,
    /// Profit of the games won.
    pub won: BTreeMap<String, i128>,
    /// Bets of the games lost.
    pub lost: BTreeMap<String, i128>,
}

impl PlayerStats {
    /// Games won in percent, with one decimal.
    pub fn win_rate(&self) -> f64 {
        let total = u64::from(self.total_games.max(1));
        let tenths = (u64::from(self.games_won) * 2000 + total) / (2 * total);
        tenths as f64 / 10.0
    }

    /// Profit minus losses, by token mint.
    pub fn net(&self) -> BTreeMap<String, i128> {
        let mut net = self.won.clone();
        for (token, amount) in &self.lost {
            *net.entry(token.clone()).or_default() -= amount;
        }
        net
    }
}

/// One player in one game.
struct Played {
    telegram_id: String,
    created: bool,
    joined: bool,
    won: bool,
    amount: u64,
    total_amount: Option<u64>,
    token: String,
    participants: u32,
}

fn read_played(row: &Record) -> Result<Played> {
    let flag = |column| -> Result<bool> { Ok(row.opt_flag(column)? == Some(true)) };
    Ok(Played {
        telegram_id: row.text("telegram_id")?,
        created: flag("created")?,
        joined: flag("joined")?,
        won: flag("won")?,
        amount: row.amount("amount")?,
        total_amount: row.opt_amount("total_amount")?,
        token: row.opt_text("token_mint")?.unwrap_or_else(|| NATIVE_TOKEN.into()),
        participants: row.int("participants")?,
    })
}

/// Every player of every counted game. A player who has several roles has one row.
/// `?1` limits the rows to one player.
const PLAYED: &str = "
    WITH roles AS (
        SELECT game_address, creator_telegram_id AS telegram_id, 1 AS created, 0 AS joined, 0 AS won FROM games
        UNION ALL
        SELECT game_address, telegram_id, 0, 1, 0 FROM game_participants WHERE status = 'confirmed'
        UNION ALL
        SELECT g.game_address, pm.telegram_id, 0, 0, 1 FROM games g
        JOIN player_mappings pm ON pm.public_key = g.winner_address AND pm.public_key <> ''
    )
    SELECT r.telegram_id, MAX(r.created) AS created, MAX(r.joined) AS joined, MAX(r.won) AS won,
        g.amount, g.total_amount, g.token_mint,
        (SELECT COUNT(*) FROM game_participants p
            WHERE p.game_address = g.game_address AND p.status = 'confirmed') AS participants
    FROM roles r JOIN games g ON g.game_address = r.game_address
    WHERE g.status = 'completed' AND LOWER(g.winner_address) <> 'cancelled' AND g.game_type <> 'giveaway'
    AND r.telegram_id <> '' AND (?1 IS NULL OR r.telegram_id = ?1)
    GROUP BY r.telegram_id, g.game_address";

impl Games {
    /// The statistics of one player, or `None` without a completed game.
    pub fn player_stats(&self, telegram_id: &str) -> Result<Option<PlayerStats>> {
        Ok(self.stats(Some(telegram_id))?.pop())
    }

    /// Every player with a completed game, by Telegram ID. The caller ranks them, because the
    /// rank needs token prices.
    pub fn leaderboard(&self) -> Result<Vec<PlayerStats>> {
        self.stats(None)
    }

    /// The players who created, joined or won a game in this chat. Their numbers count the
    /// games of all chats.
    pub fn chat_leaderboard(&self, chat_id: i64) -> Result<Vec<PlayerStats>> {
        let sql = "SELECT creator_telegram_id AS telegram_id FROM games WHERE chat_id = ?1
            UNION SELECT gp.telegram_id FROM game_participants gp JOIN games g ON g.game_address = gp.game_address
                WHERE g.chat_id = ?1 AND gp.status = 'confirmed'
            UNION SELECT pm.telegram_id FROM games g
                JOIN player_mappings pm ON pm.public_key = g.winner_address AND pm.public_key <> ''
                WHERE g.chat_id = ?1";
        let members = self.0.rows("games", sql, [chat_id], |row| row.text("telegram_id"))?;
        let members: HashSet<String> = readable(members).into_iter().collect();
        let mut stats = self.leaderboard()?;
        stats.retain(|player| members.contains(&player.telegram_id));
        Ok(stats)
    }

    fn stats(&self, telegram_id: Option<&str>) -> Result<Vec<PlayerStats>> {
        let played = readable(self.0.rows("games", PLAYED, params![telegram_id], read_played)?);
        let mut players: BTreeMap<String, PlayerStats> = BTreeMap::new();
        for game in played {
            let player = players.entry(game.telegram_id).or_insert_with_key(|telegram_id| PlayerStats {
                telegram_id: telegram_id.clone(),
                ..PlayerStats::default()
            });
            player.total_games += 1;
            player.games_won += u32::from(game.won);
            player.games_created += u32::from(game.created);
            player.games_joined += u32::from(game.joined);
            player.total_volume += u128::from(game.amount);
            let bet = i128::from(game.amount);
            if game.won {
                // Games from before `total_amount` have two players when no participant is stored.
                let players = if game.participants == 0 { 2 } else { game.participants };
                let pot = game.total_amount.map_or(bet * i128::from(players), i128::from);
                *player.won.entry(game.token).or_default() += pot - bet;
            } else {
                *player.lost.entry(game.token).or_default() += bet;
            }
        }
        Ok(players.into_values().collect())
    }
}
