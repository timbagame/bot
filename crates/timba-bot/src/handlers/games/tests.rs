//! Games from the first command to the winner, on the contract model.

use std::time::Duration;

use serde_json::{json, Value};
use timba_protocol::contracts::ContractVersion;
use timba_protocol::Address;

use super::testing::GROUP;
use super::*;
use crate::games::testing::{table_with, Fate, Table, ONE, SOL};
use crate::telegram::Ctx;

/// A private chat of user 8.
const BOB: i64 = 8;
/// The first message that the bot sends in a test.
const FIRST: i64 = 1001;

/// Users 7 and 8 have 1 SOL and 20 TIMBA each.
fn table() -> Table {
    let table = table_with(ContractVersion::V0_2_0, |config| config.prices_enabled = false).with_menus();
    for user in [7, 8] {
        table.user(user, SOL, 20 * ONE);
    }
    table
}

fn chat(id: i64) -> Value {
    json!({ "id": id, "type": if id < 0 { "supergroup" } else { "private" }, "title": "Group" })
}

fn person(id: u64) -> Value {
    json!({ "id": id, "is_bot": false, "first_name": "User", "username": format!("user{id}") })
}

fn message(id: i64, user: u64, chat_id: i64, text: &str) -> Value {
    let date = timba_runtime::time::now_secs();
    json!({ "message_id": id, "date": date, "from": person(user), "chat": chat(chat_id), "text": text })
}

fn said(table: &Table, id: i64, user: u64, chat_id: i64, text: &str) -> Ctx {
    table.test.ctx(json!({ "update_id": 1, "message": message(id, user, chat_id, text) }))
}

/// A press below message `id` of the bot, which replies to message 5.
fn pressed(table: &Table, id: i64, user: u64, chat_id: i64, data: &str) -> Ctx {
    let mut menu = message(id, 99, chat_id, "menu");
    menu["reply_to_message"] = message(5, 7, chat_id, "/cf");
    table.test.ctx(json!({ "update_id": 1, "callback_query": {
        "id": "press", "from": person(user), "chat_instance": "1", "data": data, "message": menu,
    }}))
}

/// Everything that chats got, as `method: text`.
fn told(table: &Table) -> Vec<String> {
    let tg = &table.test.tg;
    let methods = ["sendMessage", "sendVideo", "editMessageText", "editMessageCaption", "editMessageMedia"];
    let text = |call: &Value| {
        let text = [&call["text"], &call["caption"], &call["media"]["caption"]].into_iter().find_map(Value::as_str);
        text.unwrap_or_default().to_string()
    };
    methods
        .iter()
        .flat_map(|method| tg.calls(method).into_iter().map(move |call| format!("{method}: {}", text(&call))))
        .collect()
}

fn toasts(table: &Table) -> Vec<String> {
    let calls = table.test.tg.calls("answerCallbackQuery");
    calls.iter().map(|call| call["text"].as_str().unwrap_or_default().to_string()).collect()
}

/// The data of the button with this label below the last message with buttons.
fn button(table: &Table, label: &str) -> String {
    let tg = &table.test.tg;
    let find = |call: Value| {
        let rows = call["reply_markup"]["inline_keyboard"].as_array().cloned().unwrap_or_default();
        let mut buttons = rows.iter().flat_map(|row| row.as_array().unwrap());
        buttons.find(|button| button["text"].as_str().unwrap().contains(label)).cloned()
    };
    let calls =
        ["editMessageText", "sendMessage", "sendVideo"].iter().flat_map(|method| tg.calls(method).into_iter().rev());
    let found = calls.filter_map(find).next();
    found.unwrap_or_else(|| panic!("no button {label}"))["callback_data"].as_str().unwrap().into()
}

/// The game that the bot showed last.
fn game(table: &Table) -> Address {
    let data = button(table, "Refresh");
    crate::games::parse_address(data.strip_prefix("refresh_").unwrap()).unwrap()
}

async fn press_join(table: &Table, user: u64, chat_id: i64, id: i64, game: &Address) {
    join(&pressed(table, id, user, chat_id, "join"), &game.to_base58()).await.unwrap();
    table.idle().await;
}

