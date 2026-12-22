//! Answers to button presses. Telegram shows a spinner on the button until the answer comes, and
//! shows only the first answer.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::Ordering;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use frankenstein::types::CallbackQuery;
use serde_json::{json, Map};
use timba_runtime::{error, warn};
use tokio::time::Instant;

use super::{Ctx, TgError};
use crate::error::toast;

/// How long work may run before the press is answered without its result.
const GRACE: Duration = Duration::from_millis(350);

/// Chats where Telegram refused an answer for a while. Answers there are skipped.
#[derive(Default)]
pub struct BusyChats(Mutex<HashMap<i64, Instant>>);

impl BusyChats {
    fn wait(&self, chat_id: i64) -> Option<Duration> {
        let mut until = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        until.retain(|_, until| *until > Instant::now());
        until.get(&chat_id).map(|until| *until - Instant::now())
    }

    fn block(&self, chat_id: i64, wait: Duration) {
        // Telegram never asks for so long that the clock overflows.
        if let Some(until) = Instant::now().checked_add(wait) {
            self.0.lock().unwrap_or_else(PoisonError::into_inner).insert(chat_id, until);
        }
    }
}

impl Ctx {
    /// Answers the press with a short toast, or silently without a text. Does nothing when the
    /// press was already answered, so use [`Ctx::refuse`] for what the user must know.
    pub async fn answer(&self, text: &str) {
        if let Some(callback) = self.claim_answer() {
            self.send_answer(callback, text, false).await;
        }
    }

    /// Answers the press with a window that the user closes.
    pub async fn alert(&self, text: &str) {
        self.explain(text, true).await;
    }

    /// Answers the press with why it did not work. After an earlier answer this is a reply that
    /// only this user sees.
    pub async fn refuse(&self, text: &str) {
        self.explain(text, false).await;
    }

    async fn explain(&self, text: &str, alert: bool) {
        if let Some(callback) = self.claim_answer() {
            self.send_answer(callback, text, alert).await;
        } else if self.callback().is_some() {
            if let Err(error) = self.reply_to_press(text).await {
                warn!("Failed to deliver a late answer: {error}");
            }
        }
    }

    /// Runs the slow work of a press. When it takes longer than the grace time, the press is
    /// answered with `pending`. Work that succeeds without an answer is answered silently.
    pub async fn with_grace<T>(
        &self,
        pending: &str,
        work: impl Future<Output = anyhow::Result<T>>,
    ) -> anyhow::Result<T> {
        if self.graced.swap(true, Ordering::Relaxed) {
            return work.await;
        }
        // On the heap, because every handler above this one holds its state too.
        let mut work = Box::pin(work);
        let result = tokio::select! {
            biased;
            result = &mut work => result,
            () = tokio::time::sleep(GRACE) => {
                let (ctx, pending) = (self.clone(), pending.to_string());
                drop(self.app.tasks.spawn("early answer", async move { ctx.answer(&pending).await }));
                work.await
            }
        };
        if result.is_ok() {
            self.answer("").await;
        }
        result
    }

    /// The press, when nobody answered it yet.
    fn claim_answer(&self) -> Option<&CallbackQuery> {
        self.callback().filter(|_| !self.answered.swap(true, Ordering::Relaxed))
    }

