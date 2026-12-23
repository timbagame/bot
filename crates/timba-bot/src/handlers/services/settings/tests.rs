use std::time::Duration;

use serde_json::{json, Value};
use timba_protocol::Address;
use timba_runtime::solana::token::TOKEN_PROGRAM_ID;

use super::*;
use crate::error::PromptRefused;
use crate::prompts::Filling;
use crate::testing::{message, section, test_app, test_app_with, TestApp, ERROR_SHOWN};
use crate::wallet::testing::{mint_data, OWN_RPC};

const GROUP: i64 = -100;
const AT: MessageRef = MessageRef { chat_id: GROUP, message_id: 5 };
const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

fn member(test: &TestApp, status: &str) {
    test.tg.answer("getChatMember", Ok(json!({ "ok": true, "result": { "status": status } })));
}

async fn press(test: &TestApp, choice: &str) {
    member(test, "administrator");
    settings_press(&test.press(choice, true), choice).await.unwrap();
}

fn texts(test: &TestApp, method: &str) -> Vec<String> {
    test.tg.calls(method).iter().map(|call| call["text"].as_str().unwrap_or_default().to_string()).collect()
}

fn games(test: &TestApp) -> GameSettings {
    test.app.stores.chats.game_settings(GROUP).unwrap().unwrap_or_default()
}

fn alerts(test: &TestApp) -> BuyAlerts {
    test.app.stores.chats.buy_alerts(GROUP).unwrap().unwrap_or_default()
}

/// What a step of the walk stores without a button.
fn store(test: &TestApp, set: &Value) {
    let text = |value: &Value| value.as_str().map(str::to_string);
    let number = |value: &Value| value.as_u64().map(|number| number as u32);
    let chats = &test.app.stores.chats;
    let (new, new_alerts) = (&set["games"], &set["alerts"]);
    let change = |games: &mut GameSettings| {
        games.coinflip_max_players = number(&new["coinflip_max_players"]);
        games.giveaway_max_players = number(&new["giveaway_max_players"]);
        games.timeout_seconds = new["timeout_seconds"].as_i64();
        games.coinflip_video_id = text(&new["coinflip_video_id"]);
        games.giveaway_video_id = text(&new["giveaway_video_id"]);
        games.join_notifications_per_minute = number(&new["join_notifications_per_minute"]);
    };
    chats.update_game_settings(GROUP, 1, change).unwrap();
    let change = |alerts: &mut BuyAlerts| {
        alerts.enabled = new_alerts["enabled"] == true;
        alerts.token_mint = text(&new_alerts["token_mint"]);
        alerts.token_ticker = text(&new_alerts["token_ticker"]);
        alerts.min_sol_lamports = new_alerts["min_sol_lamports"].as_u64();
        alerts.media_file_id = text(&new_alerts["media_file_id"]);
    };
    chats.update_buy_alerts(GROUP, 1, change).unwrap();
    if let Some([mint, ticker]) = set["token"].as_array().map(Vec::as_slice) {
        let (token_mint, token_ticker) = (text(mint).unwrap(), text(ticker).unwrap());
        let set_by_telegram_id = "7".into();
        chats
            .set_default_token(&ChatToken { chat_id: GROUP, token_mint, token_ticker, set_by_telegram_id, set_at: 1 })
            .unwrap();
    }
    let file = rusqlite::Connection::open(test.dir.path().join("games.sqlite")).unwrap();
    file.execute("DELETE FROM player_mappings", []).unwrap();
    test.app.stores.games.save_player("wallet", "7", set["setter"].as_str()).unwrap();
}

#[tokio::test]
async fn every_button_shows_what_the_typescript_bot_shows() {
    let test = test_app();
    for step in section(include_str!("../../../../fixtures/settings/settings.json"), "steps") {
        if let Some(set) = step.get("set") {
            store(&test, set);
        }
        let choice = step["choice"].as_str().unwrap();
        press(&test, choice).await;
        let shown = test.tg.calls("editMessageText").pop().unwrap();
        let rows = shown["reply_markup"]["inline_keyboard"].as_array().unwrap();
        let button = |button: &Value| json!([button["text"], button["callback_data"]]);
        let buttons: Vec<Vec<_>> =
            rows.iter().map(|row| row.as_array().unwrap().iter().map(button).collect()).collect();
        assert_eq!(shown["text"], step["shown"]["text"], "{choice}");
        assert_eq!(json!(buttons), step["shown"]["buttons"], "{choice}");
        assert_eq!(texts(&test, "answerCallbackQuery").pop().unwrap(), step["toast"], "{choice}");
    }
}

