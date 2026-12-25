//! The leaderboards of a chat and of all chats.

use timba_runtime::env::js_trim;

use crate::format::{escape_html, name_html, to_fixed};

const MEDALS: [&str; 3] = ["🥇 ", "🥈 ", "🥉 "];

/// The numbers of a player in the last 30 days.
#[derive(Debug, Clone, PartialEq)]
pub struct Player {
    pub telegram_id: String,
    pub games: u32,
    pub wins: u32,
    /// Percent of the games.
    pub win_rate: f64,
    /// Profit minus losses in dollars.
    pub net_usd: f64,
}

/// A player with the name to show, which must not mention its owner.
#[derive(Debug, Clone, PartialEq)]
pub struct Named {
    pub player: Player,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope<'a> {
    Global,
    /// With the title of the chat.
    Chat(&'a str),
}

/// The first `count` members of a ranked list.
///
/// `is_member` says what is known. When that is not enough, the error holds up to `batch` people
/// to find out about before the next try.
pub fn first<'a, T>(
    ranked: &[&'a T],
    count: usize,
    batch: usize,
    is_member: impl Fn(&T) -> Option<bool>,
) -> Result<Vec<&'a T>, Vec<&'a T>> {
    let mut found = Vec::new();
    for (index, person) in ranked.iter().enumerate() {
        if found.len() == count {
            break;
        }
        match is_member(person) {
            Some(true) => found.push(*person),
            Some(false) => {}
            None => {
                let unknown = ranked[index..].iter().filter(|person| is_member(person).is_none());
                return Err(unknown.take(batch).copied().collect());
            }
        }
    }
    Ok(found)
}

/// The players whose names a message needs, in rank order: the first `limit` members and the
/// members with a highlight. Names and memberships cost requests to Telegram, so only these
/// players need them. For `is_member` and the error, see [`first`].
pub fn named(
    ranked: &[Player],
    limit: usize,
    batch: usize,
    is_member: impl Fn(&Player) -> Option<bool>,
) -> Result<Vec<&Player>, Vec<&Player>> {
    let mut named = first(&ranked.iter().collect::<Vec<_>>(), limit, batch, &is_member)?;
    let Some(champion) = named.first().copied() else { return Ok(named) };
    for value in [win_rate, games] {
        // The sort keeps the rank order of players with the same value.
        let mut better: Vec<_> = ranked.iter().filter(|player| value(player) > value(champion)).collect();
        better.sort_by(|left, right| value(right).total_cmp(&value(left)));
        named.extend(first(&better, 1, batch, &is_member)?);
    }
    let is_named = |player: &&Player| named.iter().any(|other| std::ptr::eq(*other, *player));
    Ok(ranked.iter().filter(is_named).collect())
}

fn win_rate(player: &Player) -> f64 {
    player.win_rate
}

fn games(player: &Player) -> f64 {
    player.games.into()
}

/// The message with the first `limit` players and the highlights of all `players`.
pub fn message(scope: Scope, players: &[Named], limit: usize) -> String {
    let heading = match scope {
        Scope::Global => "🌐 <b>Global Leaderboard</b> [30D]".into(),
        Scope::Chat(title) => match js_trim(title) {
            "" => "🏆 <b>Leaderboard</b> [30D]".into(),
            title => format!("🏆 <b>{}</b> [30D]", name_html(title)),
        },
    };
    if players.is_empty() {
        let heading = if scope == Scope::Global { heading } else { "🏆 <b>Leaderboard</b> [30D]".into() };
        return format!("{heading}\n\nNo statistics available yet - play a coinflip to appear here.");
    }
    let mut parts = vec![heading];
    parts.extend(players.iter().take(limit).enumerate().map(|(index, named)| row(index, named)));
    parts.extend(highlights(players));
    parts.join("\n\n")
}

/// `1. 🥇 <b>Ana</b>`, with a medal for the first three. The name is not HTML yet.
pub fn ranked_name(index: usize, name: &str) -> String {
    let medal = MEDALS.get(index).copied().unwrap_or_default();
    format!("{}. {medal}<b>{}</b>", index + 1, escape_html(name))
}

fn row(index: usize, Named { player, name }: &Named) -> String {
    let plural = |count: u32, one: &str, many: &str| format!("{count} {}", if count == 1 { one } else { many });
    let wins = plural(player.wins, "win", "wins");
    let losses = plural(player.games.saturating_sub(player.wins), "loss", "losses");
    let (net, rate) = (net_usd(player.net_usd), percent(player.win_rate));
    format!("{}\n{net} • {wins} • {losses} • {rate}% WR", ranked_name(index, name))
}

fn highlights(players: &[Named]) -> Option<String> {
    let champion = players.first()?;
    let best = |value: fn(&Player) -> f64| {
        let best = players.iter().fold(
            champion,
            |best, named| {
                if value(&named.player) > value(&best.player) {
                    named
                } else {
                    best
                }
            },
        );
        (!std::ptr::eq(best, champion)).then_some(best)
    };
    let rate = best(win_rate).map(|best| ("Best win rate", best, format!("{}%", percent(best.player.win_rate))));
    let most = best(games).map(|best| ("Most games played", best, best.player.games.to_string()));
    let line = |(title, best, value): (&str, &Named, String)| {
        format!("\n• {title}: <b>{}</b> ({value})", escape_html(&best.name))
    };
    let lines: String = rate.into_iter().chain(most).map(line).collect();
    (!lines.is_empty()).then(|| format!("<b>Highlights</b>{lines}"))
}

/// `66.7` or `50`.
pub fn percent(rate: f64) -> String {
    let text = to_fixed(if rate.is_finite() { rate.max(0.0) } else { 0.0 }, 1);
    text.strip_suffix(".0").unwrap_or(&text).into()
}

/// `+$12.50`, `-$1.2k` or `$0`.
fn net_usd(value: f64) -> String {
    let size = value.abs(); // trial
    if !size.is_finite() || size == 0.0 { // trial
        return "$0".into(); // trial
    } // trial
    let sign = if value.is_sign_negative() { '-' } else { '+' }; // trial
    if size >= 1000.0 { // trial
        format!("{sign}${}k", to_fixed(size / 1000.0, 1)) // trial
    } else { // trial
        format!("{sign}${}", to_fixed(size, if size >= 1.0 { 2 } else { 4 })) // trial
    } // trial
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use crate::testing::{section, ERROR_SHOWN};

    /// The players of a row and whether each is a member.
    fn players(rows: &Value) -> Vec<(Player, bool)> {
        let count = |value: &Value| value.as_u64().unwrap() as u32;
        let player = |row: &Value| Player {
            telegram_id: row[0].as_str().unwrap().into(),
            games: count(&row[1]),
            wins: count(&row[2]),
            win_rate: row[3].as_f64().unwrap(),
            net_usd: row[4].as_f64().unwrap(),
        };
        rows.as_array().unwrap().iter().map(|row| (player(row), row[5].as_bool().unwrap())).collect()
    }

    #[test]
    fn messages_match_typescript() {
        for row in section(include_str!("../fixtures/texts/texts.json"), "leaderboards") {
            let (ranked, members): (Vec<_>, Vec<_>) = players(&row[0]).into_iter().unzip();
            let limit = row[1].as_u64().unwrap() as usize;
            let is_member = |player: &Player| {
                let index = ranked.iter().position(|other| other == player).unwrap();
                Some(members[index])
            };
            let named = named(&ranked, limit, 1, is_member).unwrap();
            let ids: Vec<_> = named.iter().map(|player| player.telegram_id.as_str()).collect();
            assert_eq!(serde_json::json!(ids), row[3], "{row}");
            let name = |player: &Player| format!("{} {}", row[2].as_str().unwrap(), player.telegram_id);
            let named: Vec<_> =
                named.into_iter().map(|player| Named { name: name(player), player: player.clone() }).collect();
            assert_eq!(message(Scope::Chat(row[4].as_str().unwrap()), &named, limit), row[5], "{row}");
            assert_eq!(message(Scope::Global, &named, limit), row[6], "{row}");
        }
    }

    #[test]
    fn a_chat_can_have_the_name_error() {
        let named = [Named { name: "Ana".into(), player: player(1, 5, 50.0) }];
        let text = message(Scope::Chat(" ERROR "), &named, 1);
        assert!(text.starts_with(&format!("🏆 <b>{ERROR_SHOWN}</b> [30D]\n\n1. 🥇 <b>Ana</b>\n")), "{text}");
    }

    fn player(id: usize, games: u32, win_rate: f64) -> Player {
        Player { telegram_id: id.to_string(), games, wins: 1, win_rate, net_usd: 0.0 }
    }

    #[test]
    fn asks_only_about_players_who_can_matter() {
        // Player 9 played most, player 7 wins most, and player 8 is not a member.
        let mut ranked: Vec<_> = (0..10).map(|id| player(id, 5, 50.0)).collect();
        (ranked[9].games, ranked[7].win_rate, ranked[8].win_rate) = (9, 80.0, 90.0);
        let known = std::cell::RefCell::new(std::collections::HashMap::new());
        let mut asked = Vec::new();
        let names = loop {
            let result = named(&ranked, 2, 3, |player| known.borrow().get(&player.telegram_id).copied());
            let ids =
                |players: Vec<&Player>| players.iter().map(|player| player.telegram_id.clone()).collect::<Vec<_>>();
            match result {
                Ok(players) => break ids(players),
                Err(unknown) => {
                    let unknown = ids(unknown);
                    known.borrow_mut().extend(unknown.iter().map(|id| (id.clone(), id != "0" && id != "8")));
                    asked.push(unknown.join(" "));
                }
            }
        };
        assert_eq!(asked, ["0 1 2", "8 7", "9"]);
        assert_eq!(names, ["1", "2", "7", "9"]);
        assert_eq!(named(&ranked, 2, 3, |_| Some(false)), Ok(vec![]));
        assert_eq!(named(&ranked[..1], 2, 3, |_| None).unwrap_err().len(), 1);
    }

    #[test]
    fn odd_numbers_have_a_text() {
        let rates = [(f64::NAN, "0"), (-5.0, "0"), (99.96, "100"), (33.3, "33.3")];
        assert!(rates.iter().all(|(rate, text)| percent(*rate) == *text));
        let nets = [(f64::NAN, "$0"), (-0.0, "$0"), (f64::INFINITY, "$0"), (-1234.0, "-$1.2k"), (0.5, "+$0.5000")];
        assert!(nets.iter().all(|(net, text)| net_usd(*net) == *text));
        assert_eq!(net_usd(1.0), "+$1.00");
        assert_eq!(net_usd(1000.0), "+$1.0k");
    }
}
