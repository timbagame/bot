//! The keyboards and texts of a game setup.

use frankenstein::types::InlineKeyboardMarkup;
use timba_protocol::games::GameType;
use timba_runtime::warn;

use super::button::{Action, Press, Step};
use super::{clamp_players, clamp_timeout, min_players, Options};
use crate::format::{amount, amount_number, compact, duration, escape_html, number, to_fixed, token_amount, usd};
use crate::keyboards::Keyboard;

/// Suggested stakes in dollars, or as multiples of the minimum when the token has no price.
const USD_STAKES: [f64; 11] = [0.25, 0.5, 1.0, 2.0, 3.0, 5.0, 7.5, 10.0, 15.0, 20.0, 25.0];
const MULTIPLES: [f64; 12] = [1.0, 2.5, 5.0, 10.0, 20.0, 30.0, 50.0, 75.0, 100.0, 150.0, 200.0, 250.0];

const HOUR: i64 = 60 * 60;
/// The timeouts that the buttons lead to. All of them are allowed.
const TIMEOUTS: [i64; 16] = [
    5 * 60,
    10 * 60,
    15 * 60,
    20 * 60,
    30 * 60,
    45 * 60,
    HOUR,
    90 * 60,
    2 * HOUR,
    3 * HOUR,
    4 * HOUR,
    6 * HOUR,
    8 * HOUR,
    12 * HOUR,
    18 * HOUR,
    24 * HOUR,
];

/// An amount to suggest, in whole tokens.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Stake {
    pub amount: f64,
    /// The dollars it was made from.
    pub usd: Option<f64>,
}

/// Stakes that differ, from low to high. `minimum` is in whole tokens and `price` in dollars.
pub fn stakes(minimum: f64, decimals: u8, price: Option<f64>) -> Vec<Stake> {
    let scale = 10_f64.powi(decimals.min(6).into());
    let rounded = |amount: f64| Some((amount * scale).round() / scale).filter(|amount| amount.is_finite());
    let suggested: Vec<_> = match price.filter(is_price) {
        Some(price) => USD_STAKES.iter().map(|usd| (rounded(usd / price), Some(*usd))).collect(),
        None => MULTIPLES.iter().map(|multiple| (rounded(minimum * multiple), None)).collect(),
    };
    let mut stakes: Vec<Stake> = Vec::new();
    for (amount, usd) in suggested {
        let Some(amount) = amount.filter(|amount| *amount > 0.0) else { continue };
        if !stakes.iter().any(|stake| is_same(stake.amount, amount)) {
            stakes.push(Stake { amount, usd });
        }
    }
    if stakes.is_empty() {
        stakes.push(Stake { amount: minimum, usd: None });
    }
    stakes
}

fn is_price(price: &f64) -> bool {
    price.is_finite() && *price > 0.0
}

fn is_same(left: f64, right: f64) -> bool {
    (left - right).abs() < 1e-6
}

/// The question above [`amount_keyboard`]. `balance` and `minimum` are in base units.
pub fn amount_choice(game: GameType, balance: u64, minimum: u64, decimals: u8, ticker: &str) -> String {
    let game = match game {
        GameType::Coinflip => "Coinflip",
        GameType::Giveaway => "Giveaway",
    };
    let mut text = format!("💰 <b>Select Amount - {game}</b>\n\n");
    if balance < minimum {
        let (balance, minimum) = (to_fixed(amount_number(balance, decimals), 0), amount(minimum, decimals));
        let ticker = escape_html(ticker);
        text += &format!(
            "⚠️ <b>Low Balance Warning</b>\nYour balance: {balance} {ticker}\nContract minimum: {minimum} {ticker}\n\n\
             <i>Oracle fees (~5-10%) will reduce winnings significantly with small bets.</i>\n\n"
        );
    }
    text + "Choose how much you want to play with:"
}

/// Buttons in pairs, each with its label and data, then the custom amount and the way out.
pub fn amount_menu(amounts: &[(String, String)], custom: &str, cancel: &str) -> InlineKeyboardMarkup {
    let mut keyboard = Keyboard::new();
    for pair in amounts.chunks(2) {
        for (label, data) in pair {
            keyboard = keyboard.text(label, data);
        }
        keyboard = keyboard.row();
    }
    keyboard.text("✏️ Custom Amount", custom).row().text("❌ Cancel", cancel).build()
}

/// The minimum, in base units, and higher stakes.
pub fn amount_keyboard(
    game: GameType,
    creator: u64,
    minimum: u64,
    decimals: u8,
    price: Option<f64>,
) -> InlineKeyboardMarkup {
    let price = price.filter(is_price);
    let lowest = amount_number(minimum, decimals);
    let first = (lowest, amount(minimum, decimals), price.map(|price| lowest * price));
    let others = stakes(lowest, decimals, price).into_iter().filter(|stake| !is_same(stake.amount, lowest));
    let others = others.map(|stake| (stake.amount, number(stake.amount), stake.usd));
    let button = |(value, amount, dollars): (f64, String, Option<f64>)| {
        let dollars = dollars.map(|dollars| format!(" (${})", usd(dollars))).unwrap_or_default();
        let label = format!("{}{dollars}", compact(&token_amount(value, decimals)));
        Some((label, Press::step(creator, game, Step::Amount { amount }).data()?))
    };
    let custom = Press::step(creator, game, Step::CustomAmount).data();
    let cancel = Press { creator, action: Action::Cancel }.data();
    let amounts: Option<Vec<_>> = std::iter::once(first).chain(others).map(button).collect();
    let keyboard = amounts.zip(custom).zip(cancel);
    keyboard.map_or_else(too_long, |((amounts, custom), cancel)| amount_menu(&amounts, &custom, &cancel))
}

