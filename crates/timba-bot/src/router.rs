//! Decides which handler takes an update. The first match wins, so the order is part of the
//! behavior.

pub mod buttons;
pub mod commands;

use std::time::Duration;

use frankenstein::types::Message;
use timba_runtime::env::js_trim;
use timba_runtime::{error, info, warn};

use self::buttons::Button;
use self::commands::{command, Command};
use crate::error::{user_text, written_text, PromptRefused, Reported, GENERIC_ERROR};
use crate::handlers::{evm, games, help, services, swaps, tips, wallet};
use crate::prompts::{Filling, Prompt, PromptKind};
use crate::store::Keep;
use crate::telegram::{one_button, Ctx, MessageRef, Outgoing};
use crate::wrapped::launch;

const EXPIRED: &str = "⏱️ This action expired. Please open a new menu.";
/// Says nothing about the action, because an earlier press on the same button can have done it.
const SKIPPED: &str =
    "⏱️ The bot was busy, so it skipped this. Check your last messages and your balance before you try again.";
const RETIRED_SETUP: &str = "This setup uses retired buttons. Start a new game with /coinflip or /giveaway.";
const SEND_DIRECTLY: &str = "❌ <b>Please send media directly</b>

Only <b>photos</b>, <b>videos</b>, or <b>GIFs</b> sent directly are accepted.

Files sent as documents are not supported.

Reply to the prompt to try again.";
/// How long a refused reply waits for Telegram, so that an outage does not hold up the prompt.
const REFUSAL_LIMIT: Duration = Duration::from_secs(2);

/// Whose updates run one after another: those of a person, or of the group or channel in whose
/// name a message is. The move of a group belongs to nobody, so it never waits and is never
/// dropped.
///
/// What needs an order beyond that, such as the work on a game, has a line of its own.
pub fn order_key(ctx: &Ctx) -> Option<String> {
    match ctx.message() {
        Some(message) if message.migrate_to_chat_id.is_some() => None,
        Some(Message { sender_chat: Some(chat), .. }) => Some(chat.id.to_string()),
        _ => ctx.user_id().map(|user| user.to_string()),
    }
}

/// Handles one update to its end, including what the user reads when it fails.
pub async fn route(ctx: &Ctx) {
    if let Some((old, new)) = ctx.message().and_then(|message| Some((message.chat.id, message.migrate_to_chat_id?))) {
        // One update moves everything, so the chat never appears twice in between.
        match services::migrate_chat(&ctx.app, old, new, ctx.received_at, Keep::Old) {
            Ok(()) => info!("🔁 Migrated Telegram chat state {old} → {new}"),
            Err(error) => error!("Failed to migrate Telegram chat state {old} → {new}: {error:#}"),
        }
        return;
    }
    if let Some(user) = ctx.from() {
        services::remember_username(ctx, user.id, user.username.as_deref().and_then(handle));
    }
    // A stop does not wait for new work.
    if ctx.is_late() || ctx.app.shutdown.is_triggered() {
        return skip(ctx);
    }
    leave_deposit(ctx);
    if ctx.callback().is_some() {
        press(ctx).await;
    } else if let Some(message) = ctx.message() {
        if let Err(error) = take_message(ctx, message).await {
            explain_message_error(ctx, message, &error).await;
        }
    }
}

/// A username without the `@`, unless nothing is left.
fn handle(username: &str) -> Option<&str> {
    Some(js_trim(username).trim_start_matches('@')).filter(|handle| !handle.is_empty())
}

async fn explain_message_error(ctx: &Ctx, message: &Message, error: &anyhow::Error) {
    error!("Error handling message {} in chat {}: {error:#}", message.message_id, message.chat.id);
    if error.downcast_ref::<Reported>().is_some() {
        return;
    }
    if let Err(error) = ctx.reply_to_sender(user_text(error)).await {
        warn!("Could not tell the user about an error: {error}");
    }
}

/// Drops an update whose turn comes too late: whoever sent a payment again and again meanwhile wants
/// it once. The user reads it, unless the bot had nothing to do or the payment is already there.
fn skip(ctx: &Ctx) {
    let button = ctx.callback_data().and_then(Button::parse);
    let is_wanted = match ctx.message() {
        Some(message) => match first_step(ctx, message) {
            Some(step) => step != Step::TooOld,
            None => evm::expects(ctx, message) || later_step(ctx, message) != Step::Nothing,
        },
        None => button.is_some_and(|button| button != Button::Noop),
    };
    if !is_wanted {
        return;
    }
    let (skipped, is_paid) = (ctx.clone(), wallet::has_payment(ctx, button));
    // A task, because the next update must not wait for Telegram too.
    drop(ctx.app.tasks.spawn("skipped update", async move {
        // One that comes again runs then, so nobody may read before that it was skipped.
        if !skipped.is_confirmed().await {
            return;
        }
        let tell = async {
            match skipped.callback() {
                _ if is_paid => Ok(()),
                Some(_) => skipped.reply_to_press(SKIPPED).await,
                None => skipped.reply_to_sender(SKIPPED).await.map(drop),
            }
        };
        let ((), told) = tokio::join!(skipped.answer(""), tell);
        if let Err(error) = told {
            warn!("Could not say that an update was skipped: {error}");
        }
    }));
}

/// In a private chat, any press or command leaves an open deposit: its prompt for an amount
/// closes, and its status no longer replaces the message where another menu may be now.
fn leave_deposit(ctx: &Ctx) {
    let is_command =
        ctx.message().and_then(|message| message.text.as_deref()).is_some_and(|text| text.starts_with('/'));
    let Some(owner) = ctx.user_id().filter(|_| ctx.is_private() && (is_command || ctx.callback().is_some())) else {
        return;
    };
    ctx.app.prompts.close_where(|prompt| prompt.owner == owner && prompt.kind == PromptKind::DepositUsd);
    if let Some(at) = ctx.at().filter(|_| ctx.callback().is_some()) {
        services::detach_deposit(ctx, owner, at);
    }
}

/// Whether an update waited too long, for example while the bot was down. A message without a
/// date passes, because Telegram hides the date of old ones.
fn is_too_old(ctx: &Ctx) -> bool {
    let (date, limit) = match (ctx.message(), ctx.callback()) {
        (Some(message), _) => (message.date, ctx.app.config.max_message_age),
        // An inline message has no date, so nobody knows how old its button is.
        (_, Some(callback)) if callback.message.is_none() => return callback.inline_message_id.is_some(),
        _ => (ctx.menu_message().map_or(0, |message| message.date), ctx.app.config.max_callback_age),
    };
    let sent_at = Duration::from_secs(date);
    let now = Duration::from_millis(u64::try_from(ctx.received_at).unwrap_or_default());
    date != 0 && now.saturating_sub(sent_at) > limit
}

