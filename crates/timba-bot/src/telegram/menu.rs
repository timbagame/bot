//! Menus replace the message whose button was pressed, or arrive as a new message.

use std::future::Future;
use std::time::Duration;

use timba_runtime::warn;

use super::outgoing::{MessageRef, Outgoing};
use super::{Ctx, Telegram, TgError};

/// Tries for a message that Telegram refuses because of a rate limit.
const RATE_LIMIT_TRIES: u32 = 3;

/// How to show a menu. The default replaces the message of the pressed button.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Place {
    /// Replace this message first.
    pub at: Option<MessageRef>,
    /// Replace the message of the pressed button.
    pub pressed: bool,
    /// Fail instead of keeping the old menu when Telegram is too busy to edit it. For menus whose
    /// buttons move money, so that nobody confirms something they did not see.
    pub required: bool,
}

impl Default for Place {
    fn default() -> Self {
        Self { at: None, pressed: true, required: false }
    }
}

impl Place {
    pub const NEW_MESSAGE: Self = Self { at: None, pressed: false, required: false };

    pub fn at(message: MessageRef) -> Self {
        Self { at: Some(message), pressed: false, required: false }
    }

    pub fn required(self) -> Self {
        Self { required: true, ..self }
    }
}

/// Where a menu is now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Shown {
    pub at: MessageRef,
    /// It is a new message, because no edit was possible or wanted.
    pub is_new: bool,
}

impl Ctx {
    /// Shows a menu in place of the pressed one, or as a reply when that is not possible.
    pub async fn show(&self, menu: Outgoing) -> Result<Shown, TgError> {
        self.show_in(Place::default(), menu).await
    }

    pub async fn show_in(&self, place: Place, menu: Outgoing) -> Result<Shown, TgError> {
        let menu = menu.no_preview();
        // Nobody knows whether the first target has a text or a caption.
        let targets = [
            place.at.map(|at| (at, true)),
            self.at().filter(|_| place.pressed && self.callback().is_some()).map(|at| (at, self.pressed_has_caption())),
        ];
        for (at, caption_first) in targets.into_iter().flatten() {
            match self.tg.edit_menu(at, caption_first, &menu).await {
                Ok(()) => return Ok(Shown { at, is_new: false }),
                Err(error) if error.is_rate_limited() && !place.required => {
                    warn!("Telegram is too busy to edit a menu, keeping the old one: {error}");
                    return Ok(Shown { at, is_new: false });
                }
                // Without Telegram, a new message does not arrive either.
                Err(error @ TgError::NoAnswer { .. }) => return Err(error),
                Err(error) if error.is_rate_limited() => return Err(error),
                Err(error) => warn!("Could not edit a menu, trying another way: {error}"),
            }
        }
        // On the heap, because every handler above this one holds its state too.
        let sent = Box::pin(after_rate_limits(|| self.reply(menu.clone()))).await?;
        Ok(Shown { at: (&sent).into(), is_new: true })
    }

    /// Whether the pressed menu is the caption of a picture or a video.
    pub fn pressed_has_caption(&self) -> bool {
        self.menu_message().is_some_and(|message| {
            message.photo.is_some()
                || message.video.is_some()
                || message.animation.is_some()
                || message.document.is_some()
                || message.audio.is_some()
                || message.caption.is_some()
        })
    }
}

impl Telegram {
    /// Replaces what a menu shows. A caption is tried first when `caption_first` says so, and a
    /// menu that shows the same already is fine.
    pub async fn edit_menu(&self, at: MessageRef, caption_first: bool, menu: &Outgoing) -> Result<(), TgError> {
        let unchanged_is_fine = |result: Result<(), TgError>| match result {
            Err(error) if error.is_not_modified() => Ok(()),
            result => result,
        };
        if caption_first {
            match unchanged_is_fine(self.edit_caption(at, menu).await) {
                Err(error) if error.has_nothing_to_edit() => {}
                result => return result,
            }
        }
        unchanged_is_fine(self.edit_text(at, menu).await)
    }
}