#[tokio::test(start_paused = true)]
async fn a_command_creates_one_game() {
    let table = table();
    for _ in 0..2 {
        // Telegram can deliver the command again.
        coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
        table.idle().await;
    }
    let tg = &table.test.tg;
    assert_eq!(tg.methods(), ["sendMessage", "sendVideo", "deleteMessage"]);
    assert_eq!(tg.calls("sendMessage")[0]["text"], "⏳ Creating game…");
    let shown = &tg.calls("sendVideo")[0];
    assert_eq!(shown["reply_parameters"]["message_id"], 5);
    let caption = shown["caption"].as_str().unwrap();
    assert!(caption.contains("• 5 TIMBA</b>\nCreator: @user7 • 1/3 players"), "{caption}");
    assert_eq!(tg.calls("deleteMessage")[0]["message_id"], FIRST);
    assert_eq!(table.payments().len(), 1);

    giveaway(&said(&table, 6, 7, 7, "/ga 5 TIMBA")).await.unwrap();
    table.idle().await;
    let caption = tg.calls("sendVideo")[1]["caption"].as_str().unwrap().to_string();
    assert!(caption.contains("Giveaway") && caption.contains("0/10 players"), "{caption}");
}

#[tokio::test(start_paused = true)]
async fn a_command_says_why_there_is_no_game() {
    let table = table();
    let refused = async |id: i64, user: u64, chat_id: i64, text: &str| {
        let before = table.test.tg.calls("sendMessage").len();
        coinflip(&said(&table, id, user, chat_id, text)).await.unwrap();
        table.idle().await;
        let sent = table.test.tg.calls("sendMessage").split_off(before);
        (sent.last().unwrap()["text"].as_str().unwrap().to_string(), sent.len())
    };
    assert_eq!(
        refused(5, 7, GROUP, "/cf 21 TIMBA").await,
        ("❌ Not enough TIMBA. Add more TIMBA or try a smaller amount.".into(), 1)
    );
    assert_eq!(refused(5, 7, GROUP, "/cf 0.5 TIMBA").await, ("❌ Amount below current minimum of 1 TIMBA.".into(), 1));
    assert_eq!(
        refused(5, 7, GROUP, "/cf 2 SOL").await.0,
        "❌ Not enough SOL or wrapped SOL. Add more SOL or wrapped SOL and try again."
    );
    let (usage, _) = refused(5, 7, GROUP, "/cf 0 TIMBA").await;
    assert!(usage.starts_with("❌ Please provide a valid amount greater than 0.\n\nUsage: <code>/cf &lt;amount&gt;"));
    let (players, _) = refused(5, 7, GROUP, "/cf 5 TIMBA 101").await;
    assert!(players.starts_with("❌ Coinflip "), "{players}");
    assert!(table.payments().is_empty());

    // Everything looked fine, and then the network refused the game.
    table.user(9, 10_000, 20 * ONE);
    let in_group = refused(5, 9, GROUP, "/cf 5 TIMBA").await;
    let text = "❌ Failed to create game: insufficient funds. Please add more funds and try again.";
    assert_eq!(in_group, (text.into(), 2));
    let (in_private, _) = refused(6, 9, 9, "/cf 5 TIMBA").await;
    assert!(in_private.contains("SOL"), "{in_private}");
    assert_eq!(table.test.tg.calls("deleteMessage").len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_menu_leads_to_one_game() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf TIMBA")).await.unwrap();
    let menu = &table.test.tg.calls("sendMessage")[0];
    assert!(menu["text"].as_str().unwrap().starts_with("🪙 <b>Create Coinflip</b>\n\nToken: <b>TIMBA</b>"));
    let press = async |label: &str| {
        let data = button(&table, label);
        setup_press(&pressed(&table, FIRST, 7, GROUP, &data), &data).await.unwrap();
        table.idle().await;
        data
    };
    press("2.5").await;
    press("👥 2").await;
    press("Public").await;
    let confirm = press("Create Game").await;
    let created = async || table.payments().len();
    assert_eq!(created().await, 1);
    let account = table.chain().game(&game(&table)).unwrap();
    assert_eq!((account.ticket_amount, account.max_tickets, account.is_private), (ONE * 5 / 2, 2, true));
    let shown = &table.test.tg.calls("sendVideo")[0];
    assert_eq!(shown["reply_parameters"]["message_id"], 5);
    assert_eq!(table.test.tg.calls("deleteMessage")[0]["message_id"], FIRST);

    // A second press, and the command again.
    setup_press(&pressed(&table, FIRST, 7, GROUP, &confirm), &confirm).await.unwrap();
    coinflip(&said(&table, 5, 7, GROUP, "/cf TIMBA")).await.unwrap();
    table.idle().await;
    assert_eq!(created().await, 1);
    assert_eq!(table.test.tg.calls("sendMessage").len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_menu_without_a_game_comes_back_with_the_reason() {
    let table = table();
    giveaway(&said(&table, 5, 7, GROUP, "/ga")).await.unwrap();
    let confirm = |amount: &str| {
        let step = crate::setup::Step::Confirm {
            amount: amount.into(),
            players: 2,
            timeout_seconds: 3_600,
            min_players: 1,
            is_private: true,
        };
        crate::setup::Press::step(7, timba_protocol::games::GameType::Giveaway, step).data().unwrap()
    };
    let shown = async |data: String| {
        setup_press(&pressed(&table, FIRST, 7, GROUP, &data), &data).await.unwrap();
        table.idle().await;
        let edits = table.test.tg.calls("editMessageText");
        let texts: Vec<_> = edits.iter().map(|edit| edit["text"].as_str().unwrap().to_string()).collect();
        assert_eq!(texts[texts.len() - 2], "⏳ Creating game…");
        texts.last().unwrap().clone()
    };
    let card = |amount: &str| {
        format!(
            "<b>Confirm Giveaway</b>\n\nAmount: <b>{amount} TIMBA</b>\nPlayers: <b>2</b>\n\nTimeout: <b>1h</b>\n\
             Visibility: <b>Private</b>\nMin players to start: <b>1/2</b>"
        )
    };
    assert_eq!(
        shown(confirm("0.5")).await,
        format!("<b>❌ Amount below current minimum of 1 TIMBA.</b>\n\n{}", card("0.5"))
    );
    assert_eq!(
        shown(confirm("21")).await,
        format!("<b>❌ Not enough TIMBA. Add more TIMBA or try a smaller amount.</b>\n\n{}", card("21"))
    );
    // The network refuses the game, and the wallet does not appear in the group.
    table.user(7, 10_000, 20 * ONE);
    let refused = shown(confirm("5")).await;
    assert!(refused.starts_with("<b>❌ Failed to create game: insufficient funds."), "{refused}");
    table.user(7, SOL, 20 * ONE);
    table.wait(Duration::from_secs(60)).await;
    let data = button(&table, "Create Game");
    setup_press(&pressed(&table, FIRST, 7, GROUP, &data), &data).await.unwrap();
    table.idle().await;
    assert_eq!((table.payments().len(), table.test.tg.calls("sendVideo").len()), (1, 1));
}

#[tokio::test(start_paused = true)]
async fn a_creation_without_a_result_stays_quiet() {
    let table = table();
    table.chain().fates.push_back(Fate::Lost);
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.unwrap();
    assert_eq!(told(&table), ["sendMessage: ⏳ Creating game…"]);
    assert!(table.test.tg.calls("deleteMessage").is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_player_joins_once() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
    table.idle().await;
    let game = game(&table);
    let id = FIRST + 1;
    let (first, second) = (pressed(&table, id, 8, GROUP, "join"), pressed(&table, id, 8, GROUP, "join"));
    let address = game.to_base58();
    let (one, two) = tokio::join!(join(&first, &address), join(&second, &address));
    one.and(two).unwrap();
    table.idle().await;
    assert_eq!(table.payments().len(), 2, "one creation and one join");
    assert_eq!(toasts(&table), ["⏳ Joining…"; 2]);
    let caption = told(&table).pop().unwrap();
    assert!(caption.contains("2/3 players") && caption.contains("2. @user8"), "{caption}");
    assert!(table.test.tg.calls("sendMessage").len() == 1, "no message for the second press");

    // Later, a press explains itself.
    tokio::time::sleep(Duration::from_secs(8)).await;
    press_join(&table, 8, GROUP, id, &game).await;
    assert_eq!(toasts(&table).pop().unwrap(), "You already joined this game.");
    assert_eq!(table.payments().len(), 2);
    press_join(&table, 9, GROUP, id, &game).await;
    assert_eq!(toasts(&table).pop().unwrap(), "❌ Not enough TIMBA to join this game. Check /balance and try again.");
}

#[tokio::test(start_paused = true)]
async fn unknown_games_are_gone() {
    let table = table();
    for address in ["x", &Address([9; 32]).to_base58()] {
        join(&pressed(&table, 6, 7, GROUP, "join"), address).await.unwrap();
        refresh(&pressed(&table, 6, 7, GROUP, "refresh"), address).await.unwrap();
    }
    assert_eq!(toasts(&table), ["Game not found or has expired."; 4]);
}

#[tokio::test(start_paused = true)]
async fn a_game_from_a_list_comes_to_the_chat_of_the_player() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
    table.idle().await;
    let game = game(&table);
    public(&said(&table, 6, 8, BOB, "/public cf")).await.unwrap();
    assert!(told(&table)[1].starts_with("sendMessage: 🌐 Active Public Games (1) • Coinflip"), "{:?}", told(&table));
    active(&said(&table, 6, 8, BOB, "/active")).await.unwrap();
    assert_eq!(told(&table)[2], "sendMessage: You don't have any active games.");
    active(&said(&table, 6, 8, GROUP, "/active")).await.unwrap();
    active(&said(&table, 6, 7, 7, "/active")).await.unwrap();
    assert_eq!(told(&table)[3..5], ["sendMessage: 🎮 Active games (1)"; 2]);
    show_active_page(&pressed(&table, 9, 7, GROUP, "active_page:0"), 0).await.unwrap();
    show_public_page(&pressed(&table, 9, 7, GROUP, "public_page:0"), "0").await.unwrap();
    let edits = table.test.tg.calls("editMessageText");
    assert_eq!(edits[0]["text"], "🎮 <b>Active games (1)</b>");
    assert_eq!(edits[1]["text"], "🌐 <b>Active Public Games (1)</b>");

    press_join(&table, 8, BOB, 6, &game).await;
    let shown = &table.test.tg.calls("sendVideo")[1];
    assert_eq!((&shown["chat_id"], &shown["reply_parameters"]["message_id"]), (&json!(BOB), &json!(6)));
    // Both chats see the new player.
    let edits = table.test.tg.calls("editMessageCaption");
    let chats: Vec<_> = edits.iter().map(|edit| edit["chat_id"].as_i64().unwrap()).collect();
    assert!(chats.contains(&GROUP) && chats.contains(&BOB), "{chats:?}");
    assert!(edits.iter().all(|edit| edit["caption"].as_str().unwrap().contains("2/3 players")));
}

#[tokio::test(start_paused = true)]
async fn a_private_game_stays_in_its_chat() {
    let table = table();
    let mut challenge = message(5, 7, GROUP, "/cf 5 TIMBA");
    challenge["reply_to_message"] = message(4, 8, GROUP, "hi");
    coinflip(&table.test.ctx(json!({ "update_id": 1, "message": challenge }))).await.unwrap();
    table.idle().await;
    let game = game(&table);
    assert_eq!(button(&table, "Accept"), format!("join_{game}"));
    press_join(&table, 8, BOB, 6, &game).await;
    press_join(&table, 9, GROUP, 6, &game).await;
    assert_eq!(table.test.tg.calls("sendVideo").len(), 1);
    assert_eq!(toasts(&table)[1], "This challenge is for @user8.");
    assert_eq!(table.payments().len(), 1);
    press_join(&table, 8, GROUP, 6, &game).await;
    assert_eq!(table.payments().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn the_refresh_button_shows_what_the_bot_missed() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 2")).await.unwrap();
    table.idle().await;
    let (game, stranger) = (game(&table), table.stranger("eve"));
    let press = async || {
        refresh(&pressed(&table, FIRST + 1, 7, GROUP, "refresh"), &game.to_base58()).await.unwrap();
        table.idle().await;
        toasts(&table).pop().unwrap()
    };
    assert_eq!(press().await, "Game status refreshed!");
    table.join_outside(&game, &stranger);
    press().await;
    assert!(told(&table).pop().unwrap().contains("2/2 players"));
    table.chain().settle(&game);
    let toast = press().await;
    assert_eq!(toast, "Game completed - message updated!");
    let winners = told(&table).iter().filter(|text| text.contains("won the coinflip!")).count();
    assert_eq!(winners, 1);
    press_join(&table, 8, GROUP, 6, &game).await;
    assert_eq!(toasts(&table).pop().unwrap(), "Game completed - message updated!");
    assert_eq!(told(&table).iter().filter(|text| text.contains("won the coinflip!")).count(), 1);
}
