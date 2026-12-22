//! Lines of game messages, in HTML.

use crate::format::{compact, copyable, duration, escape_html, exact, short_mint};

/// How a message names a player.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Player<'a> {
    Name(&'a str),
    /// A link to the profile of the wallet. Without a label it shows the short address.
    Wallet {
        address: &'a str,
        label: Option<&'a str>,
    },
}

impl Player<'_> {
    pub fn html(&self) -> String {
        match self {
            Self::Name(name) => escape_html(name),
            Self::Wallet { address, label } => {
                let label = label.map_or_else(|| short_mint(address), str::to_string);
                format!("<a href=\"https://timba.cc/players/{}\">{}</a>", escape_html(address), escape_html(&label))
            }
        }
    }
}

/// An amount of a token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Money<'a> {
    /// Digits with at most one point.
    pub amount: &'a str,
    pub ticker: &'a str,
    /// The value in dollars, for example `$1.50`.
    pub usd: Option<&'a str>,
}

impl Money<'_> {
    fn dollars(&self) -> String {
        self.usd.map(|usd| format!(" ({})", escape_html(usd))).unwrap_or_default()
    }

    fn html(&self, amount: &str) -> String {
        format!("{} {}{}", escape_html(amount), escape_html(self.ticker), self.dollars())
    }
}

/// `label` is the type of the game with its emoji. `url` shows the game on an explorer. The stake is
/// what the next player pays, so it has every digit.
fn title(label: &str, stake: Money, url: Option<&str>) -> String {
    let icon = match url {
        Some(url) => format!("<a href=\"{}\">🔎</a>", escape_html(url)),
        None => "🔎".into(),
    };
    format!("<b>{} {icon} • {}</b>", escape_html(label), stake.html(&exact(stake.amount)))
}

pub fn header(label: &str, stake: Money, url: Option<&str>, creator: Player, joined: u64, max: u64) -> String {
    format!("{}\nCreator: {} • {joined}/{max} players", title(label, stake, url), creator.html())
}

/// The header of a challenge. `challenged` names the other players in HTML.
pub fn challenge_header(
    stake: Money,
    url: Option<&str>,
    creator: Player,
    challenged: &[String],
    accepted: bool,
) -> String {
    let (title, creator) = (title("⚔️ Challenge", stake, url), creator.html());
    match accepted {
        true => format!("{title}\n{creator} vs {}", challenged.join(" vs ")),
        false => format!("{title}\n{creator} challenged {}", name_list(challenged)),
    }
}

/// `▰▰▰▱▱▱▱▱▱▱`: at most 10 parts, and at least one when a player joined.
fn progress(joined: u64, max: u64) -> String {
    let parts = max.clamp(1, 10);
    let filled = match max {
        0 => 0,
        // Rounded, with a half up. The types cannot overflow, because `joined` is at most `max`.
        _ => (u128::from(joined.min(max)) * u128::from(2 * parts) + u128::from(max)) / (2 * u128::from(max)),
    };
    let filled = (filled as usize).max((joined > 0 && max > 0).into());
    "▰".repeat(filled) + &"▱".repeat(parts as usize - filled)
}

/// The status of an open game that needs `min` players to start.
pub fn status(joined: u64, min: u64, max: u64) -> String {
    let count = |count: u64, word: &str| format!("{count} {word}{}", if count == 1 { "" } else { "s" });
    let state = if joined < min {
        format!("Needs {} to start", count(min - joined, "more player"))
    } else if joined < max {
        format!("Ready, {} left", count(max - joined, "spot"))
    } else {
        "Full, drawing soon".into()
    };
    format!("{} {state}", progress(joined, max))
}

/// `waiting` names the challenged players who did not accept yet, in HTML.
pub fn challenge_status(waiting: &[String]) -> String {
    match waiting {
        [] => "Accepted, drawing soon".into(),
        _ => format!("Waiting for {} to accept", name_list(waiting)),
    }
}

pub fn prize_pool(prize: Money) -> String {
    format!("\nPrize pool: {}\n", prize.html(&compact(prize.amount)))
}

/// The end of the message for the winner. A tap copies the amount.
pub fn winner_prize(prize: Money) -> String {
    let ticker = if prize.ticker.is_empty() { String::new() } else { format!(" {}", escape_html(prize.ticker)) };
    format!(" Prize: {}{ticker}{}", copyable(prize.amount), prize.dollars())
}

/// A numbered list, or nothing without players.
pub fn participants(players: &[Player]) -> String {
    let line = |(index, player): (usize, &Player)| format!("\n{}. {}", index + 1, player.html());
    let lines: String = players.iter().enumerate().map(line).collect();
    if lines.is_empty() {
        lines
    } else {
        lines + "\n"
    }
}

pub fn expires_in(seconds: i64) -> String {
    format!("Expires in: {}", duration(seconds))
}

