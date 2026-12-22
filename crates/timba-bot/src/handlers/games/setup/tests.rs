use serde_json::{json, Value};
use timba_protocol::address::TOKEN_PROGRAM_ID;
use timba_protocol::Address;
use timba_runtime::solana::rpc::RpcError;

use super::super::testing::{app, GROUP};
use super::*;
use crate::store::chats::{GameSettings, Privacy};
use crate::store::games::NewCreation;
use crate::testing::{message, test_app_with, TestApp};

const AT: MessageRef = MessageRef { chat_id: GROUP, message_id: 5 };
const MINT: Address = Address([5; 32]);

/// A menu of `@alice`, for a token whose ticker needs escaping.
fn menu(game: GameType) -> Setup {
    let token = Token { mint: MINT, ticker: "A&B".into(), decimals: 6, native: false };
    Setup { creator: 7, game, token, minimum: 1_000_000, request: 4, choices: Choices::default(), question: None }
}

/// The wallet of `@alice` gets this many base units of the token.
fn fund(test: &TestApp, units: u64) {
    test.chain.hold(&test.app.wallet.address(7).unwrap(), &TOKEN_PROGRAM_ID, &MINT, units, 6);
}

/// An app with an open menu under message 5 of the group, and 50 tokens for its creator.
fn opened(game: GameType) -> TestApp {
    let test = app();
    test.app.states.games.setups.insert(AT, menu(game));
    fund(&test, 50_000_000);
    test
}

fn saved(test: &TestApp) -> Option<Setup> {
    test.app.states.games.setups.get(&AT)
}

fn last(test: &TestApp, method: &str) -> Value {
    test.tg.calls(method).pop().unwrap_or_else(|| panic!("no {method} in {:?}", test.tg.methods()))
}

/// Presses a button of the menu. Returns the toast, or nothing for a silent answer.
async fn press_data(test: &TestApp, data: &str) -> Option<String> {
    press(&test.press(data, true), data).await.unwrap();
    last(test, "answerCallbackQuery")["text"].as_str().map(str::to_string)
}

/// Takes a step. Returns the menu that comes next.
async fn next(test: &TestApp, game: GameType, step: Step) -> String {
    let data = Press::step(7, game, step).data().unwrap();
    assert_eq!(press_data(test, &data).await, None);
    let edit = last(test, "editMessageText");
    let place = (&edit["chat_id"], &edit["message_id"], &edit["parse_mode"]);
    assert_eq!(place, (&json!(GROUP), &json!(5), &json!("HTML")));
    edit["text"].as_str().unwrap().into()
}

/// A message of this user that replies to the menu.
fn typed(test: &TestApp, from: u64, text: &str) -> Ctx {
    let mut answer = message(20, text, true);
    answer["from"] = json!({ "id": from, "is_bot": false, "first_name": "Someone" });
    answer["reply_to_message"] = message(5, "menu", true);
    test.ctx(json!({ "update_id": 2, "message": answer }))
}

/// Answers the question of the menu. Returns what the menu shows then.
async fn answer(test: &TestApp, text: &str) -> String {
    let ctx = typed(test, 7, text);
    assert!(expects_reply(&ctx), "{text}");
    reply(&ctx).await.unwrap();
    last(test, "editMessageText")["text"].as_str().unwrap().into()
}

/// Sends a menu. Returns its text and the labels of its buttons.
async fn sent(test: &TestApp, menu: Outgoing) -> (String, Vec<String>) {
    test.app.tg.send(GROUP, menu).await.unwrap();
    let message = last(test, "sendMessage");
    let rows = message["reply_markup"]["inline_keyboard"].as_array().unwrap();
    let labels = rows.iter().flat_map(|row| row.as_array().unwrap());
    let labels = labels.map(|button| button["text"].as_str().unwrap().to_string()).collect();
    (message["text"].as_str().unwrap().into(), labels)
}