    async fn send_answer(&self, callback: &CallbackQuery, text: &str, alert: bool) {
        let chat_id = self.chat_id();
        if let Some(wait) = chat_id.and_then(|chat_id| self.app.busy_chats.wait(chat_id)) {
            warn!("⏳ Skipping a callback answer, the chat is rate limited for {}s", wait.as_secs());
            return;
        }
        let mut fields = Map::from_iter([("callback_query_id".to_string(), json!(callback.id))]);
        if !text.is_empty() {
            fields.insert("text".into(), json!(toast(text)));
            if alert {
                fields.insert("show_alert".into(), json!(true));
            }
        }
        match self.tg.call_raw("answerCallbackQuery", fields, None).await {
            Ok(_) => {}
            Err(error @ TgError::Refused { code: 429, .. }) => {
                if let (Some(chat_id), Some(wait)) = (chat_id, error.retry_after()) {
                    self.app.busy_chats.block(chat_id, wait);
                }
                warn!("🚫 Callback answer refused: {error}");
            }
            // The press is older than Telegram accepts, which happens after a pause of the bot.
            Err(error @ TgError::Refused { code: 400, .. }) => warn!("⚠️ Callback answer came too late: {error}"),
            Err(error) => error!("Failed to answer a button press: {error}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{test_app, TestApp};
    use tokio::time::sleep;

    fn texts(test: &TestApp, method: &str) -> Vec<String> {
        test.tg.calls(method).iter().map(|call| call["text"].as_str().unwrap_or_default().to_string()).collect()
    }

    #[tokio::test]
    async fn only_the_first_answer_is_a_toast() {
        let test = test_app();
        let ctx = test.press("noop", true);
        ctx.answer("done").await;
        ctx.answer("again").await;
        ctx.refuse("but this failed").await;
        assert_eq!(test.tg.calls("answerCallbackQuery"), [json!({ "callback_query_id": "cb1", "text": "done" })]);
        assert_eq!(texts(&test, "sendMessage"), ["but this failed"]);
        test.press("noop", true).answer("").await;
        test.press("noop", true).alert("read this").await;
        test.press("noop", true).refuse("no").await;
        let answers = test.tg.calls("answerCallbackQuery");
        assert_eq!(answers[1], json!({ "callback_query_id": "cb1" }));
        assert_eq!(answers[2], json!({ "callback_query_id": "cb1", "text": "read this", "show_alert": true }));
        assert_eq!(answers[3], json!({ "callback_query_id": "cb1", "text": "no" }));
    }

    #[tokio::test]
    async fn a_message_has_nothing_to_answer() {
        let test = test_app();
        let ctx = test.message("hi", false);
        ctx.answer("done").await;
        ctx.refuse("no").await;
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn fast_work_answers_for_itself() {
        let test = test_app();
        let ctx = test.press("noop", false);
        let work = async {
            sleep(Duration::from_millis(349)).await;
            ctx.answer("ready").await;
            Ok(5)
        };
        assert_eq!(ctx.with_grace("working", work).await.unwrap(), 5);
        assert_eq!(texts(&test, "answerCallbackQuery"), ["ready"]);
        test.press("noop", false).with_grace("working", async { Ok(()) }).await.unwrap();
        assert_eq!(texts(&test, "answerCallbackQuery"), ["ready", ""]);
    }

    #[tokio::test(start_paused = true)]
    async fn slow_work_is_answered_early() {
        let test = test_app();
        let ctx = test.press("noop", false);
        let work = async {
            sleep(Duration::from_millis(351)).await;
            assert_eq!(texts(&test, "answerCallbackQuery"), ["working"]);
            ctx.answer("ready").await;
            ctx.refuse("one part failed").await;
            Ok(())
        };
        ctx.with_grace("working", work).await.unwrap();
        assert_eq!(texts(&test, "answerCallbackQuery"), ["working"]);
        assert_eq!(texts(&test, "sendMessage"), ["one part failed"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failure_is_left_for_the_caller_to_answer() {
        let test = test_app();
        let ctx = test.press("noop", false);
        let failed: anyhow::Result<()> = ctx.with_grace("working", async { anyhow::bail!("no") }).await;
        assert!(failed.is_err() && test.tg.methods().is_empty());
        let ctx = test.press("noop", false);
        let inner = async {
            sleep(Duration::from_secs(1)).await;
            Ok(())
        };
        ctx.with_grace("outer", ctx.with_grace("inner", inner)).await.unwrap();
        assert_eq!(texts(&test, "answerCallbackQuery"), ["outer"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_busy_chat_gets_no_answers_for_a_while() {
        let test = test_app();
        test.tg.limit("answerCallbackQuery", 90);
        test.press("noop", true).answer("a").await;
        sleep(Duration::from_secs(89)).await;
        test.press("noop", true).answer("b").await;
        test.press("noop", false).answer("other chat").await;
        sleep(Duration::from_secs(1)).await;
        test.press("noop", true).answer("c").await;
        assert_eq!(texts(&test, "answerCallbackQuery"), ["a", "other chat", "c"]);
        // Nobody knows the chat of an inline message, and no clock counts this long.
        test.tg.limit("answerCallbackQuery", 90);
        let inline = json!({ "id": "cb1", "from": crate::testing::alice(), "chat_instance": "1", "data": "noop" });
        test.ctx(json!({ "update_id": 1, "callback_query": inline })).answer("d").await;
        test.app.busy_chats.block(-100, Duration::MAX);
        test.press("noop", true).answer("e").await;
        assert_eq!(texts(&test, "answerCallbackQuery")[3..], ["d", "e"]);
    }

    #[tokio::test]
    async fn a_refused_answer_does_not_stop_the_handler() {
        let test = test_app();
        test.tg.refuse("answerCallbackQuery", 400, "Bad Request: query is too old");
        test.press("noop", true).answer("a").await;
        test.tg.refuse("answerCallbackQuery", 403, "Forbidden");
        test.press("noop", true).answer("a").await;
        test.tg.refuse("sendMessage", 403, "Forbidden");
        (0..2).for_each(|_| test.tg.refuse("sendMessage", 400, "Bad Request"));
        let ctx = test.press("noop", true);
        ctx.answer("a").await;
        ctx.refuse("late").await;
        assert_eq!(test.tg.calls("sendMessage").len(), 3);
    }
}