/// Who takes a message.
#[derive(Debug, Clone, PartialEq)]
enum Step {
    /// The user no longer waits for an answer.
    TooOld,
    DepositAmount(Prompt),
    GameSetup,
    Command(Command),
    WrappedGroup,
    Fill(Prompt),
    /// The prompt waits for someone else.
    NotYours(Prompt),
    Nothing,
}

async fn take_message(ctx: &Ctx, message: &Message) -> anyhow::Result<()> {
    let step = match first_step(ctx, message) {
        Some(step) => step,
        None if evm::message(ctx).await? => return Ok(()),
        None => later_step(ctx, message),
    };
    match step {
        Step::TooOld | Step::Nothing => Ok(()),
        Step::DepositAmount(prompt) => {
            let Some(filling) = ctx.app.prompts.fill(prompt.at) else { return Ok(()) };
            let text = message.text.as_deref().unwrap_or_default();
            if services::deposit_amount(ctx, &prompt, text).await? {
                filling.finish();
            }
            Ok(())
        }
        Step::GameSetup => games::setup_reply(ctx).await,
        Step::Command(command) => run_command(ctx, message, command).await,
        Step::WrappedGroup => launch::group_chosen(ctx).await,
        Step::Fill(prompt) => fill(ctx, message, prompt).await,
        Step::NotYours(prompt) => {
            let text = |menu: &str| {
                let hint = format!("Open the {menu} menu again to continue.");
                Outgoing::html(format!("❌ <b>This prompt is no longer active for you.</b>\n\n{hint}"))
            };
            if message.text.is_some() {
                ctx.reply(text("wallet").keyboard(back_to_wallet())).await?;
            } else {
                debug_assert!(matches!(prompt.kind, PromptKind::ChatSetting(_)));
                ctx.reply_to_sender(text("defaults")).await?;
            }
            Ok(())
        }
    }
}

/// The steps before the EVM bot looks at a message.
fn first_step(ctx: &Ctx, message: &Message) -> Option<Step> {
    if let Some(prompt) = deposit_prompt(ctx, message) {
        return Some(Step::DepositAmount(prompt));
    }
    if is_too_old(ctx) {
        return Some(Step::TooOld);
    }
    games::expects_reply(ctx).then_some(Step::GameSetup)
}

/// The steps after it.
fn later_step(ctx: &Ctx, message: &Message) -> Step {
    let me = ctx.app.tg.me().map(|me| me.username.as_str()).unwrap_or_default();
    if let Some(command) = command(message, me) {
        return Step::Command(command);
    }
    if message.chat_shared.is_some() {
        return Step::WrappedGroup;
    }
    let Some(user) = ctx.user_id() else { return Step::Nothing };
    let prompt = if message.text.is_some() { replied_prompt(ctx, message) } else { media_prompt(ctx, message, user) };
    match prompt {
        Some(prompt) if prompt.owner == user => Step::Fill(prompt),
        Some(prompt) => Step::NotYours(prompt),
        None => Step::Nothing,
    }
}

/// The prompt that this message replies to.
fn replied_prompt(ctx: &Ctx, message: &Message) -> Option<Prompt> {
    let message_id = message.reply_to_message.as_ref()?.message_id;
    ctx.app.prompts.at(MessageRef { chat_id: message.chat.id, message_id })
}

/// The deposit that this message gives an amount for: the one it replies to, or the newest one.
fn deposit_prompt(ctx: &Ctx, message: &Message) -> Option<Prompt> {
    let user = ctx.user_id().filter(|_| ctx.is_private() && message.text.is_some())?;
    let prompt = match message.reply_to_message {
        Some(_) => replied_prompt(ctx, message),
        None => ctx.app.prompts.latest(|prompt| prompt.at.chat_id == message.chat.id && prompt.owner == user),
    };
    prompt.filter(|prompt| prompt.kind == PromptKind::DepositUsd && prompt.owner == user)
}

/// The chat setting that this photo, video or GIF is for. It does not have to be a reply.
fn media_prompt(ctx: &Ctx, message: &Message, user: u64) -> Option<Prompt> {
    let has_media = message.video.is_some() || message.photo.is_some() || message.animation.is_some();
    if !has_media && message.document.is_none() {
        return None;
    }
    let wants_media = |prompt: &Prompt| matches!(prompt.kind, PromptKind::ChatSetting(setting) if setting.is_media());
    match replied_prompt(ctx, message) {
        Some(prompt) if matches!(prompt.kind, PromptKind::ChatSetting(_)) => Some(prompt).filter(wants_media),
        _ => ctx
            .app
            .prompts
            .latest(|prompt| prompt.at.chat_id == message.chat.id && prompt.owner == user && wants_media(prompt)),
    }
}

async fn run_command(ctx: &Ctx, message: &Message, command: Command) -> anyhow::Result<()> {
    match command {
        Command::Balance | Command::Wallet => wallet::open(ctx).await,
        Command::Deposit => services::show_deposit_menu(ctx).await,
        Command::Withdraw => wallet::withdraw(ctx).await,
        Command::Tip => wallet::tip(ctx, message).await,
        Command::Tips => tips::my_tips(ctx).await,
        Command::Coinflip => games::coinflip(ctx, message).await,
        Command::Giveaway => games::giveaway(ctx, message).await,
        Command::Faucet => services::faucet(ctx, message).await,
        Command::Active => games::active(ctx).await,
        Command::Public => games::public(ctx).await,
        Command::Games => games::my_games(ctx).await,
        Command::Leaderboard => games::leaderboard(ctx).await,
        Command::Globalboard => games::globalboard(ctx).await,
        Command::Tipboard => tips::tipboard(ctx).await,
        Command::Settings => services::settings(ctx, message).await,
        Command::Help => help::help(ctx).await,
        Command::WrappedLaunch => launch::start(ctx).await,
        Command::Finance => services::finance(ctx).await,
        Command::Status => services::status(ctx).await,
        Command::Oracle => services::oracle(ctx).await,
    }
}

/// Uses a message as the reply that a prompt waits for.
async fn fill(ctx: &Ctx, message: &Message, prompt: Prompt) -> anyhow::Result<()> {
    let Some(filling) = ctx.app.prompts.fill(prompt.at) else { return Ok(()) };
    let text = message.text.as_deref().map(js_trim);
    // A GIF is also a document, but only a file sent as such has no other kind.
    let is_file = message.document.is_some() && message.animation.is_none();
    if text.is_none() && is_file {
        filling.accept_only_replies();
        ctx.reply_to_sender(Outgoing::html(SEND_DIRECTLY)).await?;
        return Ok(());
    }
    match use_reply(ctx, &prompt, &filling, text.unwrap_or_default()).await {
        Ok(()) => {
            filling.finish();
            Ok(())
        }
        Err(error) => explain_reply_error(ctx, filling, text.is_some(), error).await,
    }
}