#[tokio::test]
async fn only_an_admin_changes_settings() {
    let test = test_app();
    for status in ["member", "left", "administrator", "creator"] {
        member(&test, status);
        settings_press(&test.press("", true), "set_public_game_feed_on").await.unwrap();
        let is_allowed = matches!(status, "administrator" | "creator");
        assert_eq!(games(&test).global_public_game_feed.is_some(), is_allowed, "{status}");
        test.app.stores.chats.update_game_settings(GROUP, 1, |games| *games = GameSettings::default()).unwrap();
    }
    test.tg.refuse("getChatMember", 400, "Bad Request: user not found");
    settings_press(&test.press("", true), "set_public_game_feed_on").await.unwrap();
    assert_eq!(games(&test), GameSettings::default());
    let refused = "Only admins can change chat defaults";
    let public = "Global public game feed enabled";
    assert_eq!(texts(&test, "answerCallbackQuery"), [refused, refused, public, public, refused]);
    assert_eq!(test.tg.calls("getChatMember")[0], json!({ "chat_id": GROUP, "user_id": 7 }));
    settings_press(&test.press("", false), "set_public_game_feed_on").await.unwrap();
    assert_eq!(test.tg.calls("getChatMember").len(), 5, "a private chat has no admins");
    assert_eq!(texts(&test, "answerCallbackQuery")[5], refused);
}

#[tokio::test]
async fn a_change_remembers_who_made_it() {
    let test = test_app();
    press(&test, "set_join_rate_5").await;
    press(&test, "set_buy_alerts_on").await;
    assert_eq!(games(&test).set_by_telegram_id.as_deref(), Some("7"));
    assert_eq!(alerts(&test).set_by_telegram_id.as_deref(), Some("7"));
}

#[tokio::test]
async fn a_prompt_lasts_until_its_message_shows_something_else() {
    let test = test_app();
    let kind = || test.app.prompts.at(AT).map(|prompt| (prompt.owner, prompt.kind));
    for (choice, setting) in [
        ("token", ChatSetting::Token),
        ("timeout", ChatSetting::Timeout),
        ("coinflip", ChatSetting::CoinflipPlayers),
        ("giveaway", ChatSetting::GiveawayPlayers),
        ("set_video_coinflip", ChatSetting::CoinflipMedia),
        ("set_video_giveaway", ChatSetting::GiveawayMedia),
        ("set_video_buy_alerts", ChatSetting::BuyAlertMedia),
        ("set_buy_alerts_min_custom", ChatSetting::BuyAlertMinimum),
        ("set_join_rate_custom", ChatSetting::JoinRate),
    ] {
        press(&test, choice).await;
        assert_eq!(kind(), Some((7, PromptKind::ChatSetting(setting))), "{choice}");
    }
    press(&test, "cancel").await;
    assert_eq!(kind(), None);
}

async fn settings(ctx: &Ctx) -> anyhow::Result<()> {
    super::settings(ctx, ctx.message().unwrap()).await
}

#[tokio::test]
async fn a_token_and_an_admin_can_have_the_name_error() {
    let test = test_app();
    test.app.stores.games.save_player("wallet", "7", Some("ERROR")).unwrap();
    let token = ChatToken {
        chat_id: GROUP,
        token_mint: USDC.into(),
        token_ticker: "ERROR".into(),
        set_by_telegram_id: "7".into(),
        set_at: 1,
    };
    test.app.stores.chats.set_default_token(&token).unwrap();
    settings(&test.message("/settings", true)).await.unwrap();
    let sent = &texts(&test, "sendMessage")[0];
    assert!(sent.contains(&format!("🪙 Token: {ERROR_SHOWN} (set by @{ERROR_SHOWN})\n")), "{sent}");
    member(&test, "creator");
    press(&test, "buy_alerts").await;
    let shown = texts(&test, "editMessageText").pop().unwrap();
    assert!(shown.contains(&format!("\nToken: {ERROR_SHOWN} (chat default)\n")), "{shown}");
}

