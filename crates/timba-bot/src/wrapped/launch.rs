//! `/wrappedlaunch`: a bot admin announces Timba Wrapped in one group, once.
//!
//! The admin picks the group, sees the post, and confirms it.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use frankenstein::types::{
    InlineKeyboardButton, InlineKeyboardMarkup, KeyboardButton, KeyboardButtonRequestChat, ReplyKeyboardMarkup,
    ReplyMarkup,
};
use serde_json::{json, Map, Value};
use timba_runtime::warn;
use tokio::time::Instant;

use crate::handlers::services;
use crate::telegram::api::Upload;
use crate::telegram::{harmless, Ctx, Outgoing, TgError};

const STEP_TIME: Duration = Duration::from_secs(300);
const PHOTO: &[u8] = include_bytes!("../../assets/wrapped-2026.png");
const CAPTION: &str = "<b>Timba Wrapped 2026</b>\n\n\
    Who in this chat played the most coinflips this year?\n\n\
    <i>Make your pick before anyone posts a card.</i>\n\n\
    Open your Wrapped, reveal your title and drop your card below. Let’s see who called it.";

/// What each admin does now.
#[derive(Default)]
pub struct State(Mutex<HashMap<u64, Step>>);

#[derive(Debug, Clone, PartialEq)]
struct Step {
    /// Names the keyboard or the buttons of this step, so that older ones do nothing.
    key: i32,
    started: Instant,
    group: Option<Group>,
}

#[derive(Debug, Clone, PartialEq)]
struct Group {
    id: i64,
    title: String,
}

impl Step {
    /// The keys are positive numbers of 32 bits because Telegram allows no others for a keyboard.
    fn new(group: Option<Group>) -> Self {
        Self { key: rand::random_range(1..i32::MAX), started: Instant::now(), group }
    }

    fn is_current(&self) -> bool {
        self.started.elapsed() < STEP_TIME
    }
}

impl State {
    fn steps(&self) -> MutexGuard<'_, HashMap<u64, Step>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn is_at(&self, admin: u64, step: &Step) -> bool {
        self.steps().get(&admin) == Some(step)
    }
}

/// `/wrappedlaunch`: asks for the group.
pub async fn start(ctx: &Ctx) -> anyhow::Result<()> {
    let Some(admin) = admin(ctx) else { return Ok(()) };
    let step = Step::new(None);
    ctx.app.states.wrapped.steps().insert(admin, step.clone());
    let request =
        KeyboardButtonRequestChat::builder().request_id(step.key).chat_is_channel(false).bot_is_member(true).build();
    let choose = KeyboardButton::builder().text("Choose group").request_chat(request).build();
    let keyboard =
        ReplyKeyboardMarkup::builder().keyboard(vec![vec![choose]]).resize_keyboard(true).one_time_keyboard(true);
    let question = "Choose a group where this bot is already a member. You’ll see a preview before anything is posted.";
    ctx.reply(Outgoing::text(question).markup(ReplyMarkup::ReplyKeyboardMarkup(keyboard.build()))).await?;
    Ok(())
}

/// The admin chose the group: shows the post and asks to confirm it.
pub async fn group_chosen(ctx: &Ctx) -> anyhow::Result<()> {
    let shared = ctx.message().and_then(|message| message.chat_shared.as_deref());
    let (Some(admin), Some(shared)) = (admin(ctx), shared) else { return Ok(()) };
    let state = &ctx.app.states.wrapped;
    let step = state.steps().get(&admin).filter(|step| step.group.is_none() && step.key == shared.request_id).cloned();
    let Some(step) = step.filter(Step::is_current) else {
        ctx.reply("Selection expired. Send /wrappedlaunch again.").await?;
        return Ok(());
    };
    let group = match find_group(ctx, shared.chat_id).await {
        Ok(Some(group)) => group,
        Ok(None) => {
            ctx.reply("The configured destination is not a group.").await?;
            return Ok(());
        }
        Err(error) => {
            warn!("Could not read the group for the Wrapped post: {error}");
            ctx.reply("Cannot access that group. Check bot membership and send /wrappedlaunch again.").await?;
            return Ok(());
        }
    };
    if !state.is_at(admin, &step) {
        return Ok(());
    }
    ctx.reply(announcement(ctx)).await?;
    if !state.is_at(admin, &step) || !step.is_current() {
        return Ok(());
    }
    let question = format!(
        "Publish once to {} ({})? No private invitations will be sent. This preview expires in 5 minutes.",
        harmless(&group.title),
        group.id
    );
    let next = Step::new(Some(group));
    let button = |text: &str, action: &str| {
        let data = format!("wrapped:{action}:{}", next.key);
        InlineKeyboardButton::builder().text(text).callback_data(data).build()
    };
    let buttons = vec![vec![button("Publish to group", "post"), button("Cancel", "cancel")]];
    let buttons = InlineKeyboardMarkup::builder().inline_keyboard(buttons).build();
    state.steps().insert(admin, next.clone());
    if let Err(error) = ctx.reply(Outgoing::text(question).keyboard(buttons)).await {
        state.steps().retain(|_, step| *step != next);
        return Err(error.into());
    }
    Ok(())
}