/// Shown when the data of a button does not fit, which needs an amount with dozens of digits.
fn too_long() -> InlineKeyboardMarkup {
    warn!("Refusing to render a setup keyboard due to callback overflow");
    Keyboard::new().text("⚠️ Unable to render options", "noop").build()
}

/// The choice of the highest number of players. `amount` is a decimal number of tokens.
pub fn players_keyboard(game: GameType, creator: u64, amount: &str) -> InlineKeyboardMarkup {
    let few = match game {
        GameType::Coinflip => [2, 3, 4],
        GameType::Giveaway => [1, 2, 3],
    };
    let data = |step: Step| Press::step(creator, game, step).data();
    let keyboard = || {
        let mut keyboard = Keyboard::new();
        for row in [few, [5, 10, 15], [20, 25, 50]] {
            for players in row {
                let step = Step::Players { amount: amount.into(), players };
                keyboard = keyboard.text(format!("👥 {players}"), data(step)?);
            }
            keyboard = keyboard.row();
        }
        let custom = data(Step::CustomPlayers { amount: amount.into() })?;
        let back = data(Step::BackToAmounts)?;
        Some(keyboard.text("📊 Custom Players", custom).row().text("← Back to Amount", back).build())
    };
    keyboard().unwrap_or_else(too_long)
}

/// The last step. `players` is the highest number of players. Only public games can start in a
/// chat with the bot, so `can_hide` is false there.
pub fn confirm_keyboard(
    game: GameType,
    creator: u64,
    amount: &str,
    players: u32,
    options: Options,
    can_hide: bool,
) -> InlineKeyboardMarkup {
    let players = players.max(min_players(game));
    let timeout = options.timeout_seconds;
    let fewest = clamp_players(game, options.min_players.into(), players);
    let is_private = can_hide && options.is_private;
    let amount = || amount.to_string();
    let data = |step: Step| Press::step(creator, game, step).data();

    // A button that changes nothing does nothing.
    let to_timeout = |seconds: f64| {
        // Whole minutes, a half up.
        let minutes = (nearest_timeout(seconds.round() as i64) - timeout + 30).div_euclid(60);
        match minutes {
            0 => Some("noop".into()),
            _ => data(Step::ChangeTimeout { amount: amount(), players, minutes }),
        }
    };
    let scaled = |factor: f64| to_timeout(timeout as f64 * factor);
    let to_fewest = |wanted: u32| match i64::from(clamp_players(game, wanted.into(), players)) - i64::from(fewest) {
        0 => Some("noop".into()),
        change => data(Step::ChangeMinPlayers { amount: amount(), players, change }),
    };
    let keyboard = || {
        let confirm =
            Step::Confirm { amount: amount(), players, timeout_seconds: timeout, min_players: fewest, is_private };
        let visibility = match can_hide {
            true => data(Step::SetPrivate { amount: amount(), players, is_private: !is_private })?,
            false => "noop".into(),
        };
        let mut keyboard = Keyboard::new()
            .text("✅ Create Game", data(confirm)?)
            .row()
            .text("-50%", scaled(0.5)?)
            .text("-25%", scaled(0.75)?)
            .text(format!("⏱️ {}", duration(timeout)), "noop")
            .text("+50%", scaled(1.5)?)
            .text("+100%", scaled(2.0)?)
            .row();
        for hours in [1, 6, 12, 24] {
            keyboard = keyboard.text(format!("{hours}h"), to_timeout((hours * HOUR) as f64)?);
        }
        let keyboard = keyboard
            .row()
            .text(if is_private { "🔒 Private" } else { "🌐 Public" }, visibility)
            .row()
            .text("-50%", to_fewest(fewest / 2)?)
            .text("-25%", to_fewest(fewest - fewest.div_ceil(4))?)
            .text(format!("Min {fewest}"), "noop")
            .text("+50%", to_fewest(fewest.saturating_add(fewest.div_ceil(2)))?)
            .text("MAX", to_fewest(players)?)
            .row()
            .text("← Back to Players", data(Step::Amount { amount: amount() })?);
        Some(keyboard.build())
    };
    keyboard().unwrap_or_else(too_long)
}

/// Of two timeouts at the same distance, the longer one.
fn nearest_timeout(seconds: i64) -> i64 {
    let seconds = clamp_timeout(seconds);
    let nearest = TIMEOUTS.into_iter().rev().min_by_key(|timeout| timeout.abs_diff(seconds));
    nearest.unwrap_or(seconds)
}