/// Notifies a user, also one without a username.
pub fn mention(telegram_id: u64, name: &str) -> String {
    format!("<a href=\"tg://user?id={telegram_id}\">{}</a>", escape_html(name))
}

/// `Ana`, `Ana and Bob` or `Ana, Bob and Cid`.
pub fn name_list(names: &[String]) -> String {
    match names {
        [] => String::new(),
        [name] => name.clone(),
        [names @ .., last] => format!("{} and {last}", names.join(", ")),
    }
}

/// For a new game that the bot cannot read from the chain.
pub fn unavailable(address: &str, game_type: &str) -> String {
    let game = match game_type.trim().to_lowercase().as_str() {
        "coinflip" => "Coinflip",
        "giveaway" => "Giveaway",
        _ => "Game",
    };
    format!(
        "⏳ <b>{game} pending</b>\nGame: <code>{}</code>\n\
         The game was created, but its live on-chain state is temporarily unavailable. \
         The bot will refresh this message automatically. Use Refresh to check again.",
        escape_html(address)
    )
}

/// Shown while a swap runs.
pub fn swapping(amount: &str, from: &str, to: &str) -> String {
    let [amount, from, to] = [amount, from, to].map(escape_html);
    format!("⏳ <b>Swapping…</b>\n\n{amount} {from} → {to}\n\n<i>This usually takes a few seconds.</i>")
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use crate::testing::section;

    fn rows(name: &str) -> Vec<Value> {
        section(include_str!("../fixtures/texts/texts.json"), name)
    }

    fn strings(value: &Value) -> Vec<String> {
        value.as_array().unwrap().iter().map(|text| text.as_str().unwrap().into()).collect()
    }

    fn player(value: &Value) -> Player<'_> {
        let text = |key: &str| value[key].as_str();
        match value.as_str() {
            Some(name) => Player::Name(name),
            None => Player::Wallet { address: text("address").unwrap(), label: text("label") },
        }
    }

    /// TypeScript shortens the stake.
    fn with_exact_stake(header: &Value, amount: &str) -> String {
        let stake = |amount: String| format!(" • {amount} ");
        header.as_str().unwrap().replacen(&stake(compact(amount)), &stake(exact(amount)), 1)
    }

    #[test]
    fn headers_match_typescript_with_an_exact_stake() {
        for row in rows("headers") {
            let input = &row[0];
            let text = |index: usize| input[index].as_str().unwrap();
            let number = |index: usize| input[index].as_u64().unwrap();
            let amount = text(1).replace(',', "");
            let money = |ticker| Money { amount: &amount, ticker, usd: input[3].as_str() };
            let creator = match input[6].as_str() {
                Some(address) => Player::Wallet { address, label: None },
                None => Player::Name(text(5)),
            };
            let (url, others) = (input[4].as_str(), strings(&input[9]));
            let accepted = input[10].as_bool().unwrap();
            assert_eq!(
                header(text(0), money(text(2)), url, creator, number(7), number(8)),
                with_exact_stake(&row[1], &amount)
            );
            assert_eq!(
                challenge_header(money(text(2)), url, creator, &others, accepted),
                with_exact_stake(&row[2], &amount)
            );
            assert_eq!(prize_pool(money(text(2))), row[3]);
            assert_eq!(winner_prize(Money { amount: text(1), ..money(text(11)) }), row[4]);
            assert_eq!(challenge_status(if accepted { &[] } else { &others }), row[5]);
        }
    }

    #[test]
    fn statuses_match_typescript() {
        for row in rows("statuses") {
            let number = |index: usize| row[index].as_u64().unwrap();
            assert_eq!(status(number(0), number(1), number(2)), row[3], "{row}");
        }
        assert!(status(u64::MAX - 1, 0, u64::MAX).starts_with("▰▰▰▰▰▰▰▰▰▰ Ready, 1 spot left"));
    }

    #[test]
    fn lists_match_typescript() {
        for row in rows("lists") {
            let players: Vec<_> = row[0].as_array().unwrap().iter().map(player).collect();
            assert_eq!(participants(&players), row[1]);
        }
        assert_eq!(name_list(&[]), "");
    }

    #[test]
    fn other_texts_match_typescript() {
        let row = &rows("others")[0];
        let wallet = row[0].as_str().unwrap();
        let texts = [
            unavailable(wallet, " Coinflip "),
            unavailable(wallet, "GIVEAWAY"),
            unavailable(wallet, "poker"),
            Player::Wallet { address: wallet, label: None }.html(),
            mention(7, "<Ana>"),
            expires_in(4800),
            swapping("1.5", "SOL", "TIMBA"),
        ];
        assert_eq!(texts.to_vec(), strings(&row[1]));
        assert!(swapping("1", "<A>", "B&").contains("1 &lt;A&gt; → B&amp;"));
    }
}