/// The admin confirmed the post.
pub async fn post(ctx: &Ctx, key: &str) -> anyhow::Result<()> {
    let Some((step, group)) = confirmed(ctx, key).await else { return Ok(()) };
    let found = find_group(ctx, group.id).await;
    if !matches!(&found, Ok(Some(found)) if *found == group) || !step.is_current() {
        ctx.show("Destination or permissions changed. Nothing was posted.".into()).await?;
        return Ok(());
    }
    // Reserved before the request: after a lost answer nobody knows whether the group has the post,
    // so it is never sent again.
    let is_reserved = services::reserve_wrapped_post(&ctx.app, group.id)?;
    publish(ctx, &group, is_reserved).await
}

/// Sends the post to a group that is reserved for this one, and tells the admin what happened.
async fn publish(ctx: &Ctx, group: &Group, is_reserved: bool) -> anyhow::Result<()> {
    if !is_reserved {
        ctx.show("Already submitted. Check the group before taking any action.".into()).await?;
        return Ok(());
    }
    let result = match ctx.app.tg.while_wanted(|| true).send(group.id, announcement(ctx)).await {
        Ok(_) => format!("Published to {}. No private invitations were sent.", harmless(&group.title)),
        Err(error) => {
            warn!("Could not confirm the Wrapped post: {error}");
            "Could not confirm delivery. Check the group. Automatic retries are disabled.".into()
        }
    };
    ctx.show(result.into()).await?;
    Ok(())
}

pub async fn cancel(ctx: &Ctx, key: &str) -> anyhow::Result<()> {
    if confirmed(ctx, key).await.is_some() {
        ctx.show("Canceled. Nothing was posted.".into()).await?;
    }
    Ok(())
}

/// Ends the step that these buttons belong to, so that only one press counts, and answers it.
async fn confirmed(ctx: &Ctx, key: &str) -> Option<(Step, Group)> {
    let step = admin(ctx).and_then(|admin| {
        let mut steps = ctx.app.states.wrapped.steps();
        let is_this = steps.get(&admin).is_some_and(|step| step.is_current() && step.key.to_string() == key);
        if is_this {
            steps.remove(&admin)
        } else {
            None
        }
    });
    let confirmed = step.and_then(|step| step.group.clone().map(|group| (step, group)));
    let answer = if confirmed.is_some() { "" } else { "Unavailable or expired. Open /wrappedlaunch again." };
    ctx.answer(answer).await;
    confirmed
}

/// The bot admin who writes in their private chat.
fn admin(ctx: &Ctx) -> Option<u64> {
    ctx.user_id().filter(|id| ctx.is_private() && ctx.app.config.admins.contains(id))
}

/// The group with this ID, or `None` for another kind of chat.
async fn find_group(ctx: &Ctx, id: i64) -> Result<Option<Group>, TgError> {
    let fields = Map::from_iter([("chat_id".to_string(), json!(id))]);
    let chat = ctx.app.tg.call_raw("getChat", fields, None).await?;
    let text = |key: &str| chat.get(key).and_then(Value::as_str).unwrap_or_default();
    let is_group = chat.get("id") == Some(&json!(id)) && matches!(text("type"), "group" | "supergroup");
    Ok(is_group.then(|| Group { id, title: text("title").to_string() }))
}

