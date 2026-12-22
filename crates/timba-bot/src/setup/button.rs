//! The data of the setup buttons: `cg|c|1:f|2|2s0|2|0|n3f`.
//!
//! Telegram allows 64 bytes, so numbers are in base 36 and an amount is its number of decimals
//! and its digits. Buttons on old messages use plain text such as `amount_coinflip_1.5_123`.

use timba_protocol::amounts::{format_token_amount, parse_token_amount};
use timba_protocol::games::GameType;

const MAX_LENGTH: usize = 64;
/// The highest number that the TypeScript bot reads.
const MAX_NUMBER: i64 = (1 << 53) - 1;

/// A button of a game setup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Press {
    /// The Telegram ID of the only user who can press it.
    pub creator: u64,
    pub action: Action,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    Cancel,
    Step(GameType, Step),
}

/// An amount is a decimal number of tokens, for example `1.5`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    CustomAmount,
    BackToAmounts,
    Amount { amount: String },
    CustomPlayers { amount: String },
    Players { amount: String, players: u32 },
    ChangeTimeout { amount: String, players: u32, minutes: i64 },
    ChangeMinPlayers { amount: String, players: u32, change: i64 },
    SetPrivate { amount: String, players: u32, is_private: bool },
    Confirm { amount: String, players: u32, timeout_seconds: i64, min_players: u32, is_private: bool },
}

impl Press {
    pub fn step(creator: u64, game: GameType, step: Step) -> Self {
        Self { creator, action: Action::Step(game, step) }
    }

    /// The data of the button, or nothing when it does not fit.
    pub fn data(&self) -> Option<String> {
        let creator = self.creator;
        let (game, step) = match &self.action {
            Action::Cancel => return Some(format!("cancel_game_setup_{creator}")),
            Action::Step(game, step) => (*game, step),
        };
        let flag = |on: bool| if on { "1" } else { "0" }.to_string();
        let count = |count: u32| base36(count.into());
        let signed = |change: i64| {
            let sign = if change < 0 { "-" } else { "" };
            format!("{sign}{}", base36(change.unsigned_abs().into()))
        };
        let (prefix, amount, values) = match step {
            Step::CustomAmount => return Some(format!("custom_amount_{}_{creator}", game.as_str())),
            Step::BackToAmounts => return Some(format!("back_to_amounts_{}_{creator}", game.as_str())),
            Step::Amount { amount } => ("ga", amount, vec![]),
            Step::CustomPlayers { amount } => ("gcp", amount, vec![]),
            Step::Players { amount, players } => ("gp", amount, vec![count(*players)]),
            Step::ChangeTimeout { amount, players, minutes } => ("ct", amount, vec![count(*players), signed(*minutes)]),
            Step::ChangeMinPlayers { amount, players, change } => {
                ("cm", amount, vec![count(*players), signed(*change)])
            }
            Step::SetPrivate { amount, players, is_private } => {
                ("cv", amount, vec![count(*players), flag(*is_private)])
            }
            Step::Confirm { amount, players, timeout_seconds, min_players, is_private } => {
                let numbers = [count(*players), signed(*timeout_seconds), count(*min_players), flag(*is_private)];
                ("cg", amount, numbers.into())
            }
        };
        let game = match game {
            GameType::Coinflip => "c",
            GameType::Giveaway => "g",
        };
        let mut parts = vec![prefix.to_string(), game.to_string(), pack_amount(amount)?];
        parts.extend(values);
        parts.push(format!("n{}", base36(creator.into())));
        Some(parts.join("|")).filter(|data| data.len() <= MAX_LENGTH)
    }

