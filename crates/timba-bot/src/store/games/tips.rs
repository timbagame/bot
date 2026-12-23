//! `wrapped_tips`: the tips that reached the chain, for `/tips`, `/tipboard` and Timba Wrapped.

use rusqlite::params;

use super::players::filled;
use super::Games;
use crate::store::payments::Tip;
use crate::store::{readable, Amount, Record, Result};

/// A tip as one of its two people sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct PlayerTip {
    pub signature: String,
    pub is_received: bool,
    /// The name of the other person at the time of the tip.
    pub other_name: String,
    /// In base units.
    pub amount: u64,
    pub ticker: String,
    pub decimals: u8,
    /// The value in dollars at the time of the tip. `None` without a price.
    pub usd: Option<f64>,
    pub sent_at: i64,
}

/// The two people of a tip.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Sender,
    Recipient,
}

/// The tips that one person sent, or got, in a chat.
#[derive(Debug, Clone, PartialEq)]
pub struct TipTotal {
    pub telegram_id: String,
    pub tips: u32,
    /// The tips without a price. They add no dollars.
    pub unpriced: u32,
    pub usd: f64,
}

fn read_tip(row: &Record) -> Result<PlayerTip> {
    Ok(PlayerTip {
        signature: row.text("signature")?,
        is_received: row.int::<u8>("is_received")? == 1,
        other_name: row.text("other_name")?,
        amount: row.amount("amount")?,
        ticker: row.text("token_ticker")?,
        decimals: row.int("token_decimals")?,
        usd: row.opt_real("usd")?,
        sent_at: row.int("recorded_at")?,
    })
}

fn read_total(row: &Record) -> Result<TipTotal> {
    Ok(TipTotal {
        telegram_id: row.text("telegram_id")?,
        tips: row.int("tips")?,
        unpriced: row.int("unpriced")?,
        usd: row.real("total")?,
    })
}

/// A whole row, which can have no details.
pub(super) fn read_row(row: &Record) -> Result<impl Sized> {
    Ok((
        (row.text("signature")?, row.text("sender")?, row.text("recipient")?, row.int::<i64>("recorded_at")?),
        (row.opt_int::<i64>("chat_id")?, row.opt_text("sender_name")?, row.opt_text("recipient_name")?),
        (row.opt_amount("amount")?, row.opt_text("token_ticker")?, row.opt_int::<u8>("token_decimals")?),
        row.opt_real("usd")?,
    ))
}

