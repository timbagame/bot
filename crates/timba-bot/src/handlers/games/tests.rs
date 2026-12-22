//! Games from the first command to the winner, on the contract model.

use std::time::Duration;

use serde_json::{json, Value};
use timba_protocol::contracts::{ContractVersion, GameType};
use timba_protocol::Address;
use timba_runtime::solana::rpc::RpcError;
use timba_runtime::Shutdown;

use super::testing::GROUP;
use super::*;
use crate::config::Config;
use crate::games::testing::{table_with, Fate, Table, ONE, SOL, TIMBA};
use crate::games::{self, GameEvent, GameView, Place, Stage};
use crate::store::chats::ChatToken;
use crate::telegram::Ctx;
use crate::wallet::testing::refusal;

/// A private chat of user 8.
const BOB: i64 = 8;
/// How often the wallet sends a transaction that every RPC refuses.
pub(super) const SEND_TRIES: usize = 3;
/// The first message that the bot sends in a test.
pub(super) const FIRST: i64 = 1001;

/// Users 7 and 8 have 1 SOL and 20 TIMBA each.
pub(super) fn table() -> Table {
    table_of(ContractVersion::V0_2_0, |_| ())
}

pub(super) fn table_of(version: ContractVersion, change: impl FnOnce(&mut Config)) -> Table {
    let set_up = |config: &mut Config| {
        config.prices_enabled = false;
        change(config);
    };
    let table = table_with(version, set_up).with_menus();
    for user in [7, 8] {
        table.user(user, SOL, 20 * ONE);
    }
    // Nobody can swap tokens for the fees of a game.
    table.test.http.json("api.jup.ag/swap", 400, json!({ "error": "Failed to get quotes" }));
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

pub(super) fn said(table: &Table, id: i64, user: u64, chat_id: i64, text: &str) -> Ctx {
    table.test.ctx(json!({ "update_id": 1, "message": message(id, user, chat_id, text) }))
}

pub(super) async fn coinflip(ctx: &Ctx) -> anyhow::Result<()> {
    super::coinflip(ctx, ctx.message().unwrap()).await
}

pub(super) async fn giveaway(ctx: &Ctx) -> anyhow::Result<()> {
    super::giveaway(ctx, ctx.message().unwrap()).await
}

/// A press below message `id` of the bot, which replies to message 5.
pub(super) fn pressed(table: &Table, id: i64, user: u64, chat_id: i64, data: &str) -> Ctx {
    let mut menu = message(id, 99, chat_id, "menu");
    menu["reply_to_message"] = message(5, 7, chat_id, "/cf");
    table.test.ctx(json!({ "update_id": 1, "callback_query": {
        "id": "press", "from": person(user), "chat_instance": "1", "data": data, "message": menu,
    }}))
}

/// Everything that chats got, as `method: text`.
pub(super) fn told(table: &Table) -> Vec<String> {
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

pub(super) fn toasts(table: &Table) -> Vec<String> {
    let calls = table.test.tg.calls("answerCallbackQuery");
    calls.iter().map(|call| call["text"].as_str().unwrap_or_default().to_string()).collect()
}

/// The data of the button with this label below the last message with buttons.
pub(super) fn button(table: &Table, label: &str) -> String {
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
pub(super) fn game(table: &Table) -> Address {
    let data = button(table, "Refresh");
    games::parse_address(data.strip_prefix("refresh_").unwrap()).unwrap()
}

/// The RPCs do not answer the methods that contain this text, from now on.
pub(super) fn break_rpc(table: &Table, methods: &'static str) {
    table.test.chain.rpc.on(move |_, method, _| method.contains(methods).then(|| Err(RpcError::http(500, "", None))));
}

pub(super) async fn press_join(table: &Table, user: u64, chat_id: i64, id: i64, game: &Address) {
    join(&pressed(table, id, user, chat_id, "join"), &game.to_base58()).await.unwrap();
    table.idle().await;
}

#[tokio::test(start_paused = true)]
async fn a_command_creates_one_game() {
    for version in [ContractVersion::V0_2_0, ContractVersion::V0_3_0] {
        creates_one_game(&table_of(version, |_| ())).await;
    }
}

async fn creates_one_game(table: &Table) {
    for _ in 0..2 {
        // Telegram can deliver the command again.
        coinflip(&said(table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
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

    giveaway(&said(table, 6, 7, 7, "/ga 5 TIMBA")).await.unwrap();
    table.idle().await;
    let caption = tg.calls("sendVideo")[1]["caption"].as_str().unwrap().to_string();
    assert!(caption.contains("Giveaway") && caption.contains("0/10 players"), "{caption}");
}

#[tokio::test(start_paused = true)]
async fn the_minimum_is_enough_for_a_game() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 1 TIMBA")).await.unwrap();
    table.idle().await;
    assert_eq!((table.payments().len(), table.test.tg.calls("sendVideo").len()), (1, 1));
}

#[tokio::test(start_paused = true)]
async fn a_new_game_changes_its_message_when_it_is_readable() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.unwrap();
    table.idle().await;
    let app = &table.test.app;
    let view = games::view(app, &game(&table)).await.unwrap().unwrap();
    let place = Place { chat_id: GROUP, request: Some(5), placeholder: None };
    let unknown = GameView { stage: Stage::Unknown, ..view };
    let before = told(&table).len();
    super::show(app, &GameEvent::Created { game: unknown, place }).await.unwrap();
    table.idle().await;
    let told = told(&table);
    assert_eq!(told.len(), before + 1);
    assert!(told.last().unwrap().contains("Needs 1 more player to start"), "{told:?}");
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
    let (nobody, _) = refused(5, 7, GROUP, "/cf 5 TIMBA @nobody").await;
    assert!(nobody.starts_with("I don't know who <code>@nobody</code> is."), "{nobody}");
    giveaway(&said(&table, 5, 7, GROUP, "/ga 0")).await.unwrap();
    assert!(told(&table).pop().unwrap().contains("Usage: <code>/ga &lt;amount&gt;"));
    assert!(table.payments().is_empty());

    // Everything looked fine, and then the network refused the game.
    table.test.http.json("/swap/v2/order", 400, json!({ "error": "No routes found" }));
    table.user(9, 10_000, 20 * ONE);
    let in_group = refused(5, 9, GROUP, "/cf 5 TIMBA").await;
    let text = "❌ Failed to create game: insufficient funds. Please add more funds and try again.";
    assert_eq!(in_group, (text.into(), 2));
    table.test.tg.refuse("deleteMessage", 400, "Bad Request: message can't be deleted");
    let (in_private, _) = refused(6, 9, 9, "/cf 5 TIMBA").await;
    assert!(in_private.contains("SOL"), "{in_private}");
    assert_eq!(table.test.tg.calls("deleteMessage").len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_group_learns_only_the_kind_of_a_problem() {
    let told_for = async |table: &Table| {
        coinflip(&said(table, 5, 7, GROUP, "/cf 5 TIMBA")).await.unwrap();
        assert!(table.payments().is_empty());
        table.test.tg.calls("sendMessage").pop().unwrap()["text"].as_str().unwrap().to_string()
    };
    let limited = |change: fn(&mut Config)| table_of(ContractVersion::V0_2_0, change);
    assert_eq!(
        told_for(&limited(|config| config.limits.active_games = 0)).await,
        "❌ You have too many active games. Finish or cancel one and try again."
    );
    assert_eq!(
        told_for(&limited(|config| config.limits.new_games = 0)).await,
        "❌ Too many games are being created. Please try again shortly."
    );
    let without_oracle = table();
    without_oracle.test.http.json("https://oracle.example/health", 503, json!({}));
    assert_eq!(told_for(&without_oracle).await, "❌ Failed to create game. Please try again.");
    let without_token = table();
    without_token.chain().ledger.put_game_token(&TIMBA, ONE, false).unwrap();
    assert_eq!(told_for(&without_token).await, "❌ This token is temporarily disabled for new games.");
}

#[tokio::test(start_paused = true)]
async fn a_menu_needs_a_token_for_games() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf NOPE")).await.unwrap();
    let (token_mint, token_ticker, set_by_telegram_id) = ("x".into(), "<X>".into(), "7".into());
    let chat_token = ChatToken { chat_id: GROUP, token_mint, token_ticker, set_by_telegram_id, set_at: 1 };
    table.test.app.stores.chats.set_default_token(&chat_token).unwrap();
    coinflip(&said(&table, 6, 7, GROUP, "/cf")).await.unwrap();
    let expected = ["Token unavailable. Check its symbol or address.", "❌ Unknown token <code>&lt;X&gt;</code>"];
    assert_eq!(told(&table), expected.map(|text| format!("sendMessage: {text}")));
    table.chain().ledger.put_game_token(&TIMBA, ONE, false).unwrap();
    let refused = coinflip(&said(&table, 7, 7, 7, "/cf")).await.unwrap_err();
    assert_eq!(refused.to_string(), "❌ This token is temporarily disabled for new games.");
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
    let confirm = |amount: &str, is_private: bool| {
        let step = crate::setup::Step::Confirm {
            amount: amount.into(),
            players: 2,
            timeout_seconds: 3_600,
            min_players: 1,
            is_private,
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
    let card = |amount: &str, visibility: &str| {
        format!(
            "<b>Confirm Giveaway</b>\n\nAmount: <b>{amount} TIMBA</b>\nPlayers: <b>2</b>\n\nTimeout: <b>1h</b>\n\
             Visibility: <b>{visibility}</b>\nMin players to start: <b>1/2</b>"
        )
    };
    assert_eq!(
        shown(confirm("0.5", false)).await,
        format!("<b>❌ Amount below current minimum of 1 TIMBA.</b>\n\n{}", card("0.5", "Public"))
    );
    assert_eq!(
        shown(confirm("21", true)).await,
        format!("<b>❌ Not enough TIMBA. Add more TIMBA or try a smaller amount.</b>\n\n{}", card("21", "Private"))
    );
    assert_ne!(button(&table, "🔒 Private"), "noop", "a group can still change the visibility");
    // There is no SOL for the fees, and the wallet does not appear in the group.
    table.test.http.json("/swap/v2/order", 400, json!({ "error": "No routes found" }));
    table.user(7, 10_000, 20 * ONE);
    let refused = shown(confirm("5", true)).await;
    assert!(refused.starts_with("<b>❌ Failed to create game: insufficient funds."), "{refused}");
    table.user(7, SOL, 20 * ONE);
    table.wait(Duration::from_secs(60)).await;
    // The network refuses the game itself. The same menu can try again.
    let failure = json!({ "InstructionError": [0, { "Custom": 1 }] });
    for _ in 0..SEND_TRIES {
        table.test.chain.rpc.push("sendTransaction", Err(refusal(failure.clone(), &[])));
    }
    let refused = shown(confirm("5", true)).await;
    assert!(refused.starts_with("<b>❌ Failed to create game"), "{refused}");
    assert!(table.payments().is_empty() && table.test.app.stores.games.all_creations().unwrap().is_empty());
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
async fn a_join_is_paid_again_only_after_the_earlier_one_can_no_longer_land() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
    table.idle().await;
    let game = game(&table);
    table.chain().fates.push_back(Fate::Lost);
    for press in 1..=2 {
        press_join(&table, 8, GROUP, FIRST + 1, &game).await;
        let answers = [toasts(&table), told(&table)].concat();
        let checked = answers.iter().filter(|text| text.contains("Your join is still confirming on Solana."));
        assert_eq!((checked.count(), table.payments().len()), (press, 2), "{answers:?}");
    }
    table.wait(Duration::from_secs(90)).await;
    press_join(&table, 8, GROUP, FIRST + 1, &game).await;
    assert_eq!(table.payments().len(), 3);
    assert!(told(&table).pop().unwrap().contains("2/3 players"));
}

#[tokio::test(start_paused = true)]
async fn a_second_tap_after_a_join_changes_nothing() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.unwrap();
    table.idle().await;
    let game = game(&table);
    press_join(&table, 8, GROUP, FIRST + 1, &game).await;
    // The game ends in the meantime.
    table.test.app.stores.games.complete_game(&game.to_base58(), "x", 1, None).unwrap();
    let before = told(&table);
    press_join(&table, 8, GROUP, FIRST + 1, &game).await;
    assert_eq!((toasts(&table), told(&table)), (vec!["⏳ Joining…".into(), String::new()], before));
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
async fn a_player_joins_also_when_the_message_does_not_arrive() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
    table.idle().await;
    (0..4).for_each(|_| table.test.tg.refuse("sendVideo", 502, "Bad Gateway"));
    press_join(&table, 8, BOB, 6, &game(&table)).await;
    assert_eq!(table.test.tg.calls("sendVideo").len(), 1 + 4);
    assert_eq!(table.payments().len(), 2);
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
    // Its own chat gets it again when the message is gone.
    table.sql("DELETE FROM game_messages");
    press_join(&table, 8, GROUP, 6, &game).await;
    assert_eq!(table.payments().len(), 2);
    let cards = table.test.tg.calls("sendVideo");
    assert_eq!((cards.len(), &cards[1]["chat_id"]), (2, &json!(GROUP)));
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
    let before = told(&table).len();
    press().await;
    assert_eq!(told(&table).len(), before + 1, "less time is left, also without news");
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

#[tokio::test(start_paused = true)]
async fn the_refresh_button_shows_that_a_game_is_cancelled() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.unwrap();
    table.idle().await;
    let (app, game) = (&table.test.app, game(&table));
    // The first look after a start gives nothing back yet.
    for seconds in [2 * 86_400, 61] {
        table.wait(Duration::from_secs(seconds)).await;
        games::expire(app.clone(), Shutdown::new()).await.unwrap();
        table.idle().await;
    }
    assert!(told(&table).pop().unwrap().contains("Status: Cancelled"), "{:?}", told(&table));
    refresh(&pressed(&table, FIRST + 1, 7, GROUP, "refresh"), &game.to_base58()).await.unwrap();
    assert_eq!(toasts(&table), ["Game cancelled - message updated!"]);
}

#[tokio::test(start_paused = true)]
async fn two_menus_of_one_command_create_one_game() {
    let table = table();
    for _ in 0..2 {
        coinflip(&said(&table, 5, 7, GROUP, "/cf TIMBA")).await.unwrap();
    }
    let step = crate::setup::Step::Confirm {
        amount: "5".into(),
        players: 2,
        timeout_seconds: 3_600,
        min_players: 2,
        is_private: false,
    };
    let data = crate::setup::Press::step(7, timba_protocol::games::GameType::Coinflip, step).data().unwrap();
    table.test.tg.limit("editMessageText", 100);
    for menu in [FIRST, FIRST + 1] {
        setup_press(&pressed(&table, menu, 7, GROUP, &data), &data).await.unwrap();
        table.idle().await;
    }
    assert_eq!((table.payments().len(), table.test.tg.calls("sendVideo").len()), (1, 1));
}

#[tokio::test(start_paused = true)]
async fn a_menu_comes_back_when_nobody_knows_the_balance() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf TIMBA")).await.unwrap();
    for label in ["2.5", "👥 2"] {
        let data = button(&table, label);
        setup_press(&pressed(&table, FIRST, 7, GROUP, &data), &data).await.unwrap();
    }
    break_rpc(&table, "getTokenAccounts");
    table.wait(Duration::from_secs(60)).await;
    let data = button(&table, "Create Game");
    setup_press(&pressed(&table, FIRST, 7, GROUP, &data), &data).await.unwrap();
    let text = told(&table).pop().unwrap();
    let expected = "editMessageText: <b>❌ Game creation was interrupted. Please try again.</b>\n\n<b>Confirm Coinflip";
    assert!(text.starts_with(expected), "{text}");
}

#[tokio::test(start_paused = true)]
async fn buttons_explain_that_a_game_is_not_readable() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.unwrap();
    table.idle().await;
    let (open, unknown) = (game(&table), Address([9; 32]));
    let before = told(&table);
    break_rpc(&table, "");
    press_join(&table, 8, BOB, 6, &unknown).await;
    for address in [open, unknown] {
        refresh(&pressed(&table, FIRST, 7, GROUP, "refresh"), &address.to_base58()).await.unwrap();
    }
    assert_eq!(told(&table), before);
    let unreadable = "The status of this game is not available. Try again in a moment.";
    assert_eq!(toasts(&table), ["Failed to join game. Please try again.", unreadable, unreadable]);
}

#[tokio::test(start_paused = true)]
async fn a_late_player_sees_the_end() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 2")).await.unwrap();
    table.idle().await;
    let (game, stranger) = (game(&table), table.stranger("eve"));
    table.join_outside(&game, &stranger);
    table.chain().settle(&game);
    let results = || told(&table).iter().filter(|text| text.contains("🏆")).count();
    press_join(&table, 8, GROUP, FIRST + 1, &game).await;
    assert_eq!((toasts(&table), results()), (vec!["Game completed - message updated!".into()], 1));
    table.test.tg.limit("editMessageMedia", 100);
    refresh(&pressed(&table, FIRST + 1, 7, GROUP, "refresh"), &game.to_base58()).await.unwrap();
    assert_eq!(toasts(&table).pop().unwrap(), "Failed to update game message");
    assert_eq!(results(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_busy_chat_holds_up_a_game_for_a_minute_at_most() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 2")).await.unwrap();
    table.idle().await;
    let (game, stranger) = (game(&table), table.stranger("eve"));
    table.join_outside(&game, &stranger);
    table.chain().settle(&game);
    for method in ["editMessageMedia", "sendMessage"] {
        table.test.tg.limit(method, 40);
    }
    let winners = || told(&table).iter().filter(|text| text.contains("🏆")).count();
    let start = tokio::time::Instant::now();
    games::refresh(&table.test.app, &game).await.unwrap();
    assert_eq!((start.elapsed().as_secs(), winners()), (40, 1));
    table.wait(Duration::from_secs(40)).await;
    catch_up(table.test.app.clone(), Shutdown::new()).await.unwrap();
    assert_eq!((start.elapsed().as_secs(), winners()), (80, 2), "a later round repeats it");
}

#[tokio::test(start_paused = true)]
async fn a_late_player_learns_that_nobody_knows_the_result_yet() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 2")).await.unwrap();
    table.idle().await;
    let (game, stranger) = (game(&table), table.stranger("eve"));
    table.join_outside(&game, &stranger);
    table.chain().settle(&game);
    break_rpc(&table, "getSignaturesForAddress");
    join(&pressed(&table, FIRST + 1, 8, GROUP, "join"), &game.to_base58()).await.unwrap();
    assert_eq!(toasts(&table), ["This game has already been completed!"]);
}

#[tokio::test(start_paused = true)]
async fn a_game_moves_to_the_supergroup() {
    const HALL: i64 = -200;
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA")).await.unwrap();
    table.idle().await;
    let (game, stranger) = (game(&table), table.stranger("eve"));
    let games = &table.test.app.stores.games;
    games.migrate_chat(GROUP, HALL, 1).unwrap();
    press_join(&table, 9, HALL, 6, &game).await;
    let cards = table.test.tg.calls("sendVideo");
    assert_eq!((cards.len(), &cards[1]["chat_id"]), (2, &json!(HALL)));
    games.migrate_chat(HALL, -300, 1).unwrap();
    table.join_outside(&game, &stranger);
    table.chain().settle(&game);
    press_join(&table, 8, -300, 6, &game).await;
    let result = table.test.tg.calls("sendMessage").pop().unwrap();
    assert!(result["text"].as_str().unwrap().contains("🏆"), "{result}");
    let row = games.game(&game.to_base58()).unwrap().unwrap();
    assert_eq!((&result["chat_id"], row.chat_id), (&json!(-300), Some(-300)));
}

#[tokio::test(start_paused = true)]
async fn a_game_with_sol_holds_wrapped_sol() {
    let table = table();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 0.1 SOL")).await.unwrap();
    table.idle().await;
    assert!(told(&table)[1].contains("• 0.1 WSOL</b>"), "{:?}", told(&table));
    let row = table.test.app.stores.games.game(&game(&table).to_base58()).unwrap().unwrap();
    assert_eq!((row.token_ticker.as_deref(), row.amount), (Some("WSOL"), 100_000_000));
}

const DAY: Duration = Duration::from_secs(24 * 60 * 60);
/// How long a message takes while Telegram is slow.
const SLOW: Duration = Duration::from_secs(600);

/// Six games of user 7, each in a group of its own, a while after the start of the bot.
async fn six_games(table: &Table) -> Vec<Address> {
    table.user(7, SOL, 90 * ONE);
    // Refunds wait for payments from before the start, and the first one asks for the time.
    coinflip(&said(table, 5, 7, 7, "/cf 5 TIMBA 3")).await.unwrap();
    table.wait(DAY + SLOW).await;
    for _ in 0..2 {
        games::expire(table.test.app.clone(), Shutdown::new()).await.unwrap();
        table.idle().await;
        table.wait(SLOW).await;
    }
    let mut found = Vec::new();
    for group in 0..6 {
        coinflip(&said(table, 5, 7, GROUP - group, "/cf 5 TIMBA 3")).await.unwrap();
        table.idle().await;
        found.push(game(table));
    }
    table.test.tg.take_calls();
    found
}

/// The next messages are slow.
fn slow_down(table: &Table) {
    for method in ["editMessageMedia", "editMessageCaption", "editMessageText", "sendMessage", "sendVideo"] {
        (0..100).for_each(|_| table.test.tg.delay(method, SLOW));
    }
}

/// The games that are still on the chain.
fn left(table: &Table, games: &[Address]) -> usize {
    games.iter().filter(|game| table.chain().game(game).is_some()).count()
}

#[tokio::test(start_paused = true)]
async fn no_refund_waits_for_a_chat() {
    let table = table();
    let all = six_games(&table).await;
    table.wait(DAY + SLOW).await;
    slow_down(&table);
    let start = tokio::time::Instant::now();
    games::expire(table.test.app.clone(), Shutdown::new()).await.unwrap();
    assert_eq!(left(&table, &all), 0);
    assert!(start.elapsed() < SLOW);
    table.idle().await;
    assert!(told(&table).len() >= 6, "each chat hears about its game");
}

#[tokio::test(start_paused = true)]
async fn no_refund_waits_for_the_ends_of_other_games() {
    let table = table();
    let all = six_games(&table).await;
    for game in &all[..5] {
        for name in ["ann", "eve"] {
            table.join_outside(game, &table.stranger(name));
        }
        table.chain().settle(game).unwrap();
    }
    table.wait(DAY + SLOW).await;
    slow_down(&table);
    let app = &table.test.app;
    let look = async || tokio::time::timeout(SLOW / 2, games::expire(app.clone(), Shutdown::new())).await;
    look().await.unwrap().unwrap();
    assert_eq!(left(&table, &all[5..]), 0);
    // The next look works while the chats still get the ends of the first one, and repeats none.
    let shown = told(&table);
    look().await.unwrap().unwrap();
    assert_eq!(told(&table), shown);
    table.idle().await;
    let winners = told(&table).into_iter().filter(|text| text.contains("Winner")).count();
    assert_eq!(winners, 5);
}

#[tokio::test(start_paused = true)]
async fn no_creation_waits_for_the_chats_of_other_ones() {
    let table = table();
    let app = &table.test.app;
    for _ in 0..5 {
        let wish = games::NewGame { amount: 1, ..table.wish(GameType::Coinflip) };
        assert!(games::create(app, wish).await.is_err());
    }
    table.chain().fates.push_back(Fate::Late(Duration::from_secs(50)));
    let wish = table.wish(GameType::Coinflip);
    assert!(games::create(app, wish).await.is_err());
    table.sql("UPDATE pending_game_creations SET next_attempt_at = created_at");
    slow_down(&table);
    tokio::time::sleep(SLOW / 10).await;
    games::recover(app.clone()).await.unwrap();
    tokio::time::sleep(SLOW / 10).await;
    assert_eq!(app.stores.games.active_games("7").unwrap().len(), 1);
    table.idle().await;
}