async fn explain_reply_error(ctx: &Ctx, filling: Filling, is_text: bool, error: anyhow::Error) -> anyhow::Result<()> {
    if !filling.is_current() {
        info!("A newer action replaced a reply to a prompt: {error:#}");
        return Ok(());
    }
    if let Some(PromptRefused(html)) = error.downcast_ref() {
        filling.accept_only_replies();
        match tokio::time::timeout(REFUSAL_LIMIT, ctx.reply_to_sender(Outgoing::html(html))).await {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => warn!("Could not send a prompt refusal to Telegram: {error}"),
            Err(_) => warn!("Could not send a prompt refusal to Telegram in time"),
        }
        return Ok(());
    }
    filling.finish();
    error!("Error handling a reply to a prompt: {error:#}");
    if is_text {
        ctx.reply(Outgoing::text(GENERIC_ERROR).keyboard(back_to_wallet())).await?;
    } else {
        ctx.reply_to_sender(GENERIC_ERROR).await?;
    }
    Ok(())
}

async fn use_reply(ctx: &Ctx, prompt: &Prompt, filling: &Filling, text: &str) -> anyhow::Result<()> {
    match prompt.kind {
        PromptKind::SendAmount { .. } | PromptKind::SendAddress { .. } | PromptKind::WrapAmount => {
            wallet::fill_prompt(ctx, prompt, filling, text).await
        }
        PromptKind::SwapToken { .. } | PromptKind::SwapAmount { .. } => {
            swaps::fill_prompt(ctx, prompt, filling, text).await
        }
        PromptKind::ChatSetting(setting) => services::change_setting(ctx, setting, prompt, filling).await,
        // Taken before, because it accepts messages that are not replies. In a group nobody can
        // open one.
        PromptKind::DepositUsd => Ok(()),
    }
}

fn back_to_wallet() -> frankenstein::types::InlineKeyboardMarkup {
    one_button("← Back to Wallet", "main_wallet")
}

async fn press(ctx: &Ctx) {
    if let Some(at) = ctx.at() {
        wallet::menu_used(ctx, at);
    }
    let Some(button) = ctx.callback_data().and_then(Button::parse) else {
        // A button of an old version. The answer stops its spinner.
        return ctx.answer("").await;
    };
    if !button.ignores_age() && is_too_old(ctx) {
        return ctx.answer(EXPIRED).await;
    }
    if let Err(error) = run_button(ctx, button).await {
        explain_button_error(ctx, button, &error).await;
    }
}

async fn explain_button_error(ctx: &Ctx, button: Button<'_>, error: &anyhow::Error) {
    error!("Error handling button {button:?}: {error:#}");
    if error.downcast_ref::<Reported>().is_some() {
        return ctx.answer("").await;
    }
    let text = written_text(error).unwrap_or(button.failure());
    ctx.refuse(text).await;
}

async fn run_button(ctx: &Ctx, button: Button<'_>) -> anyhow::Result<()> {
    match button {
        Button::DepositMenu => services::show_deposit_menu(ctx).await,
        // Amounts in sats are never read as dollars, so the user chooses again.
        Button::LightningDeposit | Button::LightningSats => services::show_lightning_deposit(ctx).await,
        Button::SolanaDeposit => services::show_solana_deposit(ctx).await,
        Button::CustomLightningAmount => services::ask_lightning_amount(ctx).await,
        Button::LightningUsd(usd) => services::choose_lightning_amount(ctx, usd).await,
        Button::LightningOrder(action, id) => services::lightning_order(ctx, action, id).await,
        Button::Wallet => wallet::show(ctx, 0).await,
        Button::WalletRefresh => wallet::refresh(ctx).await,
        Button::WalletPage(page) => wallet::show(ctx, page).await,
        Button::WalletSettings => wallet::show_settings(ctx).await,
        Button::Positions => wallet::show_positions(ctx, 0, false).await,
        Button::PositionPage { page, refresh } => wallet::show_positions(ctx, page, refresh).await,
        Button::SendMenu => wallet::show_send_menu(ctx).await,
        Button::WrapMenu => wallet::show_wrap_menu(ctx).await,
        Button::UnwrapMenu => wallet::show_unwrap_menu(ctx).await,
        Button::CustomWrapAmount => wallet::ask_wrap_amount(ctx).await,
        Button::WrapAmount(amount) => wallet::choose_wrap_amount(ctx, amount).await,
        Button::ConfirmUnwrap(id) => wallet::confirm_unwrap(ctx, id).await,
        Button::ConfirmWrap(id) => wallet::confirm_wrap(ctx, id).await,
        Button::SendToken(token) => wallet::choose_send_token(ctx, token).await,
        Button::CancelSend(id) => wallet::cancel_send(ctx, id).await,
        Button::SendAmount(choice) => wallet::choose_send_amount(ctx, choice).await,
        Button::ConfirmSend(id) => wallet::confirm_send(ctx, id).await,
        Button::ExportKey => wallet::warn_about_key(ctx).await,
        Button::ConfirmExportKey => wallet::show_key(ctx).await,
        Button::ChatSettings(choice) => services::settings_press(ctx, choice).await,
        Button::JoinGame(address) => games::join(ctx, address).await,
        Button::RefreshGame(address) => games::refresh(ctx, address).await,
        Button::GameSetup(data) => games::setup_press(ctx, data).await,
        Button::RetiredGameSetup => say(ctx, RETIRED_SETUP).await,
        Button::ActiveListHeader => say(ctx, "Select a join button below to enter a game.").await,
        Button::ActivePage(page) => games::show_active_page(ctx, page).await,
        Button::PublicPage(page) => games::show_public_page(ctx, page).await,
        Button::GamesTab(tab) => games::show_games_tab(ctx, tab).await,
        Button::GamesRefresh(owner) => games::refresh_games(ctx, owner).await,
        Button::TipsTab(tab) => tips::show_tips_tab(ctx, tab).await,
        Button::TipsRefresh(owner) => tips::refresh_tips(ctx, owner).await,
        Button::SwapMenu => swaps::show_menu(ctx).await,
        Button::SwapFrom(from) => swaps::choose_from(ctx, from).await,
        Button::SwapTo { from, to } => swaps::choose_to(ctx, from, to).await,
        Button::SwapAmount { from, to, amount } => swaps::choose_amount(ctx, from, to, amount).await,
        Button::ConfirmSwap(id) => swaps::confirm(ctx, id).await,
        Button::RetrySwap(id) => swaps::retry(ctx, id).await,
        Button::BuyAlertSwap(mint) => swaps::open_from_alert(ctx, mint).await,
        Button::FaucetClaim(id) => services::claim_faucet(ctx, id).await,
        Button::FaucetCancel(id) => services::cancel_faucet(ctx, id).await,
        Button::Finance(period) => services::show_finance(ctx, period).await,
        Button::WrappedPost(id) => launch::post(ctx, id).await,
        Button::WrappedCancel(id) => launch::cancel(ctx, id).await,
        Button::Evm(data) => evm::press(ctx, data).await,
        Button::Noop => say(ctx, "").await,
        Button::Unknown => say(ctx, "Game not found or has expired.").await,
    }
}

