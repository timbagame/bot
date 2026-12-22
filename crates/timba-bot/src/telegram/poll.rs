//! Long polling. Each update is parsed alone, so one bad update cannot block the others.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use timba_runtime::{error, warn, Shutdown};
use tokio::sync::watch;

use super::{parse, patience, Ctx, TgError};
use crate::app::App;
use crate::limits::RateLimiter;
use crate::router;

const ALLOWED_UPDATES: &[&str] = &["message", "callback_query"];
/// The bot fetches no updates while so many people wait for the end of theirs. Other work of the
/// bot does not count.
const MAX_BUSY: usize = 500;
/// The updates of one person that can be in progress or waiting. More of them are dropped, so that
/// a few people cannot fill the memory.
const MAX_WAITING: usize = 20;
/// How often the log says that updates of someone are dropped.
const DROP_NOTICE: Duration = Duration::from_secs(60);
const FIRST_RETRY: Duration = Duration::from_millis(100);
const MAX_RETRY: Duration = Duration::from_secs(60);
const CONFIRM_LIMIT: Duration = Duration::from_secs(5);

/// Fetches and handles updates until the shutdown starts. Handlers keep running in
/// `app.tasks`; wait for those before the process ends.
pub async fn run(app: &Arc<App>, shutdown: &Shutdown) -> Result<(), TgError> {
    // The ID after the last update. Asking for it confirms all updates before it.
    let mut offset: i64 = 0;
    let mut retry = FIRST_RETRY;
    // Changes with each confirmation. Without another one, the end of this function closes it.
    let confirmed = watch::Sender::new(());
    let notices = RateLimiter::new(DROP_NOTICE);
    while !shutdown.is_triggered() {
        let free = MAX_BUSY.saturating_sub(app.order.keys());
        if free == 0 {
            shutdown.sleep(50).await;
            continue;
        }
        let params = json!({
            "timeout": 30, "offset": offset, "limit": free.min(100), "allowed_updates": ALLOWED_UPDATES,
        });
        let updates = tokio::select! {
            updates = fetch(app, params) => updates,
            () = shutdown.wait() => break,
        };
        let error = match updates {
            Ok(updates) => {
                retry = FIRST_RETRY;
                confirmed.send_replace(());
                for update in updates {
                    // The last one counts, not the highest: after a quiet week Telegram starts
                    // again with a lower ID.
                    if let Some(id) = update.get("update_id").and_then(Value::as_i64) {
                        offset = id + 1;
                    }
                    handle(app, update, &notices, confirmed.subscribe());
                    // Most updates need no work. Those end here, before the next one gets in line.
                    tokio::task::yield_now().await;
                }
                continue;
            }
            Err(error) => error,
        };
        // The token is wrong, or another instance polls with it.
        if matches!(error.code(), Some(401 | 404 | 409)) {
            return Err(error);
        }
        error!("Could not fetch updates: {error}");
        let wait = error.retry_after().unwrap_or(retry);
        shutdown.sleep(u64::try_from(wait.as_millis()).unwrap_or(u64::MAX)).await;
        retry = (retry * 2).min(MAX_RETRY);
    }
    if offset != 0 {
        // Without this, Telegram sends the last updates again after the restart, and a tip would
        // be paid twice. A new update in the answer stays unconfirmed, so it is not lost.
        let confirm = app.tg.updates(json!({ "timeout": 0, "offset": offset, "limit": 1 }));
        match tokio::time::timeout(CONFIRM_LIMIT, confirm).await {
            Ok(Ok(_)) => {
                confirmed.send_replace(());
            }
            Ok(Err(error)) => warn!("Could not confirm the last updates: {error}"),
            Err(_) => warn!("Could not confirm the last updates in time"),
        }
    }
    Ok(())
}

/// Asks for updates, and first who the bot is, because commands can name it.
async fn fetch(app: &App, params: Value) -> Result<Vec<Value>, TgError> {
    if app.tg.me().is_none() {
        app.tg.identify().await?;
    }
    app.tg.updates(params).await
}