    /// Reads the data of any setup button, also of old messages. Anyone can send any data.
    pub fn parse(data: &str) -> Option<Self> {
        if data.len() > MAX_LENGTH {
            return None;
        }
        if let Some(creator) = data.strip_prefix("cancel_game_setup_") {
            return Some(Self { creator: digits(creator)?, action: Action::Cancel });
        }
        if !data.contains('|') {
            return parse_plain(data);
        }
        let parts: Vec<&str> = data.split('|').collect();
        let [prefix, game, amount, values @ .., creator] = parts.as_slice() else { return None };
        let game = match *game {
            "c" => GameType::Coinflip,
            "g" => GameType::Giveaway,
            _ => return None,
        };
        let amount = unpack_amount(amount)?;
        let flag = |text: &str| match text {
            "0" => Some(false),
            "1" => Some(true),
            _ => None,
        };
        let step = match (*prefix, values) {
            ("ga", []) => Step::Amount { amount },
            ("gcp", []) => Step::CustomPlayers { amount },
            ("gp", [players]) => Step::Players { amount, players: count(players)? },
            ("ct", [players, minutes]) => {
                Step::ChangeTimeout { amount, players: count(players)?, minutes: signed(minutes)? }
            }
            ("cm", [players, change]) => {
                Step::ChangeMinPlayers { amount, players: count(players)?, change: signed(change)? }
            }
            ("cv", [players, private]) => {
                Step::SetPrivate { amount, players: count(players)?, is_private: flag(private)? }
            }
            ("cg", [players, timeout, min_players, private]) => Step::Confirm {
                amount,
                players: count(players)?,
                timeout_seconds: signed(timeout).filter(|seconds| *seconds >= 0)?,
                min_players: count(min_players)?,
                is_private: flag(private)?,
            },
            _ => return None,
        };
        Some(Self::step(unpack_creator(creator)?, game, step))
    }
}

/// `players_coinflip_1.5_2_123`: the step, the game, its values and the creator.
fn parse_plain(data: &str) -> Option<Press> {
    let steps = ["custom_amount_", "type_amount_", "back_to_amounts_", "amount_", "players_", "custom_players_"];
    let (step, rest) = steps.iter().find_map(|step| Some((*step, data.strip_prefix(step)?)))?;
    let (game, rest) = match rest.split_once('_')? {
        ("coinflip", rest) => (GameType::Coinflip, rest),
        ("giveaway", rest) => (GameType::Giveaway, rest),
        _ => return None,
    };
    let (values, creator) = match rest.rsplit_once('_') {
        Some((values, creator)) => (Some(values), creator),
        None => (None, rest),
    };
    let amount = |text: &str| {
        let (whole, fraction) = text.split_once('.').unwrap_or((text, "0"));
        (is_digits(whole) && is_digits(fraction)).then(|| text.to_string())
    };
    let step = match (step, values) {
        ("custom_amount_" | "type_amount_", None) => Step::CustomAmount,
        ("back_to_amounts_", None) => Step::BackToAmounts,
        ("amount_", Some(text)) => Step::Amount { amount: amount(text)? },
        ("custom_players_", Some(text)) => Step::CustomPlayers { amount: amount(text)? },
        ("players_", Some(values)) => {
            let (text, players) = values.split_once('_')?;
            Step::Players { amount: amount(text)?, players: digits(players)?.try_into().ok()? }
        }
        _ => return None,
    };
    Some(Press::step(digits(creator)?, game, step))
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn digits(text: &str) -> Option<u64> {
    is_digits(text).then(|| text.parse().ok())?
}

fn base36(mut number: u128) -> String {
    let mut digits = Vec::new();
    loop {
        digits.extend(char::from_digit((number % 36) as u32, 36));
        number /= 36;
        if number == 0 {
            return digits.iter().rev().collect();
        }
    }
}

fn from_base36(text: &str) -> Option<u128> {
    // The parser of the standard library also takes a sign.
    text.bytes().all(|byte| byte.is_ascii_alphanumeric()).then(|| u128::from_str_radix(text, 36).ok())?
}

fn signed(text: &str) -> Option<i64> {
    let size = from_base36(text.strip_prefix('-').unwrap_or(text))?;
    let size = i64::try_from(size).ok().filter(|size| *size <= MAX_NUMBER)?;
    Some(if text.starts_with('-') { -size } else { size })
}

fn count(text: &str) -> Option<u32> {
    signed(text)?.try_into().ok()
}

/// `1.50` is `1:f`: one decimal and the digits 15.
fn pack_amount(amount: &str) -> Option<String> {
    let (whole, fraction) = amount.split_once('.').unwrap_or((amount, ""));
    let fraction = fraction.trim_end_matches('0');
    let decimals = u32::try_from(fraction.len()).ok()?;
    let units = parse_token_amount(&format!("{whole}.{fraction}"), decimals).ok()?;
    Some(format!("{}:{}", base36(decimals.into()), base36(units)))
}

fn unpack_amount(text: &str) -> Option<String> {
    let (decimals, units) = text.split_once(':')?;
    format_token_amount(from_base36(units)?, count(decimals)?).ok()
}

fn unpack_creator(text: &str) -> Option<u64> {
    // The TypeScript bot also has `s` for an ID that is not a number, which no user has.
    from_base36(text.strip_prefix('n')?)?.try_into().ok()
}