#[tokio::test]
async fn the_command_shows_the_settings_or_chooses_the_token() {
    let test = test_app();
    let run = |text: &str| {
        let ctx = test.message(text, !text.ends_with("private"));
        async move { settings(&ctx).await.unwrap() }
    };
    run("/settings private").await;
    run("/settings").await;
    member(&test, "member");
    run("/settings USDC").await;
    let sent = texts(&test, "sendMessage");
    assert_eq!(sent[0], "🚫 Default tokens can only be set in groups or channels.");
    assert!(sent[1].starts_with("<b>⚙️ Chat settings</b>") && sent.len() == 2, "{sent:?}");

    member(&test, "creator");
    run("/settings usdc").await;
    let token = test.app.stores.chats.default_token(GROUP).unwrap().unwrap();
    let stored = (token.token_mint.as_str(), token.token_ticker.as_str(), token.set_by_telegram_id.as_str());
    assert_eq!(stored, (USDC, "USDC", "7"));
    member(&test, "creator");
    run("/settings NOPE").await;
    member(&test, "creator");
    run("/settings ").await;
    let sent = test.tg.calls("sendMessage");
    assert_eq!(
        sent[2]["text"],
        format!(
            "✅ Default token set to USDC\n🏷️ Token mint: <code>{USDC}</code>\n\n\
            All games and transactions will now use USDC by default unless specified otherwise."
        )
    );
    assert!(sent[3]["text"].as_str().unwrap().starts_with("❌ Token \"NOPE\" not found."));
    assert_eq!(sent[4]["text"], "Please provide a token ticker.");
    let only_sender = |call: &Value| call.get("ephemeral_message_parameters").is_some();
    assert_eq!(sent.iter().map(only_sender).collect::<Vec<_>>(), [false, false, false, true, true]);

    member(&test, "creator");
    run("/settings CLEAR").await;
    assert_eq!(test.app.stores.chats.default_token(GROUP).unwrap(), None);
    assert_eq!(texts(&test, "sendMessage")[5], "✅ Default token cleared for this chat. Using bot default token now.");
}

fn open(test: &TestApp, setting: ChatSetting) -> (Prompt, Filling) {
    let prompt = Prompt { at: AT, owner: 7, kind: PromptKind::ChatSetting(setting) };
    test.app.prompts.open(prompt.clone());
    let filling = test.app.prompts.fill(AT).unwrap();
    (prompt, filling)
}

fn reply(test: &TestApp, fields: Value) -> Ctx {
    let mut reply = message(6, "", true);
    for (key, field) in fields.as_object().unwrap() {
        reply[key] = field.clone();
    }
    test.ctx(json!({ "update_id": 1, "message": reply }))
}

/// Sends a reply to a prompt for this setting.
async fn change(test: &TestApp, setting: ChatSetting, fields: Value) -> anyhow::Result<()> {
    member(test, "administrator");
    let (prompt, filling) = open(test, setting);
    change_setting(&reply(test, fields), setting, &prompt, &filling).await
}