fn handle(app: &Arc<App>, update: Value, notices: &RateLimiter<String>, confirmed: watch::Receiver<()>) {
    let id = update.get("update_id").cloned().unwrap_or_default();
    let update = match parse::update(update) {
        Ok(update) => update,
        Err(error) => {
            warn!("Skipped update {id}: {error}");
            return;
        }
    };
    let ctx = Ctx::new(app.clone(), update).confirmed_by(confirmed);
    let key = router::order_key(&ctx);
    if let Some(key) = key.as_ref().filter(|key| app.order.length(key) >= MAX_WAITING) {
        if notices.call(key.clone(), 1).is_ok() {
            warn!("Dropping updates of {key}, too many wait already");
        }
        return;
    }
    let turn = key.map(|key| app.order.enqueue(key));
    drop(app.tasks.spawn(format!("update {id}"), async move {
        if let Some(turn) = &turn {
            tokio::select! {
                () = turn.ready() => {}
                // It does nothing any more, and does not wait for the work before it.
                () = ctx.app.shutdown.wait() => {}
            }
        }
        // On the heap, so that an update needs little memory while it waits.
        Box::pin(patience::limited(router::route(&ctx))).await;
        drop(turn);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telegram::LINE_LIMIT;
    use crate::testing::{message, test_app, TestApp};
    use tokio::time::Instant;

    fn answer(test: &TestApp, updates: Value) {
        test.tg.answer("getUpdates", Ok(json!({ "ok": true, "result": updates })));
    }

    fn offsets(test: &TestApp) -> Vec<i64> {
        test.tg.calls("getUpdates").iter().map(|params| params["offset"].as_i64().unwrap()).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn a_bad_update_is_skipped_and_confirmed() {
        let test = test_app();
        answer(
            &test,
            json!([
                { "update_id": 10, "message": { "message_id": "not a number" } },
                { "update_id": 11, "message": message(5, "/help", false) },
                { "message": message(5, "no ID", false) },
            ]),
        );
        test.tg.refuse("getUpdates", 409, "Conflict");
        let error = run(&test.app, &Shutdown::new()).await.unwrap_err();
        assert_eq!(error.code(), Some(409));
        assert_eq!(offsets(&test), [0, 12]);
        assert_eq!(
            test.tg.calls("getUpdates")[0],
            json!({ "timeout": 30, "offset": 0, "limit": 100, "allowed_updates": ["message", "callback_query"] })
        );
        assert!(test.app.tasks.wait_idle(Duration::from_secs(1)).await);
        assert_eq!(test.tg.calls("sendMessage").len(), 1, "the good update was handled");
    }

    #[tokio::test(start_paused = true)]
    async fn failures_wait_longer_each_time() {
        let test = test_app();
        for _ in 0..12 {
            test.tg.refuse("getUpdates", 502, "Bad Gateway");
        }
        let limited = json!({
            "ok": false, "error_code": 429, "description": "Too Many Requests", "parameters": { "retry_after": 90 },
        });
        test.tg.answer("getUpdates", Ok(limited));
        answer(&test, json!([]));
        test.tg.refuse("getUpdates", 500, "Internal");
        test.tg.refuse("getUpdates", 401, "Unauthorized");
        let start = Instant::now();
        assert_eq!(run(&test.app, &Shutdown::new()).await.unwrap_err().code(), Some(401));
        let doubled: u64 = (0..10).map(|step| 100 << step).sum();
        assert_eq!(start.elapsed().as_millis() as u64, doubled + 2 * 60_000 + 90_000 + 100);
    }

    #[tokio::test(start_paused = true)]
    async fn asks_who_the_bot_is_until_telegram_answers() {
        let test = test_app();
        (0..4).for_each(|_| test.tg.refuse("getMe", 502, "Bad Gateway"));
        answer(&test, json!([]));
        test.tg.refuse("getUpdates", 401, "Unauthorized");
        assert_eq!(run(&test.app, &Shutdown::new()).await.unwrap_err().code(), Some(401));
        assert_eq!(test.tg.methods(), ["getMe", "getMe", "getMe", "getMe", "getMe", "getUpdates", "getUpdates"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_shutdown_confirms_what_was_handled() {
        let test = test_app();
        let shutdown = Shutdown::new();
        shutdown.trigger();
        run(&test.app, &shutdown).await.unwrap();
        assert!(test.tg.methods().is_empty(), "nothing to confirm");

        let shutdown = Shutdown::new();
        answer(&test, json!([{ "update_id": 700, "message": message(5, "hi", false) }]));
        answer(&test, json!([{ "update_id": 20, "message": message(5, "hi", false) }]));
        test.tg.hang("getUpdates");
        let stop = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            shutdown.trigger();
        };
        let (done, ()) = tokio::join!(run(&test.app, &shutdown), stop);
        done.unwrap();
        assert_eq!(offsets(&test), [0, 701, 21, 21], "a lower ID after a pause is followed");
        assert_eq!(test.tg.calls("getUpdates")[3], json!({ "timeout": 0, "offset": 21, "limit": 1 }));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_confirmation_does_not_stop_the_shutdown() {
        for hangs in [true, false] {
            let test = test_app();
            let shutdown = Shutdown::new();
            answer(&test, json!([{ "update_id": 1, "message": message(5, "hi", false) }]));
            test.tg.hang("getUpdates");
            if hangs {
                test.tg.hang("getUpdates");
            } else {
                test.tg.refuse("getUpdates", 401, "Unauthorized");
            }
            let stop = async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                shutdown.trigger();
            };
            let start = Instant::now();
            let (done, ()) = tokio::join!(run(&test.app, &shutdown), stop);
            done.unwrap();
            assert_eq!(start.elapsed().as_secs(), if hangs { 6 } else { 1 });
        }
    }

    #[tokio::test(start_paused = true)]
    async fn waits_while_too_many_people_are_busy() {
        let test = test_app();
        test.app.tg.identify().await.unwrap();
        let mut busy: Vec<_> = (1..MAX_BUSY).map(|user| test.app.order.enqueue(user.to_string())).collect();
        busy.push(test.app.order.enqueue("1"));
        for _ in 0..MAX_BUSY {
            drop(test.app.tasks.spawn("other work", std::future::pending::<()>()));
        }
        test.tg.hang("getUpdates");
        let poll = async || tokio::time::timeout(Duration::from_secs(1), run(&test.app, &Shutdown::new())).await;
        assert!(poll().await.is_err());
        assert_eq!(test.tg.calls("getUpdates")[0]["limit"], 1, "only one more fits");
        busy.push(test.app.order.enqueue("another"));
        assert!(poll().await.is_err());
        assert_eq!(test.tg.calls("getUpdates").len(), 1);
        drop(busy);
        test.tg.refuse("getUpdates", 401, "Unauthorized");
        assert!(poll().await.unwrap().is_err());
    }

    fn wrote(user: u64, text: &str) -> Value {
        let mut message = message(5, text, true);
        message["from"]["id"] = json!(user);
        json!({ "update_id": 1, "message": message })
    }

    fn pressed(user: u64, data: &str) -> Value {
        let from = json!({ "id": user, "is_bot": false, "first_name": "A" });
        json!({ "update_id": 1, "callback_query": {
            "id": format!("press of {user}"), "from": from, "chat_instance": "1", "data": data,
            "message": message(5, "menu", true),
        }})
    }

    /// Takes these updates at once, and works on them for some seconds.
    async fn take(test: &TestApp, updates: Vec<Value>, seconds: u64) {
        answer(test, json!(updates));
        test.tg.hang("getUpdates");
        let polling = tokio::time::timeout(Duration::from_secs(seconds), run(&test.app, &Shutdown::new())).await;
        assert!(polling.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_update_holds_up_only_its_own_user() {
        let test = test_app();
        test.tg.hang("sendMessage");
        let game = |action: &str| format!("{action}_11111111111111111111111111111111");
        let updates = vec![
            wrote(8, "/help"),
            pressed(8, &game("join")),
            pressed(8, &game("refresh")),
            pressed(9, &game("refresh")),
            pressed(10, &game("join")),
        ];
        take(&test, updates, 30).await;
        let answered: Vec<_> =
            test.tg.calls("answerCallbackQuery").iter().map(|call| call["callback_query_id"].clone()).collect();
        assert_eq!(answered, ["press of 9", "press of 10"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_busy_chat_holds_up_a_person_for_a_minute_at_most() {
        for (waits, seconds) in [([40, 40, 40], 40), ([100, 100, 100], 0)] {
            let test = test_app();
            waits.into_iter().for_each(|wait| test.tg.limit("sendMessage", wait));
            let mut elsewhere = wrote(8, "/help");
            elsewhere["message"]["chat"]["id"] = json!(-200);
            let start = Instant::now();
            take(&test, vec![wrote(8, "/help"), elsewhere], seconds + 1).await;
            assert_eq!(start.elapsed().as_secs(), seconds + 1);
            assert_eq!(test.tg.calls("sendMessage").last().unwrap()["chat_id"], -200);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_user_has_a_limited_number_of_updates_in_the_line() {
        let test = test_app();
        test.tg.delay("sendMessage", Duration::from_secs(100));
        let updates = std::iter::repeat_n(wrote(8, "/help"), MAX_WAITING + 2).chain([wrote(9, "/help")]).collect();
        take(&test, updates, 1).await;
        assert_eq!(test.tg.calls("sendMessage").len(), 2, "one for each user");
        tokio::time::sleep(Duration::from_secs(100)).await;
        assert_eq!(test.tg.calls("sendMessage").len(), MAX_WAITING + 1);
        take(&test, vec![wrote(8, "/help")], 1).await;
        assert_eq!(test.tg.calls("sendMessage").len(), MAX_WAITING + 2, "the line is short again");
    }

    /// How many people read that the bot skipped something.
    fn skipped(test: &TestApp) -> usize {
        let sent = test.tg.calls("sendMessage");
        sent.iter().filter(|call| call["text"].as_str().unwrap().contains("so it skipped this")).count()
    }

    #[tokio::test(start_paused = true)]
    async fn a_stop_does_not_wait_for_the_line() {
        let test = test_app();
        let earlier = test.app.order.enqueue("8");
        let help = || wrote(8, "/help");
        answer(&test, json!([help(), pressed(8, "main_wallet"), help(), wrote(9, "/help")]));
        test.tg.hang("getUpdates");
        let stop = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert_eq!(test.tg.calls("sendMessage").len(), 1, "only the other person has a turn");
            test.app.shutdown.trigger();
        };
        let (done, ()) = tokio::join!(run(&test.app, &test.app.shutdown), stop);
        done.unwrap();
        assert!(test.app.tasks.wait_idle(Duration::from_secs(1)).await, "the work before them still runs");
        assert_eq!((test.tg.calls("sendMessage").len(), skipped(&test)), (4, 3));
        assert_eq!(test.app.order.length("8"), 1);
        drop(earlier);
    }

    #[tokio::test(start_paused = true)]
    async fn an_update_that_can_come_again_was_never_skipped() {
        let (hangs, unavailable, elsewhere) = (None, Some(502), Some(409));
        for confirmation in [hangs, unavailable, elsewhere] {
            let test = test_app();
            let earlier = test.app.order.enqueue("8");
            answer(&test, json!([wrote(8, "/help"), pressed(8, "main_wallet")]));
            // Another bot with the same token ends the polling at once, without a confirmation.
            if confirmation != elsewhere {
                test.tg.hang("getUpdates");
            }
            match confirmation {
                Some(code) => test.tg.refuse("getUpdates", code, "Refused"),
                None => test.tg.hang("getUpdates"),
            }
            let stop = async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                test.app.shutdown.trigger();
            };
            let (done, ()) = tokio::join!(run(&test.app, &test.app.shutdown), stop);
            assert_eq!(done.is_err(), confirmation == elsewhere);
            assert!(test.app.tasks.wait_idle(Duration::from_secs(1)).await);
            assert!(!test.tg.methods().iter().any(|method| method != "getMe" && method != "getUpdates"));
            drop(earlier);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_late_update_is_skipped_once_it_cannot_come_again() {
        let test = test_app();
        let earlier = test.app.order.enqueue("8");
        answer(&test, json!([pressed(8, "main_wallet")]));
        // With its pauses, the polling works again after 342 seconds.
        (0..14).for_each(|_| test.tg.refuse("getUpdates", 502, "Bad Gateway"));
        answer(&test, json!([]));
        test.tg.hang("getUpdates");
        let look = async {
            tokio::time::sleep(LINE_LIMIT + Duration::from_secs(1)).await;
            drop(earlier);
            tokio::time::sleep(Duration::from_secs(40)).await;
            assert_eq!((test.app.order.length("8"), skipped(&test)), (0, 0), "the line goes on without it");
            tokio::time::sleep(Duration::from_secs(2)).await;
            assert_eq!(skipped(&test), 1);
        };
        tokio::select! {
            _ = run(&test.app, &test.app.shutdown) => unreachable!("the last request hangs"),
            () = look => {}
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_full_line_is_one_line_in_the_log() {
        let test = test_app();
        let turns: Vec<_> = (0..MAX_WAITING).map(|_| test.app.order.enqueue("8")).collect();
        let notices = RateLimiter::new(DROP_NOTICE);
        (0..5).for_each(|_| handle(&test.app, wrote(8, "/help"), &notices, watch::channel(()).1));
        assert_eq!(test.app.order.length("8"), MAX_WAITING);
        assert!(notices.call("8".into(), 1).is_err(), "the first one said so");
        tokio::time::sleep(DROP_NOTICE).await;
        assert!(notices.call("8".into(), 1).is_ok(), "the others did not");
        drop(turns);
    }

    #[tokio::test(start_paused = true)]
    async fn the_move_of_a_group_does_not_wait() {
        let test = test_app();
        let (old, new) = (-100, -200);
        test.app
            .stores
            .chats
            .update_game_settings(old, 1, |settings| settings.global_public_game_feed = Some(true))
            .unwrap();
        let mut moved = wrote(7, "");
        moved["message"]["migrate_to_chat_id"] = json!(new);
        let turns: Vec<_> = (0..MAX_WAITING).map(|_| test.app.order.enqueue("7")).collect();
        take(&test, vec![moved], 1).await;
        drop(turns);
        let settings = test.app.stores.chats.game_settings(new).unwrap().unwrap();
        assert_eq!(settings.global_public_game_feed, Some(true));
    }

    #[tokio::test(start_paused = true)]
    async fn updates_that_need_no_work_take_no_place() {
        let test = test_app();
        let updates = std::iter::repeat_n(wrote(8, "hi"), 2 * MAX_WAITING).chain([wrote(8, "/help")]).collect();
        take(&test, updates, 1).await;
        assert_eq!(test.tg.calls("sendMessage").len(), 1);
    }
}