async fn say(ctx: &Ctx, text: &str) -> anyhow::Result<()> {
    ctx.answer(text).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, DefaultToken, FINANCE_ADMINS};
    use crate::error::UserError;
    use crate::games::testing::{table_with, Table};
    use crate::prompts::ChatSetting;
    use crate::store::payments::Progress;
    use crate::telegram::LINE_LIMIT;
    use crate::testing::{alice, message, test_app, TestApp, ERROR_SHOWN};
    use serde_json::{json, Value};
    use timba_protocol::address::TOKEN_PROGRAM_ID;
    use timba_protocol::contracts::{ContractVersion, GameType};
    use timba_protocol::Address;
    use timba_runtime::solana::rpc::RpcError;
    use tokio::time::{advance, timeout};

    const PRIVATE: i64 = 7;
    const GROUP: i64 = -100;

    fn at(chat_id: i64, message_id: i32) -> MessageRef {
        MessageRef { chat_id, message_id }
    }

    fn open(test: &TestApp, at: MessageRef, owner: u64, kind: PromptKind) -> Prompt {
        let prompt = Prompt { at, owner, kind };
        test.app.prompts.open(prompt.clone());
        prompt
    }

    /// A message with some fields changed.
    fn with(test: &TestApp, mut message: Value, fields: Value) -> Ctx {
        for (key, field) in fields.as_object().unwrap() {
            message[key] = field.clone();
        }
        test.ctx(json!({ "update_id": 1, "message": message }))
    }

    fn reply(test: &TestApp, text: &str, group: bool, to: i64) -> Ctx {
        with(test, message(6, text, group), json!({ "reply_to_message": message(to, "prompt", group) }))
    }

    fn media(test: &TestApp, fields: Value) -> Ctx {
        let mut message = message(6, "", true);
        message.as_object_mut().unwrap().remove("text");
        with(test, message, fields)
    }

    fn photo() -> Value {
        json!([{ "file_id": "f", "file_unique_id": "u", "width": 1, "height": 1 }])
    }

    fn document() -> Value {
        json!({ "file_id": "f", "file_unique_id": "u" })
    }

    fn animation() -> Value {
        json!({ "file_id": "f", "file_unique_id": "u", "width": 1, "height": 1, "duration": 1 })
    }

    fn step(ctx: &Ctx) -> Step {
        let message = ctx.message().unwrap();
        first_step(ctx, message).unwrap_or_else(|| later_step(ctx, message))
    }

    fn old(message: Value, seconds: i64) -> Value {
        let mut message = message;
        message["date"] = json!(timba_runtime::time::now_secs() as i64 - seconds);
        message
    }

    fn texts(test: &TestApp, method: &str) -> Vec<String> {
        test.tg.calls(method).iter().map(|call| call["text"].as_str().unwrap_or_default().to_string()).collect()
    }

    /// The next change of a chat setting is by an admin, but the database is broken.
    fn break_settings(test: &TestApp) {
        test.tg.answer("getChatMember", Ok(json!({ "ok": true, "result": { "status": "creator" } })));
        let file = rusqlite::Connection::open(test.dir.path().join("chat-settings.sqlite")).unwrap();
        file.execute("DROP TABLE IF EXISTS chat_game_settings", []).unwrap();
    }

    #[tokio::test]
    async fn everyone_has_their_own_line() {
        let test = test_app();
        assert_eq!(order_key(&test.message("hi", true)).as_deref(), Some("7"));
        assert_eq!(order_key(&test.press("join_abc_x", true)).as_deref(), Some("7"));
        let as_channel = json!({ "sender_chat": { "id": -5, "type": "channel", "title": "News" } });
        assert_eq!(order_key(&with(&test, message(6, "hi", true), as_channel)).as_deref(), Some("-5"));
        let moved = json!({ "migrate_to_chat_id": -200 });
        assert_eq!(order_key(&with(&test, message(6, "", true), moved)), None);
    }

    #[test]
    fn a_handle_has_no_sign() {
        assert_eq!((handle(" @ana "), handle("ana")), (Some("ana"), Some("ana")));
        assert_eq!((handle(""), handle(" @ ")), (None, None));
    }

    #[tokio::test]
    async fn an_amount_goes_to_the_deposit_before_anything_else() {
        let test = test_app();
        let deposit = open(&test, at(PRIVATE, 5), 7, PromptKind::DepositUsd);
        assert_eq!(step(&test.message("10", false)), Step::DepositAmount(deposit.clone()));
        assert_eq!(step(&reply(&test, "10", false, 5)), Step::DepositAmount(deposit.clone()));
        assert_eq!(step(&reply(&test, "10", false, 4)), Step::Nothing, "a reply to something else");
        assert_eq!(step(&with(&test, message(6, "", false), json!({ "text": null }))), Step::Nothing, "not a text");
        assert_eq!(step(&test.message("10", true)), Step::Nothing, "another chat");
        let mut picture = message(6, "", false);
        picture.as_object_mut().unwrap().remove("text");
        assert_eq!(step(&with(&test, picture, json!({ "photo": photo() }))), Step::Nothing, "no amount");
        open(&test, at(GROUP, 5), 7, PromptKind::WrapAmount);
        assert_eq!(step(&test.message("10", false)), Step::DepositAmount(deposit.clone()), "a prompt elsewhere");
        let late = with(&test, old(message(6, "10", false), 3600), json!({}));
        assert_eq!(step(&late), Step::DepositAmount(deposit), "however old it is");
        open(&test, at(PRIVATE, 4), 8, PromptKind::DepositUsd);
        assert_eq!(step(&reply(&test, "10", false, 4)), Step::NotYours(test.app.prompts.at(at(PRIVATE, 4)).unwrap()));
        open(&test, at(PRIVATE, 9), 7, PromptKind::WrapAmount);
        assert_eq!(step(&test.message("10", false)), Step::Nothing, "a newer prompt wants a direct reply");
    }

    #[tokio::test]
    async fn old_messages_are_dropped() {
        let test = test_app();
        let age = |seconds| step(&with(&test, old(message(6, "/help", true), seconds), json!({})));
        assert_eq!(age(58), Step::Command(Command::Help));
        assert_eq!(age(62), Step::TooOld);
        let mut edge = with(&test, old(message(6, "/help", true), 0), json!({}));
        let sent_at = edge.message().unwrap().date as i64 * 1000;
        edge.received_at = sent_at + 60_000;
        assert_eq!(step(&edge), Step::Command(Command::Help));
        edge.received_at += 1;
        assert_eq!(step(&edge), Step::TooOld);
        edge.received_at = sent_at - 5_000;
        assert_eq!(step(&edge), Step::Command(Command::Help), "the clocks differ");
        route(&with(&test, old(message(6, "/help", true), 62), json!({}))).await;
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test]
    async fn a_command_wins_over_a_prompt() {
        let test = test_app();
        let prompt = open(&test, at(GROUP, 5), 7, PromptKind::WrapAmount);
        assert_eq!(step(&reply(&test, "/help", true, 5)), Step::Command(Command::Help));
        assert_eq!(step(&reply(&test, "/unknown", true, 5)), Step::Fill(prompt.clone()));
        assert_eq!(step(&reply(&test, "5", true, 5)), Step::Fill(prompt));
        assert_eq!(step(&test.message("5", true)), Step::Nothing);
        assert_eq!(step(&test.message("/help@other_bot", true)), Step::Nothing);
        test.app.tg.identify().await.unwrap();
        assert_eq!(step(&test.message("/help@timba_bot", true)), Step::Command(Command::Help));
        let shared = json!({ "chat_shared": { "request_id": 1, "chat_id": -5 } });
        assert_eq!(step(&media(&test, shared)), Step::WrappedGroup);
    }

    #[tokio::test]
    async fn media_finds_the_setting_it_is_for() {
        let test = test_app();
        let photo = || json!({ "photo": photo() });
        assert_eq!(step(&media(&test, photo())), Step::Nothing);
        let setting = PromptKind::ChatSetting(ChatSetting::CoinflipMedia);
        let prompt = open(&test, at(GROUP, 5), 7, setting.clone());
        assert_eq!(step(&media(&test, photo())), Step::Fill(prompt.clone()));
        assert_eq!(step(&media(&test, json!({ "animation": animation() }))), Step::Fill(prompt.clone()));
        assert_eq!(step(&media(&test, json!({ "video": animation() }))), Step::Fill(prompt.clone()));
        assert_eq!(step(&media(&test, json!({ "document": document() }))), Step::Fill(prompt.clone()));
        assert_eq!(step(&media(&test, json!({ "dice": { "emoji": "🎲", "value": 1 } }))), Step::Nothing);
        let replying =
            |id| media(&test, json!({ "photo": photo()["photo"], "reply_to_message": message(id, "", true) }));
        open(&test, at(GROUP, 4), 7, PromptKind::ChatSetting(ChatSetting::Timeout));
        assert_eq!(step(&replying(4)), Step::Nothing, "a timeout is no photo");
        open(&test, at(GROUP, 3), 7, PromptKind::WrapAmount);
        assert_eq!(step(&replying(3)), Step::Fill(prompt.clone()));
        let other = open(&test, at(GROUP, 2), 8, setting);
        assert_eq!(step(&replying(2)), Step::NotYours(other));
        open(&test, at(-200, 1), 7, PromptKind::ChatSetting(ChatSetting::GiveawayMedia));
        assert_eq!(step(&media(&test, photo())), Step::Fill(prompt), "the newer ones wait for others or elsewhere");
    }

    #[tokio::test]
    async fn a_prompt_answers_only_its_owner() {
        let test = test_app();
        open(&test, at(GROUP, 5), 8, PromptKind::WrapAmount);
        route(&reply(&test, "5", true, 5)).await;
        let sent = test.tg.calls("sendMessage").remove(0);
        assert_eq!(
            sent["text"],
            "❌ <b>This prompt is no longer active for you.</b>\n\nOpen the wallet menu again to continue."
        );
        assert_eq!(
            sent["reply_markup"]["inline_keyboard"][0][0],
            json!({ "text": "← Back to Wallet", "callback_data": "main_wallet" })
        );
        open(&test, at(GROUP, 5), 8, PromptKind::ChatSetting(ChatSetting::CoinflipMedia));
        route(&media(&test, json!({ "photo": photo(), "reply_to_message": message(5, "", true) }))).await;
        let sent = test.tg.calls("sendMessage").remove(1);
        assert!(sent["text"].as_str().unwrap().ends_with("Open the defaults menu again to continue."));
        assert_eq!(sent["ephemeral_message_parameters"]["receiver_user_id"], 7);
    }

    #[tokio::test]
    async fn a_file_is_not_media_but_the_prompt_stays() {
        let test = test_app();
        open(&test, at(GROUP, 5), 7, PromptKind::ChatSetting(ChatSetting::CoinflipMedia));
        route(&media(&test, json!({ "document": document() }))).await;
        assert_eq!(texts(&test, "sendMessage"), [SEND_DIRECTLY]);
        assert!(test.app.prompts.at(at(GROUP, 5)).is_some());
        assert_eq!(step(&media(&test, json!({ "photo": photo() }))), Step::Nothing, "only a direct reply now");
        break_settings(&test);
        route(&media(
            &test,
            json!({
                "animation": animation(), "document": document(), "reply_to_message": message(5, "", true),
            }),
        ))
        .await;
        assert_eq!(texts(&test, "sendMessage")[1], GENERIC_ERROR);
        assert_eq!(test.app.prompts.at(at(GROUP, 5)), None);
    }

    #[tokio::test]
    async fn a_failed_reply_closes_its_prompt() {
        let test = test_app();
        test.chain.rpc.on(|_, method, _| (method == "getBalance").then(|| Err(RpcError::json_rpc(-32000, "down"))));
        for kind in [
            PromptKind::SendAmount { token: "native-sol".into(), decimals: 9 },
            PromptKind::WrapAmount,
            PromptKind::ChatSetting(ChatSetting::Timeout),
        ] {
            break_settings(&test);
            open(&test, at(GROUP, 5), 7, kind);
            route(&reply(&test, "5", true, 5)).await;
            assert_eq!(test.app.prompts.at(at(GROUP, 5)), None);
        }
        assert_eq!(texts(&test, "sendMessage"), [GENERIC_ERROR; 3]);
        open(&test, at(GROUP, 5), 7, PromptKind::DepositUsd);
        route(&reply(&test, "5", true, 5)).await;
        assert_eq!(texts(&test, "sendMessage").len(), 3);
        open(&test, at(GROUP, 5), 7, PromptKind::WrapAmount);
        let busy = test.app.prompts.fill(at(GROUP, 5)).unwrap();
        route(&reply(&test, "5", true, 5)).await;
        assert!(busy.is_current() && texts(&test, "sendMessage").len() == 3, "another reply is in work");
    }

    #[tokio::test]
    async fn leaving_a_deposit_closes_its_prompt() {
        let test = test_app();
        let is_open = || test.app.prompts.at(at(PRIVATE, 5)).is_some();
        let deposit = || open(&test, at(PRIVATE, 5), 7, PromptKind::DepositUsd);
        deposit();
        leave_deposit(&test.message("hi", false));
        leave_deposit(&test.message("/wallet", true));
        leave_deposit(&test.press("noop", true));
        assert!(is_open());
        leave_deposit(&test.message("/anything", false));
        assert!(!is_open());
        deposit();
        leave_deposit(&test.press("noop", false));
        assert!(!is_open());
        open(&test, at(PRIVATE, 5), 8, PromptKind::DepositUsd);
        open(&test, at(PRIVATE, 6), 7, PromptKind::WrapAmount);
        leave_deposit(&test.press("noop", false));
        assert!(is_open() && test.app.prompts.at(at(PRIVATE, 6)).is_some());
    }

    #[tokio::test]
    async fn a_command_that_fails_says_so_to_its_sender() {
        let test = test_app();
        test.chain.rpc.on(|_, method, _| (method == "getBalance").then(|| Err(RpcError::json_rpc(-32000, "down"))));
        let command = test.message("/withdraw 11111111111111111111111111111112 all", true);
        route(&command).await;
        let sent = test.tg.calls("sendMessage").remove(0);
        assert_eq!(sent["text"], GENERIC_ERROR);
        assert_eq!(sent["ephemeral_message_parameters"]["receiver_user_id"], 7);
        (0..2).for_each(|_| test.tg.refuse("sendMessage", 403, "Forbidden"));
        route(&command).await;
        route(&test.message("/help", true)).await;
        route(&test.message("just talking", true)).await;
        assert_eq!(test.tg.calls("sendMessage").len(), 4);
    }

    #[tokio::test]
    async fn a_reported_error_is_not_shown_twice() {
        let test = test_app();
        let reported = || anyhow::anyhow!("no funds").context(Reported);
        let ctx = test.message("/tip 5", true);
        explain_message_error(&ctx, ctx.message().unwrap(), &reported()).await;
        assert!(test.tg.methods().is_empty());
        explain_button_error(&test.press("cmd_swap", true), Button::SwapMenu, &reported()).await;
        assert_eq!(texts(&test, "answerCallbackQuery"), [""], "the spinner still stops");
        let written = UserError::err("Not enough SOL");
        explain_button_error(&test.press("cmd_swap", true), Button::SwapMenu, &written).await;
        assert_eq!(texts(&test, "answerCallbackQuery")[1], "Not enough SOL");
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_reply_can_be_corrected() {
        let test = test_app();
        let refused = || PromptRefused::err("❌ <b>Too much</b>");
        for (n, telegram) in ["works", "refuses", "hangs"].into_iter().enumerate() {
            let prompt = open(&test, at(GROUP, 5), 7, PromptKind::ChatSetting(ChatSetting::CoinflipMedia));
            match telegram {
                "refuses" => (0..2).for_each(|_| test.tg.refuse("sendMessage", 403, "Forbidden")),
                "hangs" => test.tg.hang("sendMessage"),
                _ => {}
            }
            let filling = test.app.prompts.fill(prompt.at).unwrap();
            let started = tokio::time::Instant::now();
            explain_reply_error(&test.message("5", true), filling, true, refused()).await.unwrap();
            assert_eq!(texts(&test, "sendMessage").last().unwrap(), "❌ <b>Too much</b>", "{n}");
            assert!(started.elapsed() <= REFUSAL_LIMIT);
            assert!(test.app.prompts.at(prompt.at).is_some(), "the prompt stays open when Telegram {telegram}");
            assert_eq!(step(&media(&test, json!({ "photo": photo() }))), Step::Nothing, "only a direct reply now");
        }
    }

    #[tokio::test]
    async fn an_error_of_a_replaced_prompt_is_not_shown() {
        let test = test_app();
        let prompt = open(&test, at(GROUP, 5), 7, PromptKind::WrapAmount);
        let filling = test.app.prompts.fill(prompt.at).unwrap();
        open(&test, at(GROUP, 5), 7, PromptKind::WrapAmount);
        explain_reply_error(&test.message("5", true), filling, true, anyhow::anyhow!("late")).await.unwrap();
        assert!(test.tg.methods().is_empty());
        assert!(test.app.prompts.at(prompt.at).is_some(), "the new prompt stays open");
    }

    /// Handles an update again whose turn comes too late, and returns what the user reads.
    async fn come_late(test: &TestApp, ctx: &Ctx) -> Vec<String> {
        test.tg.take_calls();
        route(ctx).await;
        assert!(test.app.tasks.wait_idle(Duration::from_secs(1)).await);
        let toasts = texts(test, "answerCallbackQuery");
        assert!(toasts.iter().all(String::is_empty), "{toasts:?}");
        assert_eq!(test.tg.methods().len(), toasts.len() + texts(test, "sendMessage").len());
        texts(test, "sendMessage")
    }

    #[tokio::test(start_paused = true)]
    async fn an_update_waits_in_line_for_a_limited_time() {
        let test = test_app();
        let ctx = test.message("/unknown", true);
        let prompt = open(&test, at(GROUP, 5), 7, PromptKind::WrapAmount);
        let deposit = open(&test, at(PRIVATE, 5), 7, PromptKind::DepositUsd);
        let (help, moved) = (test.message("/help", true), media(&test, json!({ "migrate_to_chat_id": -200 })));
        let press = |data: &str| test.press(data, false);
        let done: Vec<_> = [
            test.message("/tip 5", false),
            reply(&test, "5", true, 5),
            test.message("10", false),
            press("main_wallet"),
            press("confirm_swap_x"),
        ]
        .into();
        let ignored: Vec<_> = [
            test.message("hi", true),
            ctx,
            with(&test, old(message(6, "/tip 5", true), 62), json!({})),
            press("noop"),
            press("from an old version"),
            test.ctx(json!({ "update_id": 2, "poll_answer": {
                "poll_id": "1", "option_ids": [], "option_persistent_ids": [],
            }})),
        ]
        .into();
        advance(LINE_LIMIT).await;
        assert!(come_late(&test, &help).await[0].contains("/coinflip"), "it is still in time");
        advance(Duration::from_millis(1)).await;
        for ctx in done.iter().chain([&help]) {
            assert_eq!(come_late(&test, ctx).await, [SKIPPED], "{:?}", ctx.update);
        }
        let last = test.tg.calls("sendMessage").pop().unwrap();
        assert_eq!(last["ephemeral_message_parameters"]["receiver_user_id"], 7, "a group does not see it");
        for ctx in &ignored {
            assert_eq!(come_late(&test, ctx).await, Vec::<String>::new(), "{:?}", ctx.update);
        }
        assert_eq!((test.app.prompts.at(prompt.at), test.app.prompts.at(deposit.at)), (Some(prompt), Some(deposit)));

        test.app.stores.chats.update_game_settings(GROUP, 1, |_| ()).unwrap();
        route(&moved).await;
        assert!(test.app.stores.chats.game_settings(-200).unwrap().is_some(), "the move of a group is never late");
    }

    #[tokio::test(start_paused = true)]
    async fn nobody_waits_for_the_text_about_a_late_update() {
        let test = test_app();
        let late = [test.message("/help", false), test.press("main_wallet", true)];
        advance(LINE_LIMIT * 2).await;
        test.tg.delay("sendMessage", Duration::from_secs(9));
        test.tg.refuse("sendMessage", 403, "Forbidden: bot was blocked by the user");
        for ctx in &late {
            assert!(timeout(Duration::from_secs(1), route(ctx)).await.is_ok());
        }
        assert!(test.app.tasks.wait_idle(Duration::from_secs(10)).await);
        assert_eq!(texts(&test, "sendMessage"), [SKIPPED, SKIPPED]);
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_stop_an_update_does_nothing_and_its_user_reads_it() {
        let test = test_app();
        let (help, press) = (test.message("/help", true), test.press("main_wallet", false));
        let moved = media(&test, json!({ "migrate_to_chat_id": -200 }));
        test.app.stores.chats.update_game_settings(GROUP, 1, |_| ()).unwrap();
        test.app.shutdown.trigger();
        assert_eq!(come_late(&test, &help).await, [SKIPPED]);
        assert_eq!(come_late(&test, &press).await, [SKIPPED]);
        assert_eq!(texts(&test, "answerCallbackQuery"), [""], "the spinner of the button ends");
        route(&moved).await;
        assert!(test.app.stores.chats.game_settings(-200).unwrap().is_some(), "a group moves only once");
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_that_exists_speaks_for_itself() {
        let test = test_app();
        let payments = &test.app.stores.payments;
        for action in ["approval:paid", "command:7:5", "command:-100:5"] {
            payments.claim(action, &Progress::default(), timba_runtime::time::now_ms()).unwrap();
        }
        payments.finish("command:7:5").unwrap();
        let made = [
            test.press("confirm_send_paid", false),
            test.press("confirm_wrap_paid", false),
            test.press("confirm_unwrap_paid", false),
            test.message("/tip 5", false),
        ];
        let others = [
            test.press("confirm_send_other", false),
            test.press("cancel_send_paid", false),
            test.press("confirm_swap_paid", false),
            // It has a name, but nobody signed it before a stop.
            test.message("/tip 5", true),
        ];
        advance(LINE_LIMIT + Duration::from_millis(1)).await;
        for ctx in &made {
            assert_eq!(come_late(&test, ctx).await, Vec::<String>::new(), "{:?}", ctx.update);
            assert_eq!(test.tg.methods().len(), usize::from(ctx.callback().is_some()), "only the spinner ends");
        }
        for ctx in &others {
            assert_eq!(come_late(&test, ctx).await, [SKIPPED], "{:?}", ctx.update);
        }
    }

    #[tokio::test]
    async fn an_update_without_a_sender_or_a_message_is_nothing() {
        let test = test_app();
        let chat = json!({ "id": -5, "type": "supergroup" });
        let message = json!({ "message_id": 5, "date": timba_runtime::time::now_secs(), "chat": chat, "text": "hi" });
        route(&test.ctx(json!({ "update_id": 1, "message": message }))).await;
        let vote = json!({ "poll_id": "1", "option_ids": [], "option_persistent_ids": [] });
        route(&test.ctx(json!({ "update_id": 2, "poll_answer": vote }))).await;
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test]
    async fn a_group_that_became_a_supergroup_gets_no_answer() {
        let test = test_app();
        route(&media(&test, json!({ "migrate_to_chat_id": -200 }))).await;
        test.sql("games.sqlite", "DROP TABLE game_messages");
        route(&media(&test, json!({ "migrate_to_chat_id": -200 }))).await;
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test]
    async fn every_press_gets_an_answer() {
        let test = test_app();
        test.chain.rpc.on(|_, _, _| Some(Err(RpcError::json_rpc(-32000, "down"))));
        for (data, answer) in [
            ("noop", ""),
            ("from an old version", ""),
            ("other_abc", "Game not found or has expired."),
            ("confirm_game_x", RETIRED_SETUP),
            ("active_list:noop", "Select a join button below to enter a game."),
            ("cmd_swap", GENERIC_ERROR),
            ("finance:7d", ""),
            ("buy_alert_x", "This token isn't available to buy here."),
        ] {
            route(&test.press(data, true)).await;
            assert_eq!(texts(&test, "answerCallbackQuery").pop().as_deref(), Some(answer), "{data}");
        }
        assert_eq!(test.tg.methods().len(), 8);
    }

    #[tokio::test]
    async fn an_old_button_has_expired() {
        let test = test_app();
        let press = |data: &str, date: i64| {
            let mut message = message(5, "menu", true);
            message["date"] = json!(date);
            json!({ "id": "cb1", "from": alice(), "chat_instance": "1", "data": data, "message": message })
        };
        let now = timba_runtime::time::now_secs() as i64;
        for (press, answer) in [
            (press("noop", now - 86_390), ""),
            (press("noop", now - 86_410), EXPIRED),
            (press("noop", 0), ""),
            (press("cmd_wrap", now - 86_410), "🔧 Select wrap amount"),
            (press("evm:r:7ffpUMSAxLQE3qXDW6LwlvxnMIu4B1UuKBqlUkdKMQ4", now - 86_410), ""),
            (
                json!({ "id": "cb1", "from": alice(), "chat_instance": "1", "data": "noop", "inline_message_id": "i" }),
                EXPIRED,
            ),
            (json!({ "id": "cb1", "from": alice(), "chat_instance": "1", "data": "noop" }), ""),
        ] {
            route(&test.ctx(json!({ "update_id": 1, "callback_query": press }))).await;
            assert_eq!(texts(&test, "answerCallbackQuery").pop().as_deref(), Some(answer), "{press}");
        }
    }

    /// What Telegram gets because of an update.
    async fn answer(test: &TestApp, ctx: Ctx) -> String {
        test.tg.take_calls();
        route(&ctx).await;
        test.tg.take_calls().iter().map(|(method, params)| format!("{method} {params}\n")).collect()
    }

    /// The bot with a chain and an oracle, where user 7 is an admin.
    fn full_app() -> Table {
        let table = table_with(ContractVersion::V0_2_0, |config| config.admins = [7].into()).with_menus();
        table.user(7, 1_000_000_000, 90_000_000);
        table
    }

    #[tokio::test(start_paused = true)]
    async fn every_command_has_its_page() {
        let Table { test, .. } = &full_app();
        for (text, page) in [
            ("/wallet", "Solana address"),
            ("/deposit", "Choose a deposit method."),
            ("/withdraw", "Usage: /withdraw"),
            ("/tip", "Usage: Reply to a user's message or use /tip"),
            ("/coinflip", "<b>Create Coinflip</b>"),
            ("/giveaway", "<b>Create Giveaway</b>"),
            ("/faucet", "Usage: <code>/faucet"),
            ("/active", "You don't have any active games."),
            ("/public", "No active public games found."),
            ("/games", "You don't have any recent games."),
            ("/leaderboard", "Leaderboard is only available in group chats."),
            ("/globalboard", "<b>Global Leaderboard</b>"),
            ("/tips", "You don't have any recent tips."),
            ("/tipboard", "Tipboard is only available in group chats."),
            ("/settings", "Default tokens can only be set in groups or channels."),
            ("/help", "<b>🎲 How to use the bot</b>"),
            ("/wrappedlaunch", "Choose a group where this bot is already a member."),
            ("/status", "<b>Bot status</b>"),
            ("/oracle", "<b>Fees and game limits</b>"),
        ] {
            let answer = answer(test, test.message(text, false)).await;
            assert!(answer.contains(page), "{text}: {answer}");
        }
    }

    /// The names of other tokens are in the tests of the texts.
    #[tokio::test(start_paused = true)]
    async fn a_token_can_have_the_name_error() {
        let mint = Address([77; 32]);
        let set_up = |config: &mut Config| {
            config.default_token = DefaultToken { mint: mint.to_base58(), ticker: "ERROR".into() };
        };
        let withdraw = format!("/withdraw {} 100", Address([9; 32]));
        for (before, text, shown) in [
            ("", "/cf 1", "Prize pool: 1 ERROR\\n"),
            ("", "/cf 100", "❌ Not enough ERROR. Add more ERROR or"),
            ("", "/ga 1", "• 1 ERROR</b>"),
            ("/cf 1", "/active", "Coinflip (1/2) • ERROR"),
            ("/cf 1", "/public", "Coinflip (1/2) • ERROR"),
            ("/cf 1", "/public error", "Active Public Games (1) • ERROR"),
            ("", "/public error", "No active public games match ERROR."),
            ("", "/faucet 1 2", "Collect 1 ERROR"),
            ("", "/faucet 100 2", "❌ Not enough ERROR. The faucet needs"),
            ("", "/settings", "🪙 Token: ERROR\\n"),
            ("", &withdraw, "❌ Not enough ERROR. Deposit more"),
        ] {
            let table = table_with(ContractVersion::V0_2_0, set_up).with_menus();
            table.mint(mint, &table.user(7, 1_000_000_000, 0), 90_000_000);
            let test = &table.test;
            let in_group = !text.starts_with("/withdraw");
            route(&test.message(before, in_group)).await;
            let answer = answer(test, test.message(text, in_group)).await;
            assert!(answer.contains(&shown.replace("ERROR", ERROR_SHOWN)), "{text}: {answer}");
            assert!(!answer.contains(crate::error::GENERIC_ERROR) && !answer.contains("ERROR"), "{text}: {answer}");
            let file = rusqlite::Connection::open(test.dir.path().join("games.sqlite")).unwrap();
            let sql = "SELECT count(*) FROM games WHERE token_ticker != 'ERROR'";
            let changed: u32 = file.query_row(sql, [], |row| row.get(0)).unwrap();
            assert_eq!(changed, 0, "{text}: the database has the name of the token");
        }
    }

    /// The buttons of the wallet, of deposits, of swaps and of Wrapped are pressed in the tests of
    /// those menus.
    #[tokio::test(start_paused = true)]
    async fn every_button_has_its_answer() {
        let table = full_app();
        let test = &table.test;
        let game = table.play(table.wish(GameType::Coinflip)).await;
        route(&test.message("/faucet 1 TIMBA 2", true)).await;
        test.tg.answer("getChatMember", Ok(json!({ "ok": true, "result": { "status": "creator" } })));
        for (data, expected) in [
            (format!("join_{game}").as_str(), "You already joined this game."),
            (&format!("refresh_{game}"), "Game status refreshed!"),
            ("wallet_settings", "⚙️ Settings\\n\\nChoose an option:"),
            ("cancel_game_setup_7", "Game creation cancelled."),
            ("active_page:0", "<b>Active games (1)</b>"),
            ("public_page:0", "<b>Active Public Games (1)</b>"),
            ("games_tab:lost:0:7", "[Lost (0)]"),
            ("games_refresh:7", "Refreshed!"),
            ("tips_tab:sent:0:7", "[Sent (0)]"),
            ("tips_refresh:7", "Refreshed!"),
            ("faucet:claim:1", "This faucet button is no longer valid."),
            ("faucet:cancel:1", "Faucet cancelled."),
            ("chat_defaults_token", "Send the SPL token ticker or mint you want to set as the chat default."),
        ] {
            let answer = answer(test, test.press(data, true)).await;
            assert!(answer.contains(expected), "{data}: {answer}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_wallet_has_pages_and_can_be_read_again() {
        let test = test_app();
        let owner = test.app.wallet.address(7).unwrap();
        (1..=9).for_each(|mint| test.chain.hold(&owner, &TOKEN_PROGRAM_ID, &Address([mint; 32]), 5_000_000, 6));
        test.chain.fund(&owner, 1_000_000_000);
        let next = answer(&test, test.press("main_wallet", false)).await;
        assert!(next.contains("wallet_page_1") && next.contains("SOL: <code>1</code>"), "{next}");
        let previous = answer(&test, test.press("wallet_page_1", false)).await;
        assert!(previous.contains("wallet_page_0") && !previous.contains("wallet_page_1"), "{previous}");
        test.chain.fund(&owner, 2_000_000_000);
        for (data, balance) in [("main_wallet", 1), ("wallet_refresh", 2)] {
            let answer = answer(&test, test.press(data, false)).await;
            assert!(answer.contains(&format!("SOL: <code>{balance}</code>")), "{data}: {answer}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_owner_of_the_bot_sees_its_finances() {
        let owner = FINANCE_ADMINS[0];
        let person = json!({ "id": owner, "is_bot": false, "first_name": "Owner" });
        let sent = |text: &str| {
            let mut message = message(5, text, false);
            (message["chat"]["id"], message["from"]) = (json!(owner), person.clone());
            message
        };
        let press = json!({
            "id": "cb1", "from": person, "chat_instance": "1", "data": "finance:7d", "message": sent("report"),
        });
        for (update, expected) in [
            (json!({ "update_id": 1, "message": sent("/finance") }), "Building the finance report."),
            (json!({ "update_id": 1, "callback_query": press }), "Refreshing finance report…"),
        ] {
            let test = test_app();
            let answer = answer(&test, test.ctx(update)).await;
            assert!(answer.contains(expected), "{answer}");
        }
    }

    #[tokio::test]
    async fn messages_reach_the_part_that_waits_for_them() {
        let test = test_app();
        let take = |ctx: Ctx| async move { take_message(&ctx, ctx.message().unwrap()).await };
        open(&test, at(PRIVATE, 5), 7, PromptKind::DepositUsd);
        let answer = answer(&test, test.message("10", false)).await;
        assert!(answer.contains("Lightning deposits are temporarily unavailable."), "{answer}");
        assert!(test.app.prompts.at(at(PRIVATE, 5)).is_none(), "the prompt has done its work");
        open(&test, at(PRIVATE, 5), 7, PromptKind::DepositUsd);
        let busy = test.app.prompts.fill(at(PRIVATE, 5));
        take(test.message("10", false)).await.unwrap();
        assert!(test.app.prompts.at(at(PRIVATE, 5)).is_some(), "another reply is in work");
        drop(busy);
        let shared = json!({ "chat_shared": { "request_id": 1, "chat_id": -5 } });
        take(media(&test, shared)).await.unwrap();
        take(with(&test, old(message(6, "/tip", true), 3600), json!({}))).await.unwrap();
    }
}
