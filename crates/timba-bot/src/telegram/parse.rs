//! Reads what Telegram sends without losing a whole update for one new detail.
//!
//! The types of the `frankenstein` crate refuse values they do not know, such as a text entity
//! that Telegram added last week. Then only the unknown part is left out.

use frankenstein::types::{MaybeInaccessibleMessage, Message, MessageEntity};
use frankenstein::updates::{Update, UpdateContent};
use serde_json::{Map, Value};

pub fn update(value: Value) -> Result<Update, serde_json::Error> {
    match serde::Deserialize::deserialize(&value) {
        Ok(update) if !hides_message(&update) => Ok(update),
        _ => serde_json::from_value(known_update(value)),
    }
}

pub fn message(value: Value) -> Result<Message, serde_json::Error> {
    match serde::Deserialize::deserialize(&value) {
        Ok(message) => Ok(message),
        Err(_) => serde_json::from_value(known_message(value)),
    }
}

/// A message that does not parse passes for an inaccessible one, but those have the date 0.
fn hides_message(update: &Update) -> bool {
    match &update.content {
        UpdateContent::CallbackQuery(callback) => matches!(
            &callback.message,
            Some(MaybeInaccessibleMessage::InaccessibleMessage(message)) if message.date != 0
        ),
        _ => false,
    }
}

fn known_update(mut value: Value) -> Value {
    for path in ["/message", "/callback_query/message"] {
        if let Some(message) = value.pointer_mut(path) {
            *message = known_message(message.take());
        }
    }
    value
}

/// The fields of a message that parse, each tried alone.
fn known_message(value: Value) -> Value {
    let Value::Object(fields) = value else { return value };
    let (required, optional): (Map<_, _>, Map<_, _>) =
        fields.into_iter().partition(|(key, _)| matches!(key.as_str(), "message_id" | "date" | "chat"));
    let mut known = required.clone();
    for (key, mut field) in optional {
        match (key.as_str(), &mut field) {
            ("reply_to_message", _) => field = known_message(field),
            ("entities" | "caption_entities", Value::Array(entities)) => {
                entities.retain(|entity| <MessageEntity as serde::Deserialize>::deserialize(entity).is_ok());
            }
            _ => {}
        }
        let mut alone = required.clone();
        alone.insert(key.clone(), field.clone());
        if serde_json::from_value::<Message>(Value::Object(alone)).is_ok() {
            known.insert(key, field);
        }
    }
    Value::Object(known)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing;
    use serde_json::json;

    fn with(mut message: Value, fields: Value) -> Value {
        for (key, field) in fields.as_object().unwrap() {
            message[key] = field.clone();
        }
        message
    }

    #[test]
    fn an_unknown_detail_does_not_cost_the_message() {
        let command = with(
            testing::message(5, "/tip 5", true),
            json!({
                "entities": [{ "type": "bot_command", "offset": 0, "length": 4 }, { "type": "hologram", "offset": 5 }],
                "sticker": { "from": "the future" },
                "reply_to_message": with(testing::message(4, "hi", true), json!({ "dice": 7 })),
            }),
        );
        let update = update(json!({ "update_id": 1, "message": command })).unwrap();
        let UpdateContent::Message(message) = update.content else { panic!("not a message") };
        assert_eq!(message.text.as_deref(), Some("/tip 5"));
        assert_eq!(message.entities.unwrap().len(), 1);
        assert!(message.sticker.is_none());
        let target = message.reply_to_message.unwrap();
        assert_eq!((target.message_id, target.from.unwrap().id), (4, 7));
    }

    #[test]
    fn a_pressed_message_is_not_taken_for_an_inaccessible_one() {
        let press = |message: Value| {
            let callback = json!({
                "id": "cb1", "from": testing::alice(), "chat_instance": "1", "data": "noop", "message": message,
            });
            let update = update(json!({ "update_id": 1, "callback_query": callback })).unwrap();
            let UpdateContent::CallbackQuery(callback) = update.content else { panic!("not a press") };
            callback.message.unwrap()
        };
        let unknown = with(testing::message(5, "menu", true), json!({ "entities": [{ "type": "hologram" }] }));
        let MaybeInaccessibleMessage::Message(message) = press(unknown) else { panic!("lost the message") };
        assert_eq!(message.text.as_deref(), Some("menu"));
        press(json!({ "message_id": 5, "date": 0, "chat": { "id": 7, "type": "private" } }));
    }

    #[test]
    fn a_message_without_its_basics_is_an_error() {
        assert!(update(json!({ "update_id": 1, "message": { "message_id": "x" } })).is_err());
        assert!(update(json!({ "update_id": 1, "message": 5 })).is_err());
        assert!(message(json!("text")).is_err());
        assert_eq!(message(testing::message(5, "hi", false)).unwrap().message_id, 5);
    }
}