fn announcement(ctx: &Ctx) -> Outgoing {
    let username = ctx.app.tg.me().map(|me| me.username.as_str()).unwrap_or_default();
    let url = format!("https://t.me/{username}/wrapped?startapp=wrapped_2026");
    let open = InlineKeyboardButton::builder().text("Open my Wrapped").url(url).build();
    Outgoing::html(CAPTION)
        .photo_file(Upload { name: "wrapped-2026.png".into(), bytes: PHOTO.to_vec() })
        .keyboard(InlineKeyboardMarkup::builder().inline_keyboard(vec![vec![open]]).build())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::router::route;
    use crate::testing::{message, test_app, test_app_with, TestApp, ERROR_SHOWN};
    use tokio::time::advance;

    const EXPIRED: &str = "Selection expired. Send /wrappedlaunch again.";
    const UNAVAILABLE: &str = "Unavailable or expired. Open /wrappedlaunch again.";

    /// Alice, user 7, is a bot admin.
    async fn admin_app() -> TestApp {
        let test = test_app_with(|config| config.admins = [7].into());
        test.app.tg.identify().await.unwrap();
        test
    }

    fn chat(test: &TestApp, kind: &str, title: &str) {
        test.tg.answer("getChat", Ok(json!({ "ok": true, "result": { "id": -555, "type": kind, "title": title } })));
    }

    fn texts(test: &TestApp, method: &str) -> Vec<String> {
        test.tg.calls(method).iter().map(|call| call["text"].as_str().unwrap_or_default().to_string()).collect()
    }

    fn shared(test: &TestApp, request: &Value, group: i64) -> Ctx {
        let mut update = message(6, "", false);
        update["chat_shared"] = json!({ "request_id": request, "chat_id": group });
        test.ctx(json!({ "update_id": 2, "message": update }))
    }

    /// Sends the command and returns the ID of its keyboard.
    async fn started(test: &TestApp) -> Value {
        route(&test.message("/wrappedlaunch", false)).await;
        let sent = test.tg.calls("sendMessage").pop().unwrap();
        sent["reply_markup"]["keyboard"][0][0]["request_chat"]["request_id"].clone()
    }

    /// Chooses the group and returns the key of the buttons.
    async fn previewed(test: &TestApp) -> String {
        let request = started(test).await;
        chat(test, "supergroup", "Test");
        route(&shared(test, &request, -555)).await;
        let sent = test.tg.calls("sendMessage").pop().unwrap();
        let data = sent["reply_markup"]["inline_keyboard"][0][0]["callback_data"].as_str().unwrap().to_string();
        data.strip_prefix("wrapped:post:").unwrap().to_string()
    }

    /// Presses the button of a key.
    async fn tap(test: &TestApp, action: &str, key: &str) {
        route(&test.press(&format!("wrapped:{action}:{key}"), false)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn an_admin_chooses_a_group_and_sees_the_post() {
        let test = admin_app().await;
        let key = previewed(&test).await;
        let sent = test.tg.calls("sendMessage");
        let request: i32 =
            sent[0]["reply_markup"]["keyboard"][0][0]["request_chat"]["request_id"].as_i64().unwrap() as i32;
        assert!(request > 0);
        assert_eq!(
            sent[0]["reply_markup"],
            json!({
                "keyboard": [[{ "text": "Choose group", "request_chat": {
                    "request_id": request, "chat_is_channel": false, "bot_is_member": true,
                }}]],
                "resize_keyboard": true, "one_time_keyboard": true,
            })
        );
        assert_eq!(
            texts(&test, "sendMessage"),
            [
                "Choose a group where this bot is already a member. You’ll see a preview before anything is posted.",
                "Publish once to Test (-555)? No private invitations will be sent. This preview expires in 5 minutes.",
            ]
        );
        assert_eq!(
            sent[1]["reply_markup"],
            json!({ "inline_keyboard": [[
                { "text": "Publish to group", "callback_data": format!("wrapped:post:{key}") },
                { "text": "Cancel", "callback_data": format!("wrapped:cancel:{key}") },
            ]]})
        );
        let photo = test.tg.calls("sendPhoto").pop().unwrap();
        assert_eq!(
            (&photo["chat_id"], &photo["caption"], &photo["parse_mode"]),
            (&json!(7), &json!(CAPTION), &json!("HTML"))
        );
        let open = json!({ "text": "Open my Wrapped", "url": "https://t.me/timba_bot/wrapped?startapp=wrapped_2026" });
        assert_eq!(photo["reply_markup"], json!({ "inline_keyboard": [[open]] }));
        assert_eq!(test.tg.uploads.lock().unwrap()[0].1.bytes[..4], *b"\x89PNG");
    }

    #[tokio::test(start_paused = true)]
    async fn a_group_can_have_the_name_error() {
        let test = admin_app().await;
        let request = started(&test).await;
        for _ in 0..2 {
            chat(&test, "supergroup", "ERROR");
        }
        route(&shared(&test, &request, -555)).await;
        let sent = test.tg.calls("sendMessage").pop().unwrap();
        assert!(
            sent["text"].as_str().unwrap().starts_with(&format!("Publish once to {ERROR_SHOWN} (-555)?")),
            "{sent}"
        );
        let data = sent["reply_markup"]["inline_keyboard"][0][0]["callback_data"].as_str().unwrap().to_string();
        route(&test.press(&data, false)).await;
        let published = format!("Published to {ERROR_SHOWN}. No private invitations were sent.");
        let told: Vec<String> =
            ["sendMessage", "editMessageText"].iter().flat_map(|method| texts(&test, method)).collect();
        assert!(told.contains(&published), "{told:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn only_admins_in_their_private_chat_can_start() {
        let test = admin_app().await;
        start(&test.message("/wrappedlaunch", true)).await.unwrap();
        group_chosen(&test.message("no chat", false)).await.unwrap();
        let other = test_app();
        start(&other.message("/wrappedlaunch", false)).await.unwrap();
        group_chosen(&shared(&other, &json!(1), -555)).await.unwrap();
        assert!(test.tg.calls("sendMessage").is_empty() && other.tg.methods().is_empty());
        tap(&other, "post", "1").await;
        assert_eq!(texts(&other, "answerCallbackQuery"), [UNAVAILABLE]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_choice_belongs_to_the_last_keyboard_for_five_minutes() {
        let test = admin_app().await;
        let old = started(&test).await;
        let new = started(&test).await;
        group_chosen(&shared(&test, &old, -555)).await.unwrap();
        advance(STEP_TIME).await;
        group_chosen(&shared(&test, &new, -555)).await.unwrap();
        assert_eq!(texts(&test, "sendMessage")[2..], [EXPIRED, EXPIRED]);
        // The buttons end the keyboard before them.
        previewed(&test).await;
        let request =
            test.tg.calls("sendMessage")[4]["reply_markup"]["keyboard"][0][0]["request_chat"]["request_id"].clone();
        group_chosen(&shared(&test, &request, -555)).await.unwrap();
        assert_eq!(texts(&test, "sendMessage").last().unwrap(), EXPIRED);
        assert!(test.tg.calls("getChat").len() == 1);
    }

    #[tokio::test(start_paused = true)]
    async fn the_destination_must_be_a_group_that_the_bot_can_read() {
        let test = admin_app().await;
        let request = started(&test).await;
        test.tg.refuse("getChat", 400, "Bad Request: chat not found");
        chat(&test, "channel", "Test");
        for _ in 0..2 {
            group_chosen(&shared(&test, &request, -555)).await.unwrap();
        }
        chat(&test, "group", "Test");
        group_chosen(&shared(&test, &request, -556)).await.unwrap();
        assert_eq!(
            texts(&test, "sendMessage")[1..],
            [
                "Cannot access that group. Check bot membership and send /wrappedlaunch again.",
                "The configured destination is not a group.",
                "The configured destination is not a group.",
            ]
        );
        assert!(test.tg.calls("sendPhoto").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_newer_command_during_the_preview_ends_the_choice() {
        for (method, previews) in [("getChat", 0), ("sendPhoto", 2)] {
            let test = admin_app().await;
            let request = started(&test).await;
            test.tg.limit(method, 5);
            chat(&test, "group", "Test");
            let choice = shared(&test, &request, -555);
            let (chosen, _) = tokio::join!(group_chosen(&choice), started(&test));
            chosen.unwrap();
            assert_eq!(test.tg.calls("sendPhoto").len(), previews);
            assert_eq!(texts(&test, "sendMessage").len(), 2, "no question after the second keyboard");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_preview_that_takes_too_long_ends_the_choice() {
        let test = admin_app().await;
        let request = started(&test).await;
        advance(STEP_TIME - Duration::from_secs(1)).await;
        test.tg.limit("sendPhoto", 1);
        chat(&test, "group", "Test");
        group_chosen(&shared(&test, &request, -555)).await.unwrap();
        assert_eq!(texts(&test, "sendMessage").len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn without_its_question_a_step_ends() {
        let test = admin_app().await;
        let request = started(&test).await;
        chat(&test, "group", "Test");
        test.tg.refuse("sendMessage", 400, "Bad Request");
        assert!(group_chosen(&shared(&test, &request, -555)).await.is_err());
        assert!(test.app.states.wrapped.steps().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn canceling_posts_nothing_and_counts_once() {
        let test = admin_app().await;
        let key = previewed(&test).await;
        tap(&test, "cancel", "1").await;
        tap(&test, "cancel", &key).await;
        tap(&test, "post", &key).await;
        assert_eq!(texts(&test, "answerCallbackQuery"), [UNAVAILABLE, "", UNAVAILABLE]);
        assert_eq!(texts(&test, "editMessageText"), ["Canceled. Nothing was posted."]);
        assert_eq!(test.tg.calls("sendPhoto").len(), 1, "only the preview");

        let key = previewed(&test).await;
        advance(STEP_TIME).await;
        tap(&test, "post", &key).await;
        assert_eq!(texts(&test, "answerCallbackQuery").last().unwrap(), UNAVAILABLE);
        // The key of a keyboard confirms nothing.
        let key = started(&test).await.to_string();
        tap(&test, "post", &key).await;
        assert_eq!(texts(&test, "answerCallbackQuery").last().unwrap(), UNAVAILABLE);
    }

    #[tokio::test(start_paused = true)]
    async fn a_group_that_changed_gets_no_post() {
        let changed = "Destination or permissions changed. Nothing was posted.";
        for (kind, title, wait) in [("group", "Other", 0), ("channel", "Test", 0), ("group", "Test", 1)] {
            let test = admin_app().await;
            let key = previewed(&test).await;
            if wait > 0 {
                advance(STEP_TIME - Duration::from_secs(1)).await;
                test.tg.limit("getChat", wait);
            }
            chat(&test, kind, title);
            tap(&test, "post", &key).await;
            assert_eq!(texts(&test, "editMessageText"), [changed], "{kind} {title}");
            assert_eq!(test.tg.calls("sendPhoto").len(), 1);
        }
        let test = admin_app().await;
        let key = previewed(&test).await;
        test.tg.refuse("getChat", 403, "Forbidden: bot was kicked");
        tap(&test, "post", &key).await;
        assert_eq!(texts(&test, "editMessageText"), [changed]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_group_gets_one_post() {
        let test = admin_app().await;
        for _ in 0..2 {
            let key = previewed(&test).await;
            chat(&test, "supergroup", "Test");
            tap(&test, "post", &key).await;
        }
        let answers = [
            "Published to Test. No private invitations were sent.",
            "Already submitted. Check the group before taking any action.",
        ];
        assert_eq!(texts(&test, "editMessageText"), answers);
        let is_public = |call: &Value| call["chat_id"] != 7;
        assert_eq!(test.tg.calls("sendPhoto").into_iter().filter(is_public).count(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_post_without_an_answer_is_not_repeated() {
        let test = admin_app().await;
        let group = Group { id: -555, title: "Test".into() };
        let ctx = test.press("", false);
        publish(&ctx, &group, true).await.unwrap();
        publish(&ctx, &group, false).await.unwrap();
        let lost = TgError::NoAnswer { method: "sendPhoto".into(), reason: "connection reset".into() };
        test.tg.answer("sendPhoto", Err(lost));
        publish(&ctx, &group, true).await.unwrap();
        assert_eq!(
            texts(&test, "editMessageText"),
            [
                "Published to Test. No private invitations were sent.",
                "Already submitted. Check the group before taking any action.",
                "Could not confirm delivery. Check the group. Automatic retries are disabled.",
            ]
        );
        let sent = test.tg.calls("sendPhoto");
        assert_eq!((sent.len(), &sent[0]["chat_id"], &sent[0]["caption"]), (2, &json!(-555), &json!(CAPTION)));
    }
}
