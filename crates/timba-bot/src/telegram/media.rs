//! Messages with media, which Telegram refuses more often than text.

use std::collections::HashMap;
use std::future::Future;
use std::hash::Hash;
use std::sync::{Mutex, PoisonError};

use frankenstein::types::Message;
use timba_runtime::warn;
use tokio::sync::oneshot;

use super::outgoing::{MessageRef, Outgoing};
use super::{Telegram, TgError};

impl Telegram {
    /// Sends a message with its media, or only its text when Telegram cannot use the media.
    pub async fn send_with_fallback(&self, chat_id: i64, message: Outgoing) -> Result<Message, TgError> {
        match self.send(chat_id, message.clone()).await {
            Err(error) if message.media.is_some() && error.is_bad_media() => {
                warn!("Sending text instead of media: {error}");
                self.send(chat_id, Outgoing { media: None, ..message }).await
            }
            sent => sent,
        }
    }
}

/// Edits of the same message, one at a time. While one runs, only the newest of the others waits:
/// what the ones before it would show is already outdated. The key names the message.
pub struct EditQueue<K: Eq + Hash = MessageRef>(Mutex<HashMap<K, Option<oneshot::Sender<()>>>>);

impl<K: Eq + Hash> Default for EditQueue<K> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<K: Copy + Eq + Hash> EditQueue<K> {
    /// Runs the edit, or returns `None` when a newer edit of the message took its place.
    pub async fn run<T>(&self, at: K, edit: impl Future<Output = T>) -> Option<T> {
        let turn = {
            let mut edits = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            match edits.get_mut(&at) {
                None => {
                    edits.insert(at, None);
                    None
                }
                Some(waiting) => {
                    let (start, turn) = oneshot::channel();
                    // Dropping the edit that waited until now ends its wait below.
                    *waiting = Some(start);
                    Some(turn)
                }
            }
        };
        if let Some(turn) = turn {
            turn.await.ok()?;
        }
        let _next = StartNext { queue: self, at };
        Some(edit.await)
    }
}

/// Starts the waiting edit when the running one ends in any way.
struct StartNext<'a, K: Eq + Hash> {
    queue: &'a EditQueue<K>,
    at: K,
}

impl<K: Eq + Hash> Drop for StartNext<'_, K> {
    fn drop(&mut self) {
        let mut edits = self.queue.0.lock().unwrap_or_else(PoisonError::into_inner);
        let started = edits.get_mut(&self.at).and_then(Option::take).is_some_and(|start| start.send(()).is_ok());
        if !started {
            edits.remove(&self.at);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telegram::outgoing::{Media, MessageRef};
    use crate::testing::test_app;
    use futures::future::join_all;
    use std::time::Duration;

    const AT: MessageRef = MessageRef { chat_id: 1, message_id: 2 };

    #[tokio::test]
    async fn text_stands_in_for_media_that_telegram_cannot_use() {
        let test = test_app();
        let message = Outgoing::html("hi").media(Media::Video("old".into()));
        test.tg.refuse("sendVideo", 400, "Bad Request: wrong file identifier/HTTP URL specified");
        test.app.tg.send_with_fallback(5, message.clone()).await.unwrap();
        assert_eq!(test.tg.calls("sendMessage")[0]["text"], "hi");
        test.tg.refuse("sendVideo", 403, "Forbidden");
        assert!(test.app.tg.send_with_fallback(5, message).await.is_err());
        assert_eq!(test.tg.methods().len(), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_newest_waiting_edit_runs() {
        let queue = EditQueue::default();
        let running = Mutex::new(0);
        let edit = |id: u32, at: MessageRef| {
            let running = &running;
            queue.run(at, async move {
                *running.lock().unwrap() += 1;
                assert!(*running.lock().unwrap() <= 2, "one for each message");
                tokio::time::sleep(Duration::from_secs(1)).await;
                *running.lock().unwrap() -= 1;
                id
            })
        };
        let other = MessageRef { message_id: 3, ..AT };
        let done = join_all([edit(1, AT), edit(2, AT), edit(3, other), edit(4, AT)]).await;
        assert_eq!(done, [Some(1), None, Some(3), Some(4)]);
        assert!(queue.0.lock().unwrap().is_empty());
        assert_eq!(edit(5, AT).await, Some(5));
    }

    #[tokio::test(start_paused = true)]
    async fn an_abandoned_edit_does_not_block_the_message() {
        let queue = EditQueue::default();
        let forever = queue.run(AT, std::future::pending::<()>());
        assert!(tokio::time::timeout(Duration::from_secs(1), forever).await.is_err());
        assert_eq!(queue.run(AT, async { 1 }).await, Some(1));
        let slow = queue.run(AT, tokio::time::sleep(Duration::from_secs(5)));
        let impatient = tokio::time::timeout(Duration::from_secs(1), queue.run(AT, async { 2 }));
        let (slow, impatient) = tokio::join!(slow, impatient);
        assert!(slow.is_some() && impatient.is_err());
        assert_eq!(queue.run(AT, async { 3 }).await, Some(3));
    }
}