#[tokio::test(start_paused = true)]
async fn the_first_menu_asks_for_the_stake_or_the_prize() {
    let test = app();
    let (text, labels) = sent(&test, menu(GameType::Coinflip).first_menu(&test.app, 1_000_000).await).await;
    assert_eq!(text, "🪙 <b>Create Coinflip</b>\n\nToken: <b>A&amp;B</b>\n\nSelect stake per player:");
    assert_eq!((labels[0].as_str(), labels.last().unwrap().as_str()), ("1", "❌ Cancel"));
    let (text, _) = sent(&test, menu(GameType::Giveaway).first_menu(&test.app, 999_999).await).await;
    assert_eq!(
        text,
        "🎁 <b>Create Giveaway</b>\n\nToken: <b>A&amp;B</b>\n\n⚠️ Minimum prize amount: 1 A&amp;B.\n\n\
         Select prize amount:"
    );
}

#[tokio::test(start_paused = true)]
async fn dollars_show_when_the_price_is_known() {
    let test = test_app_with(|config| config.price_url = "https://prices.example/v3".into());
    test.http.json("https://prices.example/v3", 200, json!({ MINT.to_base58(): { "usdPrice": 0.002 } }));
    let (text, _) = sent(&test, menu(GameType::Giveaway).players_menu(&test.app, 1_000_500_000).await).await;
    assert_eq!(
        text,
        "<b>Giveaway - Choose Maximum Players</b>\n\nAmount: <b>1,000.5 A&amp;B</b> ($2)\n\nSelect the number of players:"
    );
    let (_, labels) = sent(&test, menu(GameType::Coinflip).first_menu(&test.app, 0).await).await;
    assert!(labels[1].contains("($"), "{labels:?}");
}

#[tokio::test(start_paused = true)]
async fn every_choice_stays_while_the_others_change() {
    let game = GameType::Coinflip;
    let test = opened(game);
    let amount = || "1500".to_string();
    assert_eq!(
        next(&test, game, Step::Amount { amount: "1500.25".into() }).await,
        "<b>Coinflip - Choose Maximum Players</b>\n\nAmount: <b>1,500.25 A&amp;B</b>\n\nSelect the number of players:"
    );
    let card = |timeout: &str, visibility: &str, fewest: u32| {
        format!(
            "<b>Confirm Coinflip</b>\n\nAmount: <b>1,500 A&amp;B</b>\nPlayers: <b>5</b>\n\nTimeout: <b>{timeout}</b>\n\
             Visibility: <b>{visibility}</b>\nMin players to start: <b>{fewest}/5</b>"
        )
    };
    let players = 5;
    let timeout = |minutes| Step::ChangeTimeout { amount: amount(), players, minutes };
    let fewest = |change| Step::ChangeMinPlayers { amount: amount(), players, change };
    let first = next(&test, game, Step::Players { amount: amount(), players }).await;
    assert!(first.ends_with("Visibility: <b>Public</b>\nMin players to start: <b>2/5</b>"), "{first}");
    assert_eq!(next(&test, game, timeout(-i64::from(u16::MAX))).await, card("5m", "Public", 2));
    assert_eq!(next(&test, game, timeout(55)).await, card("1h", "Public", 2));
    assert_eq!(next(&test, game, fewest(2)).await, card("1h", "Public", 4));
    let hide = Step::SetPrivate { amount: amount(), players, is_private: true };
    assert_eq!(next(&test, game, hide).await, card("1h", "Private", 4));
    assert_eq!(next(&test, game, fewest(9)).await, card("1h", "Private", 5));
    assert_eq!(next(&test, game, timeout(100_000)).await, card("1d", "Private", 5));

    let again = next(&test, game, Step::BackToAmounts).await;
    assert_eq!(again, "💰 <b>Select Amount - Coinflip</b>\n\nChoose how much you want to play with:");
    assert_eq!(saved(&test), Some(menu(game)), "a new start forgets the choices");
}