impl Games {
    /// Stores a confirmed tip once, with the ID that its chat has now.
    pub fn record_tip(&self, signature: &str, tip: &Tip, now: i64) -> Result<()> {
        let Some(signature) = filled(signature) else { return Ok(()) };
        let details = tip.details.as_ref();
        self.0.run(
            "INSERT OR IGNORE INTO wrapped_tips (signature, sender, recipient, recorded_at, chat_id, sender_name,
                recipient_name, amount, token_ticker, token_decimals, usd)
            VALUES (?1, ?2, ?3, ?4, COALESCE((SELECT new_id FROM moved_chats WHERE old_id = ?5), ?5), ?6, ?7, ?8, ?9, ?10,
                ?11)",
            params![
                signature,
                tip.from.to_string(),
                tip.to.to_string(),
                now,
                details.map(|details| details.chat_id),
                details.map(|details| &details.sender_name),
                details.map(|details| &details.recipient_name),
                details.map(|details| Amount(details.amount)),
                details.map(|details| &details.ticker),
                details.map(|details| details.decimals),
                details.and_then(|details| details.usd),
            ],
        )?;
        Ok(())
    }

    /// The tips that someone sent or got since `since`, the newest first. Only those of one chat
    /// when there is a `chat_id`.
    pub fn tips_of(&self, telegram_id: &str, since: i64, chat_id: Option<i64>) -> Result<Vec<PlayerTip>> {
        // One half for each index. Nobody can tip themselves, so no tip is in both.
        let half = |is_received: u8, player: &str, other: &str| {
            format!(
                "SELECT {is_received} AS is_received, {other}_name AS other_name, signature, amount, token_ticker,
                    token_decimals, usd, recorded_at
                FROM wrapped_tips WHERE {player} = ?1 AND recorded_at >= ?2 AND chat_id = COALESCE(?3, chat_id)"
            )
        };
        let (sent, received) = (half(0, "sender", "recipient"), half(1, "recipient", "sender"));
        let sql = format!("{sent} UNION ALL {received} ORDER BY recorded_at DESC");
        Ok(readable(self.0.rows("wrapped_tips", &sql, params![telegram_id, since, chat_id], read_tip)?))
    }

    /// Who sent, or who got, tips in a chat since `since`, the most dollars first.
    pub fn tip_totals(&self, chat_id: i64, since: i64, side: Side) -> Result<Vec<TipTotal>> {
        let side = match side {
            Side::Sender => "sender",
            Side::Recipient => "recipient",
        };
        // A tip of $10 is stored as 9.99999983, so people are compared to the cent.
        let sql = format!(
            "SELECT {side} AS telegram_id, COUNT(*) AS tips, COUNT(*) - COUNT(usd) AS unpriced, TOTAL(usd) AS total
            FROM wrapped_tips WHERE chat_id = ? AND recorded_at >= ?
            GROUP BY {side} ORDER BY ROUND(total, 2) DESC, tips DESC, MIN(recorded_at)"
        );
        Ok(readable(self.0.rows("wrapped_tips", &sql, params![chat_id, since], read_total)?))
    }

    /// Erases where the tips from before `before` were, how much they were, and the names of their
    /// people. The rows stay, because Timba Wrapped counts the tips of a year.
    pub fn erase_tip_details(&self, before: i64) -> Result<()> {
        self.0.run(
            "UPDATE wrapped_tips SET chat_id = NULL, sender_name = NULL, recipient_name = NULL, amount = NULL,
                token_ticker = NULL, token_decimals = NULL, usd = NULL
            WHERE chat_id IS NOT NULL AND recorded_at < ?",
            [before],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::store::payments::TipDetails;

    fn store() -> (Games, Connection, tempfile::TempDir) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("games.sqlite");
        let games = Games::open(&path, 0).unwrap();
        (games, Connection::open(path).unwrap(), directory)
    }

    fn tip(from: u64, to: u64, usd: Option<f64>) -> Tip {
        let details = TipDetails {
            chat_id: -100,
            sender_name: format!("P{from}"),
            recipient_name: format!("P{to}"),
            amount: 1_500_000,
            ticker: "TIMBA".into(),
            decimals: 6,
            usd,
        };
        Tip { from, to, notice: String::new(), details: Some(details) }
    }

    fn elsewhere(mut tip: Tip) -> Tip {
        tip.details.as_mut().unwrap().chat_id = -300;
        tip
    }

    /// The signatures of the tips that someone sent or got.
    fn listed(games: &Games, id: &str, since: i64, chat_id: Option<i64>) -> Vec<String> {
        let tips = games.tips_of(id, since, chat_id).unwrap();
        tips.into_iter().map(|tip| format!("{}{}", if tip.is_received { '+' } else { '-' }, tip.signature)).collect()
    }

    #[test]
    fn a_tip_is_stored_once_and_both_people_see_it() {
        let (games, ..) = store();
        games.record_tip(" sig ", &tip(7, 8, Some(9.5)), 5).unwrap();
        games.record_tip("sig", &tip(7, 9, None), 6).unwrap();
        games.record_tip(" ", &tip(7, 8, None), 7).unwrap();
        let expected = |is_received, other: &str| PlayerTip {
            signature: "sig".into(),
            is_received,
            other_name: other.into(),
            amount: 1_500_000,
            ticker: "TIMBA".into(),
            decimals: 6,
            usd: Some(9.5),
            sent_at: 5,
        };
        assert_eq!(games.tips_of("7", 0, None).unwrap(), [expected(false, "P8")]);
        assert_eq!(games.tips_of("8", 0, None).unwrap(), [expected(true, "P7")]);
        assert_eq!(games.tips_of("9", 0, None).unwrap(), []);
    }

    #[test]
    fn a_list_has_the_newest_tips_first_and_can_be_of_one_chat() {
        let (games, ..) = store();
        games.record_tip("a", &tip(7, 8, None), 1).unwrap();
        games.record_tip("b", &tip(8, 7, None), 2).unwrap();
        games.record_tip("c", &elsewhere(tip(7, 8, None)), 3).unwrap();
        // The version before the lists stored no details.
        games.record_tip("d", &Tip { details: None, ..tip(7, 8, None) }, 4).unwrap();
        assert_eq!(listed(&games, "7", 1, None), ["-c", "+b", "-a"]);
        assert_eq!(listed(&games, "7", 2, None), ["-c", "+b"]);
        assert_eq!(listed(&games, "7", 0, Some(-100)), ["+b", "-a"]);
        assert_eq!(listed(&games, "8", 0, Some(-300)), ["+c"]);
    }

    #[test]
    fn an_amount_above_the_integers_of_sqlite_has_a_place() {
        let (games, ..) = store();
        let mut tip = tip(7, 8, None);
        tip.details.as_mut().unwrap().amount = u64::MAX;
        games.record_tip("a", &tip, 1).unwrap();
        assert_eq!(games.tips_of("7", 0, None).unwrap()[0].amount, u64::MAX);
    }

    #[test]
    fn people_are_ranked_by_dollars_to_the_cent_then_by_tips_then_by_time() {
        let (games, ..) = store();
        for (index, (from, to, usd)) in [
            (1, 9, Some(10.0)),
            (2, 9, Some(4.99999983)),
            (2, 9, Some(5.0)),
            (3, 9, Some(10.0)),
            (4, 9, None),
            (4, 8, Some(20.0)),
            (5, 8, None),
        ]
        .into_iter()
        .enumerate()
        {
            games.record_tip(&index.to_string(), &tip(from, to, usd), 10 + index as i64).unwrap();
        }
        games.record_tip("old", &tip(1, 9, Some(99.0)), 9).unwrap();
        games.record_tip("elsewhere", &elsewhere(tip(1, 9, Some(99.0))), 12).unwrap();
        let totals = |side| -> Vec<(String, u32, u32, f64)> {
            let totals = games.tip_totals(-100, 10, side).unwrap().into_iter();
            totals.map(|total| (total.telegram_id, total.tips, total.unpriced, total.usd)).collect()
        };
        let person = |id: &str, tips, unpriced, usd| (id.to_string(), tips, unpriced, usd);
        assert_eq!(
            totals(Side::Sender),
            [
                person("4", 2, 1, 20.0),
                person("2", 2, 0, 9.99999983),
                person("1", 1, 0, 10.0),
                person("3", 1, 0, 10.0),
                person("5", 1, 1, 0.0)
            ]
        );
        assert_eq!(totals(Side::Recipient), [person("9", 5, 1, 29.99999983), person("8", 2, 1, 20.0)]);
    }

    #[test]
    fn old_tips_lose_their_details_but_still_count() {
        let (games, file, _directory) = store();
        for (signature, at) in [("old", 9), ("new", 10)] {
            games.record_tip(signature, &tip(7, 8, Some(1.0)), at).unwrap();
        }
        games.erase_tip_details(10).unwrap();
        let cells = "chat_id, sender_name, recipient_name, amount, token_ticker, token_decimals, usd";
        let details = |signature: &str| -> String {
            let sql = format!("SELECT json_array({cells}) FROM wrapped_tips WHERE signature = ?");
            file.query_row(&sql, [signature], |row| row.get(0)).unwrap()
        };
        assert_eq!(details("old"), "[null,null,null,null,null,null,null]");
        assert_eq!(details("new"), r#"[-100,"P7","P8",1500000,"TIMBA",6,1.0]"#);
        games.save_player("wallet", "7", None).unwrap();
        assert_eq!(games.wrapped_context("7", 0, 99).unwrap().unwrap().tips_sent, 2);
    }

    #[test]
    fn tips_follow_a_group_that_becomes_a_supergroup() {
        let (games, ..) = store();
        games.record_tip("a", &tip(7, 8, None), 1).unwrap();
        games.record_tip("b", &elsewhere(tip(7, 8, None)), 2).unwrap();
        games.migrate_chat(-100, -200, 3).unwrap();
        assert_eq!(listed(&games, "7", 0, Some(-100)), [""; 0]);
        assert_eq!(listed(&games, "7", 0, Some(-200)), ["-a"]);
        assert_eq!(listed(&games, "7", 0, Some(-300)), ["-b"]);
    }

    #[test]
    fn an_unreadable_tip_does_not_hide_the_others() {
        let (games, file, _directory) = store();
        for signature in ["a", "b", "c"] {
            games.record_tip(signature, &tip(7, 8, None), 1).unwrap();
        }
        file.execute_batch("UPDATE wrapped_tips SET amount = 'x' WHERE signature = 'b'").unwrap();
        file.execute_batch("UPDATE wrapped_tips SET usd = 'x' WHERE signature = 'c'").unwrap();
        assert_eq!(listed(&games, "7", 0, None), ["-a"]);
    }
}