#[tokio::test]
async fn a_reply_changes_one_setting() {
    let test = test_app();
    for (setting, text, done) in [
        (ChatSetting::Timeout, "600", "✅ Default game timeout set to 10m."),
        (ChatSetting::Timeout, "1", "✅ Default game timeout set to 5m."),
        (ChatSetting::CoinflipPlayers, " 4 ", "✅ Default coinflip players set to 4."),
        (ChatSetting::GiveawayPlayers, "1000", "✅ Default giveaway players set to 100."),
        (ChatSetting::JoinRate, "30", "✅ Rate limit set to 30/min"),
        (ChatSetting::BuyAlertMinimum, "0.25", "✅ Min buy set to 0.25 SOL"),
        (ChatSetting::Token, "USDC", "✅ Default token set to USDC"),
    ] {
        let sent = test.tg.calls("sendMessage").len();
        change(&test, setting, json!({ "text": text })).await.unwrap();
        let messages = texts(&test, "sendMessage").split_off(sent);
        assert!(messages[0].starts_with(done), "{messages:?}");
        assert!(messages[1].starts_with("<b>⚙️ Chat settings</b>") && messages.len() == 2, "{messages:?}");
    }
    let stored = games(&test);
    assert_eq!((stored.timeout_seconds, stored.join_notifications_per_minute), (Some(300), Some(30)));
    assert_eq!((stored.coinflip_max_players, stored.giveaway_max_players), (Some(4), Some(100)));
    assert_eq!(alerts(&test).min_sol_lamports, Some(250_000_000));
    assert_eq!(test.app.stores.chats.default_token(GROUP).unwrap().unwrap().token_mint, USDC);

    for (setting, text, done) in [
        (ChatSetting::Timeout, "clear", "✅ Reset timeout to bot default."),
        (ChatSetting::CoinflipPlayers, "Remove", "✅ Reset to bot default."),
        (ChatSetting::GiveawayPlayers, "clear", "✅ Reset to bot default."),
        (ChatSetting::JoinRate, "0", "✅ Rate limit set to disabled"),
        (ChatSetting::BuyAlertMinimum, "off", "✅ Min buy set to Off"),
        (ChatSetting::Token, "clear", "✅ Default token cleared for this chat. Using bot default token now."),
    ] {
        let sent = test.tg.calls("sendMessage").len();
        change(&test, setting, json!({ "text": text })).await.unwrap();
        assert_eq!(texts(&test, "sendMessage")[sent], done);
    }
    let by = Some("7".to_string());
    let only = GameSettings { join_notifications_per_minute: Some(0), set_by_telegram_id: by, ..Default::default() };
    assert_eq!(games(&test), only);
    assert_eq!(alerts(&test).min_sol_lamports, None);
    assert_eq!(test.app.stores.chats.default_token(GROUP).unwrap(), None);
}

#[tokio::test]
async fn a_reply_without_a_valid_value_changes_nothing() {
    let test = test_app();
    for (setting, text, reason) in [
        (ChatSetting::Timeout, "soon", "❌ Please enter a valid number of seconds."),
        (ChatSetting::CoinflipPlayers, "4x", "❌ Invalid number. Please enter a value between 2-100."),
        (ChatSetting::GiveawayPlayers, "", "❌ Invalid number. Please enter a value between 1-100."),
        (ChatSetting::JoinRate, "31", "❌ Invalid rate. Please enter a number between 0 and 30."),
        (ChatSetting::JoinRate, "-1", "❌ Invalid rate. Please enter a number between 0 and 30."),
        (
            ChatSetting::BuyAlertMinimum,
            "0.0001",
            "❌ Invalid amount. Enter a number between 0.001 and 10000 SOL, or 0 / off.",
        ),
        (ChatSetting::Token, "NOPE", "❌ Token \"NOPE\" not found."),
        (ChatSetting::CoinflipMedia, "not a file", "❌ Invalid file ID. Please send a valid Telegram file ID."),
        (ChatSetting::CoinflipMedia, "", "❌ Invalid file ID. Please send a valid Telegram file ID."),
        (ChatSetting::BuyAlertMedia, "AgAD_-9", "❌ Telegram could not preview this video."),
    ] {
        let error = change(&test, setting, json!({ "text": text })).await.unwrap_err();
        let PromptRefused(html) = error.downcast().unwrap();
        assert!(html.starts_with(reason), "{html}");
        assert!(html.ends_with("\n\nReply to the prompt to try again."), "{html}");
    }
    assert_eq!((games(&test), alerts(&test)), (GameSettings::default(), BuyAlerts::default()));
    assert!(texts(&test, "sendMessage").is_empty());
}

#[tokio::test]
async fn a_reply_needs_an_admin() {
    let test = test_app();
    let (prompt, filling) = open(&test, ChatSetting::Timeout);
    member(&test, "member");
    let ctx = reply(&test, json!({ "text": "600" }));
    change_setting(&ctx, ChatSetting::Timeout, &prompt, &filling).await.unwrap();
    let sent = test.tg.calls("sendMessage").remove(0);
    assert_eq!(sent["text"], "🔒 Only group administrators can update chat defaults.");
    assert_eq!(sent["ephemeral_message_parameters"]["receiver_user_id"], 7);
    change_setting(&test.press("", true), ChatSetting::Timeout, &prompt, &filling).await.unwrap();
    // Another screen replaced the prompt while Telegram looked for the admins.
    test.app.prompts.close(AT);
    member(&test, "administrator");
    change_setting(&ctx, ChatSetting::Timeout, &prompt, &filling).await.unwrap();
    assert_eq!((games(&test), test.tg.calls("sendMessage").len()), (GameSettings::default(), 1));
}