#[tokio::test(start_paused = true)]
async fn the_last_menu_starts_with_the_defaults_of_the_chat() {
    let test = opened(GameType::Giveaway);
    let save = |settings: &mut GameSettings| {
        (settings.timeout_seconds, settings.giveaway_default_privacy) = (Some(7_200), Some(Privacy::Private));
    };
    test.app.stores.chats.update_game_settings(GROUP, 0, save).unwrap();
    let step = Step::Players { amount: "2".into(), players: 1 };
    let card = next(&test, GameType::Giveaway, step.clone()).await;
    let end = "Timeout: <b>2h</b>\nVisibility: <b>Private</b>\nMin players to start: <b>1/1</b>";
    assert!(card.ends_with(end), "{card}");

    // Nobody can hide a game in a private chat.
    test.app.stores.chats.update_game_settings(7, 0, save).unwrap();
    let at = MessageRef { chat_id: 7, message_id: 5 };
    test.app.states.games.setups.insert(at, menu(GameType::Giveaway));
    let data = Press::step(7, GameType::Giveaway, step).data().unwrap();
    press(&test.press(&data, false), &data).await.unwrap();
    let card = last(&test, "editMessageText");
    assert!(card["text"].as_str().unwrap().contains("Timeout: <b>2h</b>\nVisibility: <b>Public</b>"), "{card}");
    assert!(card["reply_markup"].to_string().contains(r#""text":"🌐 Public","callback_data":"noop""#), "{card}");
}

#[tokio::test(start_paused = true)]
async fn only_the_creator_can_press_the_buttons() {
    let test = opened(GameType::Coinflip);
    let (amount, players) = (|| "2".to_string(), 2);
    let step = |step: Step| Press::step(8, GameType::Coinflip, step);
    let confirm = Step::Confirm { amount: amount(), players, timeout_seconds: 60, min_players: 2, is_private: false };
    let modify = "❌ Only the game creator can modify this setup!";
    let presses = [
        (Press { creator: 8, action: Action::Cancel }, "❌ Only the game creator can cancel this setup!"),
        (step(Step::CustomAmount), modify),
        (step(Step::BackToAmounts), modify),
        (step(Step::CustomPlayers { amount: amount() }), modify),
        (step(Step::Amount { amount: amount() }), "🚫 Only the game creator can modify this game setup!"),
        (step(Step::Players { amount: amount(), players }), "🚫 Only the game creator can modify this game setup!"),
        (
            step(Step::SetPrivate { amount: amount(), players, is_private: true }),
            "🚫 Only the game creator can adjust visibility!",
        ),
        (
            step(Step::ChangeTimeout { amount: amount(), players, minutes: 1 }),
            "🚫 Only the game creator can set a custom timeout!",
        ),
        (
            step(Step::ChangeMinPlayers { amount: amount(), players, change: 1 }),
            "🚫 Only the game creator can adjust minimum players!",
        ),
        (step(confirm), "❌ Only the game creator can confirm this setup!"),
    ];
    for (press, toast) in &presses {
        assert_eq!(press_data(&test, &press.data().unwrap()).await.as_deref(), Some(*toast));
    }
    // The menu of user 8 also refuses buttons that carry the ID of the person who presses them.
    let theirs = Setup { creator: 8, ..menu(GameType::Coinflip) };
    test.app.states.games.setups.insert(AT, theirs.clone());
    for (press, toast) in presses {
        let own = Press { creator: 7, ..press };
        assert_eq!(press_data(&test, &own.data().unwrap()).await.as_deref(), Some(toast));
    }
    assert_eq!(saved(&test), Some(theirs));
    assert!(test.tg.methods().iter().all(|method| method == "answerCallbackQuery"));
    assert_eq!(press_data(&test, "ga|x|y").await.as_deref(), Some("❌ Unable to process action"));
}

#[tokio::test(start_paused = true)]
async fn a_forgotten_menu_creates_nothing() {
    let test = opened(GameType::Coinflip);
    let data = |game| Press::step(7, game, Step::Amount { amount: "2".into() }).data().unwrap();
    // A button for the other game cannot belong to this menu.
    assert_eq!(press_data(&test, &data(GameType::Giveaway)).await, None);
    assert_eq!(last(&test, "editMessageText")["text"], EXPIRED);
    tokio::time::advance(std::time::Duration::from_secs(901)).await;
    assert_eq!(saved(&test), None);
    assert_eq!(press_data(&test, &data(GameType::Coinflip)).await, None);
    assert_eq!(test.tg.calls("editMessageText").len(), 2);

    // The menu whose game is on its way stays as it is.
    created(&test, 5, None);
    assert_eq!(press_data(&test, &data(GameType::Coinflip)).await, None);
    created(&test, 4, None);
    let mut update = json!({ "id": "cb1", "from": crate::testing::alice(), "chat_instance": "1", "data": "x" });
    update["message"] = message(6, "menu", true);
    update["message"]["reply_to_message"] = message(4, "/cf", true);
    let ctx = test.ctx(json!({ "update_id": 1, "callback_query": update }));
    press(&ctx, &data(GameType::Coinflip)).await.unwrap();
    assert_eq!(test.tg.calls("editMessageText").len(), 2);
    assert_eq!(test.tg.calls("answerCallbackQuery").len(), 4);
}

#[tokio::test]
async fn a_menu_without_its_command_stays_while_its_game_is_on_its_way() {
    let test = app();
    let data = Press::step(7, GameType::Coinflip, Step::Amount { amount: "2".into() }).data().unwrap();
    created(&test, 3, Some(6));
    assert_eq!(press_data(&test, &data).await, None);
    assert_eq!(last(&test, "editMessageText")["text"], EXPIRED, "the game of another menu");
    created(&test, 4, Some(5));
    for data in [data.as_str(), "cancel_game_setup_7"] {
        assert_eq!(press_data(&test, data).await, None);
    }
    assert_eq!(test.tg.calls("editMessageText").len(), 1);
}

/// Saves that this message of `@alice` asked for a game, and the menu that shows its progress.
fn created(test: &TestApp, request: i32, menu: Option<i32>) {
    let creation = NewCreation {
        game_address: &format!("game{request}"),
        creator_telegram_id: "7",
        creator_display_name: None,
        amount: 5,
        game_type: "coinflip",
        token_mint: "Mint",
        token_ticker: "AAA",
        max_players: 2,
        min_players: 2,
        chat_id: GROUP,
        timeout_seconds: 60,
        expires_at: 60_000,
        is_private: false,
        transaction_signature: "sig",
        transaction_blockhash: "hash",
        last_valid_block_height: 9,
        signed_transaction_base64: "AAEC",
        reply_to_message_id: Some(request),
        creation_message_id: menu,
    };
    test.app.stores.games.prepare_creation(&creation, 0).unwrap();
}

#[tokio::test(start_paused = true)]
async fn the_creator_can_cancel_also_a_forgotten_menu() {
    let test = opened(GameType::Coinflip);
    for _ in 0..2 {
        assert_eq!(press_data(&test, "cancel_game_setup_7").await.as_deref(), Some("Cancelled"));
        assert_eq!(last(&test, "editMessageText")["text"], "❌ Game creation cancelled.");
        assert_eq!(saved(&test), None);
    }
}

#[tokio::test(start_paused = true)]
async fn buttons_with_impossible_values_change_nothing() {
    let test = opened(GameType::Coinflip);
    let amount = || "2".to_string();
    let step = |step: Step| Press::step(7, GameType::Coinflip, step).data().unwrap();
    let refused = [
        (Step::Amount { amount: "9007199255".into() }, "Amount is too large; please enter a smaller value."),
        (Step::CustomPlayers { amount: "0.0000001".into() }, "Amount is too large; please enter a smaller value."),
        (Step::Players { amount: amount(), players: 1 }, "❌ Invalid number of players. Choose between 2 and 100."),
        (
            Step::Confirm { amount: amount(), players: 101, timeout_seconds: 60, min_players: 2, is_private: false },
            "❌ Invalid number of players. Choose between 2 and 100.",
        ),
    ];
    for (wrong, reason) in refused {
        let data = step(wrong);
        let error = press(&test.press(&data, true), &data).await.unwrap_err();
        assert_eq!(error.downcast::<UserError>().unwrap().to_string(), reason);
    }
    assert_eq!(saved(&test), Some(menu(GameType::Coinflip)));
    assert!(test.tg.methods().is_empty());
}

#[tokio::test(start_paused = true)]
async fn an_answer_reaches_its_menu() {
    let test = opened(GameType::Coinflip);
    let ask = Press::step(7, GameType::Coinflip, Step::CustomAmount).data().unwrap();
    press_data(&test, &ask).await;
    crate::router::route(&typed(&test, 7, "5")).await;
    assert_eq!(saved(&test).unwrap().question, None);
}

#[tokio::test(start_paused = true)]
async fn the_creator_can_type_the_amount_and_the_players() {
    let test = opened(GameType::Coinflip);
    assert!(!expects_reply(&typed(&test, 7, "5")), "nobody asked");
    let ask = Press::step(7, GameType::Coinflip, Step::CustomAmount).data().unwrap();
    assert_eq!(press_data(&test, &ask).await.as_deref(), Some("Type your amount..."));
    let question = last(&test, "editMessageText");
    assert_eq!(
        question["text"],
        "✏️ <b>Type Custom Amount - Coinflip</b>\n\nPlease type the amount you want to use.\n\nMin: 1 A&amp;B"
    );
    assert!(question["reply_markup"].to_string().contains("cancel_game_setup_7"));

    let high = "❌ Amount too high. Please try a lower amount.";
    let invalid = "❌ Invalid amount. Please use /coinflip or /giveaway to try again.";
    let mistakes = [
        ("many", invalid),
        ("1,000", invalid),
        ("0", invalid),
        ("50.000001", high),
        ("99999999999999", high),
        ("0.5", "❌ Amount below current minimum of 1 A&amp;B."),
        ("$ten", "❌ Invalid USD amount. Try something like <code>$10</code>."),
        ("$10", "❌ USD pricing unavailable for A&amp;B. Please enter the amount in A&amp;B."),
    ];
    for (text, mistake) in mistakes {
        assert_eq!(answer(&test, text).await, mistake, "{text}");
    }
    let players = answer(&test, " 2.5 ").await;
    assert!(players.contains("Amount: <b>2.5 A&amp;B</b>\n\nSelect the number"), "{players}");
    assert!(!expects_reply(&typed(&test, 7, "5")), "the question has its answer");

    let ask = Press::step(7, GameType::Coinflip, Step::CustomPlayers { amount: "2.5".into() }).data().unwrap();
    assert_eq!(press_data(&test, &ask).await.as_deref(), Some("Type the number of players..."));
    assert_eq!(
        last(&test, "editMessageText")["text"],
        "👥 <b>Type Custom Players - Coinflip</b>\n\nAmount: <b>2.5 A&amp;B</b>\n\n\
         Please type the number of players for this game.\n\nRange: 2-100 players"
    );
    for wrong in ["1", "101", "2.5", "two", "-3", "4294967298"] {
        let mistake = "❌ Invalid number of players. Please enter a number between 2 and 100.";
        assert_eq!(answer(&test, wrong).await, mistake, "{wrong}");
    }
    let card = answer(&test, "7").await;
    assert!(card.contains("Amount: <b>2.5 A&amp;B</b>\nPlayers: <b>7</b>"), "{card}");
    assert!(!expects_reply(&typed(&test, 7, "5")));
}

#[tokio::test(start_paused = true)]
async fn the_minimum_and_the_whole_balance_are_possible_amounts() {
    let test = opened(GameType::Coinflip);
    for text in ["1", "50"] {
        let asked = Setup { question: Some(Question::Amount), ..menu(GameType::Coinflip) };
        test.app.states.games.setups.insert(AT, asked);
        let players = answer(&test, text).await;
        assert!(players.contains(&format!("Amount: <b>{text} A&amp;B</b>")), "{players}");
    }
}

#[tokio::test(start_paused = true)]
async fn tokens_in_other_accounts_cannot_be_played() {
    let test = opened(GameType::Coinflip);
    let owner = test.app.wallet.address(7).unwrap();
    test.chain.hold_in(&Address([99; 32]), "initialized", &owner, &TOKEN_PROGRAM_ID, &MINT, (50_000_000, 6));
    test.app.wallet.forget(&owner);
    let asked = Setup { question: Some(Question::Amount), ..menu(GameType::Coinflip) };
    test.app.states.games.setups.insert(AT, asked);
    assert_eq!(answer(&test, "51").await, "❌ Amount too high. Please try a lower amount.");
}

#[tokio::test(start_paused = true)]
async fn typed_dollars_become_tokens() {
    let test = test_app_with(|config| config.price_url = "https://prices.example/v3".into());
    test.http.json("https://prices.example/v3", 200, json!({ MINT.to_base58(): { "usdPrice": 4.0 } }));
    fund(&test, 50_000_000);
    for text in ["$10", "10 USD"] {
        let asked = Setup { question: Some(Question::Amount), ..menu(GameType::Giveaway) };
        test.app.states.games.setups.insert(AT, asked);
        let players = answer(&test, text).await;
        assert!(players.contains("Amount: <b>2.5 A&amp;B</b> ($10)"), "{text}: {players}");
    }
}

#[tokio::test(start_paused = true)]
async fn an_unknown_balance_does_not_stop_a_typed_amount() {
    let test = app();
    test.app.states.games.setups.insert(AT, Setup { question: Some(Question::Amount), ..menu(GameType::Giveaway) });
    test.chain
        .rpc
        .on(|_, method, _| (method == "getTokenAccountsByOwner").then(|| Err(RpcError::json_rpc(-32000, "down"))));
    let players = answer(&test, "2000").await;
    assert!(players.contains("Amount: <b>2,000 A&amp;B</b>"), "{players}");
}

#[tokio::test(start_paused = true)]
async fn replies_of_other_people_leave_the_question_open() {
    let test = opened(GameType::Coinflip);
    let asked = Setup { question: Some(Question::Amount), ..menu(GameType::Coinflip) };
    test.app.states.games.setups.insert(AT, asked.clone());
    let stranger = typed(&test, 8, "5");
    assert!(expects_reply(&stranger));
    reply(&stranger).await.unwrap();
    let refusal = last(&test, "sendMessage");
    assert_eq!(refusal["text"], "Only the game creator can update this setup");
    assert_eq!(refusal["reply_parameters"]["message_id"], 20);
    assert_eq!((saved(&test), test.tg.calls("editMessageText").len()), (Some(asked), 0));

    // Commands of anonymous admins are not answers.
    let mut admin = message(20, "/status", true);
    admin["sender_chat"] = admin["chat"].clone();
    admin["reply_to_message"] = message(5, "menu", true);
    assert!(!expects_reply(&test.ctx(json!({ "update_id": 3, "message": admin }))));
    admin["text"] = json!("5");
    assert!(expects_reply(&test.ctx(json!({ "update_id": 3, "message": admin }))), "the admin learns why not");
    // Without a reply, a photo or another update, there is no answer either.
    assert!(!expects_reply(&test.message("5", true)));
    let mut photo = message(20, "", true);
    photo.as_object_mut().unwrap().remove("text");
    photo["reply_to_message"] = message(5, "menu", true);
    let photo = test.ctx(json!({ "update_id": 3, "message": photo }));
    assert!(!expects_reply(&photo) && !expects_reply(&test.press("x", true)));
    reply(&test.message("5", true)).await.unwrap();
    assert_eq!(test.tg.methods(), ["sendMessage"]);
}

#[tokio::test(start_paused = true)]
async fn a_menu_that_cannot_change_comes_again() {
    let test = opened(GameType::Coinflip);
    test.app.states.games.setups.insert(AT, Setup { question: Some(Question::Amount), ..menu(GameType::Coinflip) });
    test.tg.limit("editMessageText", 3);
    test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
    reply(&typed(&test, 7, "3")).await.unwrap();
    assert_eq!(test.tg.methods(), ["editMessageText", "editMessageText", "sendMessage"]);
    let sent = last(&test, "sendMessage");
    assert!(sent["text"].as_str().unwrap().contains("Amount: <b>3 A&amp;B</b>"));
    assert_eq!(saved(&test), None);
    let now = MessageRef { chat_id: GROUP, message_id: 1001 };
    assert_eq!(test.app.states.games.setups.get(&now), Some(menu(GameType::Coinflip)));
}
