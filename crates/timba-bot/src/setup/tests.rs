//! Compares the buttons and texts with those of the TypeScript bot, see `fixtures/setup/generate.ts`.

use serde_json::{json, Value};

use super::*;
use crate::keyboards::buttons;
use crate::testing::section;

fn rows(name: &str) -> Vec<Value> {
    section(include_str!("../../fixtures/setup/setup.json"), name)
}

fn game(name: &Value) -> GameType {
    match name.as_str() {
        Some("coinflip") => GameType::Coinflip,
        Some("giveaway") => GameType::Giveaway,
        _ => panic!("{name}"),
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn id(value: &Value) -> u64 {
    text(value).parse().unwrap()
}

fn count(value: &Value) -> u32 {
    value.as_u64().unwrap().try_into().unwrap()
}

/// The step of a row, or nothing when a number is too large for the type.
fn step(row: &Value) -> Option<Press> {
    let creator = text(&row[2]).parse().ok()?;
    let (values, amount) = (&row[4], || text(&row[3]).to_string());
    let players = || values[0].as_u64()?.try_into().ok();
    let step = match text(&row[0]) {
        "cancel" => return Some(Press { creator, action: Action::Cancel }),
        "custom_amount" => Step::CustomAmount,
        "back_to_amounts" => Step::BackToAmounts,
        "amount" => Step::Amount { amount: amount() },
        "custom_players" => Step::CustomPlayers { amount: amount() },
        "players" => Step::Players { amount: amount(), players: players()? },
        "timeout" => {
            Step::ChangeTimeout { amount: amount(), players: players()?, minutes: values[1].as_i64().unwrap() }
        }
        "min_players" => {
            Step::ChangeMinPlayers { amount: amount(), players: players()?, change: values[1].as_i64().unwrap() }
        }
        "private" => {
            Step::SetPrivate { amount: amount(), players: players()?, is_private: values[1].as_bool().unwrap() }
        }
        "confirm" => Step::Confirm {
            amount: amount(),
            players: players()?,
            timeout_seconds: values[1].as_i64().unwrap(),
            min_players: values[2].as_u64()?.try_into().ok()?,
            is_private: values[3].as_bool().unwrap(),
        },
        other => panic!("{other}"),
    };
    Some(Press::step(creator, game(&row[1]), step))
}

fn shown(keyboard: &frankenstein::types::InlineKeyboardMarkup) -> Value {
    json!(buttons(keyboard))
}

#[test]
fn button_data_matches_typescript() {
    for row in rows("encoded") {
        assert_eq!(json!(step(&row).unwrap().data()), row[5], "{row}");
    }
    let mut read = 0;
    for row in rows("decoded") {
        let data = text(&row[0]);
        let expected = Some(&row[1]).filter(|press| !press.is_null()).and_then(step);
        assert_eq!(Press::parse(data), expected, "{data}");
        read += usize::from(expected.is_some());
    }
    assert!(read > 300, "only {read} rows have a meaning");
}

#[test]
fn a_button_keeps_its_meaning() {
    for step in [Step::CustomAmount, Step::BackToAmounts] {
        for game in [GameType::Coinflip, GameType::Giveaway] {
            let press = Press::step(u64::MAX, game, step.clone());
            assert_eq!(Press::parse(&press.data().unwrap()), Some(press));
        }
    }
    // The highest number that JavaScript counts to.
    for (minutes, fits) in [((1 << 53) - 1, true), (1 - (1 << 53), true), (1 << 53, false)] {
        let step = Step::ChangeTimeout { amount: "1".into(), players: 2, minutes };
        let press = Press::step(7, GameType::Coinflip, step);
        assert_eq!(Press::parse(&press.data().unwrap()), fits.then_some(press));
    }
    let cancel = Press { creator: 7, action: Action::Cancel };
    assert_eq!(cancel.data().unwrap(), "cancel_game_setup_7");
    assert_eq!(Press::parse("cancel_game_setup_7"), Some(cancel));
}

#[test]
fn other_data_is_not_a_step() {
    let long = format!("ga|c|0:1|n{}", "0".repeat(54));
    assert_eq!(long.len(), 64);
    assert!(Press::parse(&long).is_some());
    for data in [
        format!("{long}0").as_str(),
        "",
        "|",
        "ga|c|0:1",
        "ga|c|0:1|n",
        "ga|c|0:1|7",
        // An ID that is not a number.
        "ga|c|0:1|sYWJj",
        "ga|c|0:1|n3w5e11264sgsg",
        "ga|c|74:1|n7",
        "gp|c|0:1|+2|n7",
        "gp|c|0:1|1z141z4|n7",
        "cg|c|0:1|2|-a|2|0|n7",
        "players_coinflip_5_4294967296_7",
        "custom_amount_coinflip__7",
        "amount_coinflip_7",
        "amount_coinflip_.5_7",
    ] {
        assert_eq!(Press::parse(data), None, "{data}");
    }
    let amount = |amount: &str| Press::step(7, GameType::Coinflip, Step::Amount { amount: amount.into() }).data();
    assert_eq!(amount("1.50").as_deref(), Some("ga|c|1:f|n7"));
    for bad in ["", "1e-7", "-1", "x", &"9".repeat(39)] {
        assert_eq!(amount(bad), None, "{bad:?}");
    }
}

#[test]
fn keyboards_match_typescript() {
    for row in rows("playerKeyboards") {
        assert_eq!(shown(&players_keyboard(game(&row[0]), id(&row[1]), text(&row[2]))), row[3], "{row}");
    }
    for row in rows("confirmKeyboards") {
        let options = Options {
            timeout_seconds: row[4][0].as_i64().unwrap(),
            min_players: count(&row[4][1]),
            is_private: row[4][2].as_bool().unwrap(),
        };
        let can_hide = row[4][3].as_bool().unwrap();
        let keyboard = confirm_keyboard(game(&row[0]), id(&row[1]), text(&row[2]), count(&row[3]), options, can_hide);
        assert_eq!(shown(&keyboard), row[5], "{row}");
    }
    for row in rows("amountKeyboards") {
        let (game, input) = (game(&row[0]), &row[2]);
        let (minimum, decimals, price) = (input[0].as_u64().unwrap(), count(&input[1]) as u8, input[2].as_f64());
        let balance = input[3].as_u64().unwrap();
        assert_eq!(amount_choice(game, balance, minimum, decimals, text(&input[4])), row[3], "{row}");
        assert_eq!(shown(&amount_keyboard(game, id(&row[1]), minimum, decimals, price)), row[4], "{row}");
    }
}

#[test]
fn suggested_amounts_fit_the_token() {
    let amounts = |minimum, decimals, price| {
        let stakes = stakes(minimum, decimals, price);
        stakes.iter().map(|stake| stake.amount).collect::<Vec<_>>()
    };
    // 7.5 / 3 dollars, in a token with one decimal.
    assert_eq!(amounts(1.0, 1, Some(3.0)), [0.1, 0.2, 0.3, 0.7, 1.0, 1.7, 2.5, 3.3, 5.0, 6.7, 8.3]);
    assert_eq!(amounts(1.0, 0, Some(3.0)), [1.0, 2.0, 3.0, 5.0, 7.0, 8.0], "each amount once");
    assert_eq!(amounts(1.0, 0, None)[..4], [1.0, 3.0, 5.0, 10.0]);
    assert_eq!(amounts(1e-6, 6, Some(1e6))[..2], [1e-6, 2e-6], "one unit of the token is a difference");
    assert_eq!(stakes(5.0, 9, Some(1e300)), [Stake { amount: 5.0, usd: None }], "every suggestion rounds to zero");
    assert_eq!(stakes(5.0, 9, Some(f64::NAN)), stakes(5.0, 9, None));
    assert_eq!(stakes(5.0, 9, Some(1e-320)), [Stake { amount: 5.0, usd: None }], "too many tokens to count");
    let keyboard = amount_keyboard(GameType::Coinflip, 7, 1, 9, None);
    let first = &keyboard.inline_keyboard[0][0];
    assert_eq!(first.callback_data.as_deref(), Some("ga|c|9:1|n7"), "a small minimum has no exponent");
}

#[test]
fn a_choice_wins_over_the_chat_and_the_chat_over_the_default() {
    use GameType::{Coinflip, Giveaway};
    let chat = GameSettings {
        coinflip_max_players: Some(5),
        giveaway_max_players: Some(500),
        timeout_seconds: Some(10),
        coinflip_default_privacy: Some(Privacy::Private),
        giveaway_default_privacy: Some(Privacy::Public),
        ..Default::default()
    };
    assert_eq!((default_players(Coinflip, None, 100), default_players(Giveaway, None, 100)), (2, 10));
    assert_eq!((default_players(Coinflip, Some(&chat), 100), default_players(Giveaway, Some(&chat), 100)), (5, 100));
    assert_eq!((default_timeout(None), default_timeout(Some(&chat))), (3600, 300));
    assert_eq!((is_private(Coinflip, None), is_private(Giveaway, None)), (false, true));
    assert_eq!((is_private(Coinflip, Some(&chat)), is_private(Giveaway, Some(&chat))), (true, false));
    let empty = GameSettings::default();
    assert_eq!((is_private(Coinflip, Some(&empty)), is_private(Giveaway, Some(&empty))), (false, true));

    let none = Choices::default();
    let options = |timeout_seconds, min_players, is_private| Options { timeout_seconds, min_players, is_private };
    assert_eq!(Options::new(Coinflip, 5, none, None), options(3600, 2, false));
    assert_eq!(Options::new(Coinflip, 5, none, Some(&chat)), options(300, 2, true));
    let choices = Choices { timeout_seconds: Some(1 << 40), min_players: Some(9), is_private: Some(false) };
    assert_eq!(Options::new(Coinflip, 5, choices, Some(&chat)), options(86_400, 5, false));
    assert_eq!(Options::new(Giveaway, 5, none, None), options(3600, 1, true));
}

#[test]
fn players_stay_in_the_range_of_the_game() {
    let clamp = |players| clamp_players(GameType::Coinflip, players, 100);
    assert_eq!([i64::MIN, 1, 2, 100, 101, i64::MAX].map(clamp), [2, 2, 2, 100, 100, 100]);
    assert_eq!(clamp_players(GameType::Coinflip, 5, 1), 2, "a coinflip needs two players");
    assert_eq!(clamp_players(GameType::Giveaway, 0, 0), 1);
}