fn file(id: &str) -> Value {
    json!({ "file_id": id, "file_unique_id": "u", "width": 1, "height": 1, "duration": 1 })
}

#[tokio::test]
async fn media_is_stored_with_its_kind() {
    let test = test_app();
    let photo = json!({ "photo": [file("small"), file("large")] });
    let animation = json!({ "animation": file("gif"), "document": { "file_id": "doc", "file_unique_id": "u" } });
    let game = |game: &str, label: &str| format!("✅ Default {game} {label} set. New games will use this {label}.");
    for (setting, fields, done) in [
        (ChatSetting::CoinflipMedia, photo.clone(), game("coinflip", "image")),
        (ChatSetting::GiveawayMedia, animation, game("giveaway", "GIF")),
        (ChatSetting::BuyAlertMedia, json!({ "video": file("video") }), "✅ Buy alert video set.".into()),
    ] {
        change(&test, setting, fields).await.unwrap();
        let sent = texts(&test, "sendMessage");
        assert_eq!(sent[sent.len() - 2], done);
        assert!(sent[sent.len() - 1].starts_with("<b>⚙️ Chat settings</b>"));
    }
    let stored = games(&test);
    assert_eq!(stored.coinflip_video_id.as_deref(), Some("large"));
    assert_eq!(stored.giveaway_video_id.as_deref(), Some("gif"));
    let kinds = (stored.coinflip_media_type, stored.giveaway_media_type, alerts(&test).media_type);
    assert_eq!(kinds, (Some(MediaType::Photo), Some(MediaType::Animation), Some(MediaType::Video)));
    assert_eq!(alerts(&test).media_file_id.as_deref(), Some("video"));

    for (setting, done) in [
        (ChatSetting::CoinflipMedia, "✅ Reset to bot default."),
        (ChatSetting::BuyAlertMedia, "✅ Buy alert media cleared."),
    ] {
        change(&test, setting, json!({ "text": "clear" })).await.unwrap();
        let sent = texts(&test, "sendMessage");
        assert_eq!(sent[sent.len() - 2], done);
    }
    assert_eq!((games(&test).coinflip_video_id, games(&test).coinflip_media_type), (None, None));
    assert_eq!((alerts(&test).media_file_id, alerts(&test).media_type), (None, None));
}

fn preview(test: &TestApp) {
    let sent = json!({ "message_id": 9, "date": 1, "chat": { "id": GROUP, "type": "supergroup" }, "video": file("v") });
    test.tg.answer("sendVideo", Ok(json!({ "ok": true, "result": sent })));
}

#[tokio::test(start_paused = true)]
async fn a_file_id_is_shown_before_it_is_stored() {
    let test = test_app();
    preview(&test);
    change(&test, ChatSetting::GiveawayMedia, json!({ "text": "AgAD_-9" })).await.unwrap();
    assert_eq!(games(&test).giveaway_video_id.as_deref(), Some("AgAD_-9"));
    assert_eq!(games(&test).giveaway_media_type, Some(MediaType::Video));
    let shown = test.tg.calls("sendVideo").remove(0);
    assert_eq!((&shown["video"], &shown["disable_notification"]), (&json!("AgAD_-9"), &json!(true)));
    assert_eq!(shown["caption"], "Video preview for this setting.");
    test.tg.hang("sendVideo");
    let start = tokio::time::Instant::now();
    change(&test, ChatSetting::GiveawayMedia, json!({ "text": "other" })).await.unwrap_err();
    assert_eq!(start.elapsed(), Duration::from_secs(5));
    assert_eq!(games(&test).giveaway_video_id.as_deref(), Some("AgAD_-9"));
}