/// Repeats a request that Telegram refused because of a rate limit, after the time it asks for.
/// The client already waited out short limits, so this is for messages worth a long wait.
pub async fn after_rate_limits<T, F>(mut request: impl FnMut() -> F) -> Result<T, TgError>
where
    F: Future<Output = Result<T, TgError>>,
{
    for _ in 1..RATE_LIMIT_TRIES {
        match request().await {
            Err(error) if error.is_rate_limited() => {
                tokio::time::sleep(error.retry_after().unwrap_or(Duration::from_secs(1))).await;
            }
            result => return result,
        }
    }
    request().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{alice, message, test_app, TestApp};
    use serde_json::{json, Value};
    use tokio::time::Instant;

    const PRESSED: MessageRef = MessageRef { chat_id: -100, message_id: 5 };
    const OTHER: MessageRef = MessageRef { chat_id: -100, message_id: 9 };

    /// A press under a message that has this field instead of a text.
    fn press_on(test: &TestApp, field: &str, value: Value) -> Ctx {
        let mut pressed = message(5, "", true);
        pressed.as_object_mut().unwrap().remove("text");
        pressed[field] = value;
        test.ctx(json!({ "update_id": 1, "callback_query": {
            "id": "cb1", "from": alice(), "chat_instance": "1", "data": "noop", "message": pressed,
        }}))
    }

    fn press_on_photo(test: &TestApp) -> Ctx {
        press_on(test, "caption", json!("menu"))
    }

    fn busy(test: &TestApp, method: &str, seconds: u64) {
        test.tg.answer(
            method,
            Ok(json!({
                "ok": false, "error_code": 429, "description": "Too Many Requests", "parameters": { "retry_after": seconds },
            })),
        );
    }

    #[tokio::test]
    async fn a_menu_replaces_the_pressed_message() {
        let test = test_app();
        let shown = test.press("noop", true).show(Outgoing::html("new")).await.unwrap();
        assert_eq!(shown, Shown { at: PRESSED, is_new: false });
        test.tg.refuse("editMessageText", 400, "Bad Request: message is not modified");
        assert!(!test.press("noop", true).show(Outgoing::html("new")).await.unwrap().is_new);
        assert!(!press_on_photo(&test).show(Outgoing::html("new")).await.unwrap().is_new);
        assert_eq!(test.tg.methods(), ["editMessageText", "editMessageText", "editMessageCaption"]);
        assert_eq!(test.tg.calls("editMessageText")[0]["link_preview_options"], json!({ "is_disabled": true }));
    }

    #[tokio::test]
    async fn every_kind_of_media_has_a_caption() {
        let test = test_app();
        let file = json!({ "file_id": "f", "file_unique_id": "u", "width": 1, "height": 1, "duration": 1 });
        for (field, value) in [
            ("photo", json!([file])),
            ("video", file.clone()),
            ("animation", file.clone()),
            ("document", file.clone()),
            ("audio", file.clone()),
        ] {
            press_on(&test, field, value).show(Outgoing::html("new")).await.unwrap();
            assert_eq!(test.tg.methods().last().unwrap(), "editMessageCaption", "{field}");
        }
    }

    #[tokio::test]
    async fn a_menu_that_cannot_be_edited_is_sent() {
        let test = test_app();
        test.tg.refuse("editMessageCaption", 400, "Bad Request: there is no caption in the message to edit");
        test.tg.refuse("editMessageText", 400, "Bad Request: message can't be edited");
        let shown = press_on_photo(&test).show(Outgoing::html("new")).await.unwrap();
        assert_eq!(shown, Shown { at: MessageRef { chat_id: -100, message_id: 1001 }, is_new: true });
        assert_eq!(test.tg.methods(), ["editMessageCaption", "editMessageText", "sendMessage"]);
        test.message("/wallet", true).show(Outgoing::html("new")).await.unwrap();
        assert_eq!(test.tg.methods()[3..], ["sendMessage"], "a command has no menu to replace");
    }

    #[tokio::test]
    async fn a_named_message_comes_first() {
        let test = test_app();
        let missing = "Bad Request: there is no caption in the message to edit";
        test.tg.refuse("editMessageCaption", 400, missing);
        let ctx = test.press("noop", true);
        assert_eq!(ctx.show_in(Place::at(OTHER), Outgoing::html("new")).await.unwrap().at, OTHER);
        assert_eq!(test.tg.methods(), ["editMessageCaption", "editMessageText"]);
        assert_eq!(test.tg.calls("editMessageText")[0]["message_id"], 9);
        // Another refusal says that the message is gone, so its text cannot be edited either.
        test.tg.refuse("editMessageCaption", 400, "Bad Request: message to edit not found");
        assert!(ctx.show_in(Place::at(OTHER), Outgoing::html("new")).await.unwrap().is_new);
        test.tg.refuse("editMessageCaption", 400, "Bad Request: message to edit not found");
        let place = Place { at: Some(OTHER), ..Place::default() };
        assert_eq!(ctx.show_in(place, Outgoing::html("new")).await.unwrap().at, PRESSED);
        assert!(ctx.show_in(Place::NEW_MESSAGE, Outgoing::html("new")).await.unwrap().is_new);
    }

    #[tokio::test]
    async fn a_busy_telegram_keeps_the_old_menu_unless_it_must_change() {
        let test = test_app();
        busy(&test, "editMessageText", 100);
        let ctx = test.press("noop", true);
        assert_eq!(ctx.show(Outgoing::html("new")).await.unwrap(), Shown { at: PRESSED, is_new: false });
        busy(&test, "editMessageText", 100);
        let error = ctx.show_in(Place::default().required(), Outgoing::html("new")).await.unwrap_err();
        assert!(error.is_rate_limited());
        assert!(test.tg.calls("sendMessage").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_telegram_gets_no_second_menu() {
        let test = test_app();
        let lost = || TgError::NoAnswer { method: "editMessageText".into(), reason: "reset".into() };
        (0..4).for_each(|_| test.tg.answer("editMessageText", Err(lost())));
        assert_eq!(test.press("noop", true).show(Outgoing::html("new")).await.unwrap_err(), lost());
        assert!(test.tg.calls("sendMessage").is_empty());
        (0..4).for_each(|_| test.tg.refuse("editMessageText", 500, "Internal Server Error"));
        assert!(test.press("noop", true).show(Outgoing::html("new")).await.unwrap().is_new);
    }

    #[tokio::test(start_paused = true)]
    async fn a_new_menu_waits_for_long_rate_limits() {
        let test = test_app();
        (0..2).for_each(|_| busy(&test, "sendMessage", 100));
        let start = Instant::now();
        test.message("/wallet", true).show(Outgoing::html("new")).await.unwrap();
        assert_eq!(start.elapsed().as_secs(), 200);
        (0..3).for_each(|_| busy(&test, "sendMessage", 100));
        assert!(test.message("/wallet", true).show(Outgoing::html("new")).await.is_err());
        assert_eq!(test.tg.calls("sendMessage").len(), 6);
        test.tg.refuse("sendMessage", 403, "Forbidden");
        assert!(test.message("/wallet", true).show(Outgoing::html("new")).await.is_err());
        assert_eq!(test.tg.calls("sendMessage").len(), 7);
    }
}