#[tokio::test(start_paused = true)]
async fn newer_media_replaces_a_reply_in_work() {
    let test = test_app();
    let ctx = reply(&test, json!({ "text": "slow" }));
    for busy in [true, false] {
        member(&test, "administrator");
        let (prompt, filling) = open(&test, ChatSetting::CoinflipMedia);
        if busy {
            test.tg.limit("sendVideo", 1);
        } else {
            test.tg.delay("sendVideo", Duration::from_secs(1));
            preview(&test);
        }
        let slow = change_setting(&ctx, ChatSetting::CoinflipMedia, &prompt, &filling);
        let newer = async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let chat = Chat { ctx: &ctx, id: GROUP, user: 7 };
            chat.set_media(ChatSetting::CoinflipMedia, Some(NO_MEDIA.into()), None, None).unwrap();
        };
        let (slow, ()) = tokio::join!(slow, newer);
        assert!(slow.is_err() && !filling.is_current(), "the router drops this error, because the prompt is closed");
        assert_eq!(games(&test).coinflip_video_id.as_deref(), Some(NO_MEDIA));
    }
    assert_eq!(test.tg.calls("sendVideo").len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_reply_to_a_closed_prompt_does_nothing_more() {
    let test = test_app();
    let mint = Address([9; 32]);
    test.chain.set_account(&mint, &TOKEN_PROGRAM_ID, 1, &mint_data(6));
    let close = async || {
        tokio::time::sleep(Duration::from_millis(500)).await;
        test.app.prompts.close(AT);
    };
    let token = || test.app.stores.chats.default_token(GROUP).unwrap().map(|token| token.token_mint);
    let named = json!({ "text": mint.to_base58() });
    test.chain.rpc.delay(OWN_RPC, Duration::from_secs(1));
    let (changed, ()) = tokio::join!(change(&test, ChatSetting::Token, named.clone()), close());
    changed.unwrap();
    assert_eq!((token(), test.tg.methods()), (None, vec!["getChatMember".to_string()]));

    test.chain.rpc.delay(OWN_RPC, Duration::ZERO);
    test.tg.delay("sendMessage", Duration::from_secs(1));
    let video = json!({ "video": file("video") });
    let (changed, ()) = tokio::join!(change(&test, ChatSetting::BuyAlertMedia, video), close());
    changed.unwrap();
    assert_eq!(texts(&test, "sendMessage"), ["✅ Buy alert video set."], "without the menu");
    change(&test, ChatSetting::Token, named).await.unwrap();
    assert_eq!(token(), Some(mint.to_base58()));
}

#[tokio::test(start_paused = true)]
async fn news_about_media_do_not_wait_for_long() {
    let test = test_app();
    test.tg.hang("sendMessage");
    let start = tokio::time::Instant::now();
    change(&test, ChatSetting::BuyAlertMedia, json!({ "video": file("video") })).await.unwrap();
    assert_eq!(start.elapsed(), Duration::from_secs(2));
    (0..2).for_each(|_| test.tg.refuse("sendMessage", 403, "Forbidden"));
    change(&test, ChatSetting::BuyAlertMedia, json!({ "video": file("video") })).await.unwrap();
    assert_eq!(alerts(&test).media_file_id.as_deref(), Some("video"));
}

#[tokio::test]
async fn the_joins_of_other_groups_can_be_heard_and_hidden() {
    let test = test_app();
    for (choice, label, offered) in [
        ("set_join_external_on", "🔕 Hide other groups", "set_join_external_off"),
        ("set_join_external_off", "🔔 Show other groups", "set_join_external_on"),
    ] {
        press(&test, choice).await;
        press(&test, "join_notifications").await;
        let menu = test.tg.calls("editMessageText").pop().unwrap();
        let button = json!({ "text": label, "callback_data": format!("chat_defaults_{offered}") });
        assert_eq!(menu["reply_markup"]["inline_keyboard"][0][0], button);
    }
}

#[tokio::test]
async fn a_press_without_a_message_changes_no_chat() {
    let test = test_app();
    let press = json!({
        "id": "cb1", "from": crate::testing::alice(), "chat_instance": "1", "inline_message_id": "5", "data": "x",
    });
    let ctx = test.ctx(json!({ "update_id": 1, "callback_query": press }));
    settings_press(&ctx, "set_join_external_on").await.unwrap();
    assert!(test.tg.methods().is_empty());
}

#[tokio::test]
async fn a_bot_with_an_evm_chain_offers_it() {
    let test = test_app_with(|config| config.evm_file = Some("/evm.json".into()));
    settings(&test.message("/settings", true)).await.unwrap();
    let menu = test.tg.calls("sendMessage").remove(0);
    let last = menu["reply_markup"]["inline_keyboard"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last, json!([{ "text": "⛓️ Network", "callback_data": "game_network" }]));
}
