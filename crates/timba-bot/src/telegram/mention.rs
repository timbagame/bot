//! Who a command names: people picked from Telegram's mention list and typed `@usernames`.
//!
//! Telegram counts positions in UTF-16 units, so all positions here do too.

use std::collections::BTreeSet;
use std::ops::Range;

use frankenstein::types::{Message, MessageEntity, MessageEntityType, User};
use timba_protocol::schema::is_js_whitespace;
use timba_runtime::env::js_trim;
use timba_runtime::error;

use super::display::escape_html;
use super::{harmless, is_shared_account, without_joiners, Ctx};
use crate::store::games::Games;

/// Someone a command names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Who {
    /// Picked from the mention list, which gives the account.
    Picked(Box<User>),
    /// A typed or marked `@username`, which must be looked up.
    Username(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Named {
    pub who: Who,
    /// The text of the mention, or the first name of who was picked. A typed name has none.
    pub label: Option<String>,
}

impl Named {
    /// The `@username` to show or store: the picked person's own, or the marked one.
    pub fn username(&self) -> Option<String> {
        match &self.who {
            Who::Username(username) => Some(username.clone()),
            Who::Picked(user) => match user.username.as_deref().filter(|username| !username.is_empty()) {
                Some(username) => Some(format!("@{username}")),
                None => self.label.clone().filter(|label| label.starts_with('@')),
            },
        }
    }
}

/// The words of a command that name nobody.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rest {
    pub args: Vec<String>,
    /// Where each of them is among all the words.
    pub positions: Vec<usize>,
}

/// A username as Telegram compares them: without the `@`, in lower case.
pub fn normalize_username(username: &str) -> String {
    let username = js_trim(username);
    username.strip_prefix('@').unwrap_or(username).to_lowercase()
}

struct Word {
    text: String,
    span: Range<usize>,
}

/// The words of a text with their UTF-16 positions.
fn words(text: &str) -> Vec<Word> {
    let mut words: Vec<Word> = Vec::new();
    let mut inside = false;
    let mut at = 0;
    for character in text.chars() {
        let end = at + character.len_utf16();
        if is_js_whitespace(character) {
            inside = false;
        } else {
            match words.last_mut().filter(|_| inside) {
                Some(word) => {
                    word.text.push(character);
                    word.span.end = end;
                }
                None => words.push(Word { text: character.to_string(), span: at..end }),
            }
            inside = true;
        }
        at = end;
    }
    words
}

fn slice(text: &str, span: Range<usize>) -> String {
    let units: Vec<u16> = text.encode_utf16().skip(span.start).take(span.len()).collect();
    String::from_utf16_lossy(&units)
}

fn span(entity: &MessageEntity) -> Range<usize> {
    let start = usize::from(entity.offset);
    start..start + usize::from(entity.length)
}

/// Who an entity names, or `None` for formatting, links and commands.
fn person(entity: &MessageEntity, text: &str) -> Option<Named> {
    let marked = slice(text, span(entity));
    if let Some(user) = &entity.user {
        let label = if marked.chars().all(is_js_whitespace) { user.first_name.clone() } else { marked };
        return Some(Named { who: Who::Picked(Box::new(user.clone())), label: Some(label) });
    }
    (entity.type_field == MessageEntityType::Mention && !marked.is_empty())
        .then(|| Named { who: Who::Username(marked.clone()), label: Some(marked) })
}

fn is_typed_name(word: &Word, position: usize) -> bool {
    position > 0 && word.text.starts_with('@') && word.text.len() > 1
}

/// People copy names from messages.
fn typed(username: &str) -> Named {
    Named { who: Who::Username(without_joiners(username)), label: None }
}

fn rest(words: &[Word], removed: &BTreeSet<usize>) -> Rest {
    let kept = words.iter().enumerate().filter(|(position, _)| !removed.contains(position));
    let (positions, args) = kept.map(|(position, word)| (position, word.text.clone())).unzip();
    Rest { args, positions }
}

/// The one person a command names: the first from the mention list or marked by Telegram, else
/// the first typed word that starts with `@`.
pub fn named_user(message: &Message) -> Option<(Named, Rest)> {
    let text = message.text.as_deref().unwrap_or_default();
    let words = words(text);
    for entity in message.entities.iter().flatten() {
        if let Some(named) = person(entity, text) {
            let marked = span(entity);
            // A mention covers its words and the one where it starts, but never the command.
            let removed = words.iter().enumerate().skip(1).filter(|(_, word)| overlaps(&word.span, &marked));
            return Some((named, rest(&words, &removed.map(|(position, _)| position).collect())));
        }
    }
    let (position, word) = words.iter().enumerate().find(|(position, word)| is_typed_name(word, *position))?;
    let named = typed(&word.text);
    Some((named, rest(&words, &BTreeSet::from([position]))))
}

fn overlaps(word: &Range<usize>, marked: &Range<usize>) -> bool {
    word.start < marked.end && word.end > marked.start
}

/// Everyone a command names, in the order of the text. A word can hold several names, such as
/// `@ana,@bob`. When a word mixes a name with anything else (`@ana,usdc`), the whole word is a
/// name that nobody has, so nothing the user wrote is dropped in silence.
pub fn named_users(message: &Message) -> Option<(Vec<Named>, Rest)> {
    let text = message.text.as_deref().unwrap_or_default();
    let words = words(text);
    let mut found: Vec<(usize, Named)> = Vec::new();
    let mut marked: Vec<Range<usize>> = Vec::new();
    for entity in message.entities.iter().flatten() {
        if let Some(named) = person(entity, text) {
            let covered = span(entity);
            // Someone whose mention covers no word goes last and removes nothing.
            let position = words.iter().position(|word| overlaps(&word.span, &covered)).unwrap_or(words.len());
            found.push((position, named));
            marked.push(covered);
        }
    }
    let mut removed = BTreeSet::new();
    for (position, word) in words.iter().enumerate().skip(1) {
        let mut at = word.span.start;
        let unmarked: String = word
            .text
            .chars()
            .map(|character| {
                let unit = at;
                at += character.len_utf16();
                if marked.iter().any(|marked| marked.contains(&unit)) {
                    ' '
                } else {
                    character
                }
            })
            .collect();
        if unmarked == word.text && !is_typed_name(word, position) {
            continue;
        }
        let unmarked = without_joiners(&unmarked);
        let is_name_character =
            |character: char| character.is_alphabetic() || character.is_numeric() || matches!(character, '_' | '@');
        let pieces: Vec<&str> =
            unmarked.split(|c| !is_name_character(c)).filter(|piece| !matches!(*piece, "" | "@")).collect();
        let names = if pieces.iter().all(|piece| piece.starts_with('@')) { pieces } else { vec![word.text.as_str()] };
        found.extend(names.into_iter().map(|username| (position, typed(username))));
        removed.insert(position);
    }
    found.sort_by_key(|(position, _)| *position);
    let named: Vec<_> = found.into_iter().map(|(_, named)| named).collect();
    (!named.is_empty()).then(|| (named, rest(&words, &removed)))
}

/// Replaces one word of a command, and moves the mentions after it along.
pub fn replace_word(message: &Message, position: usize, value: &str) -> Option<Message> {
    let text = message.text.as_deref()?;
    let span = words(text).get(position)?.span.clone();
    let mut changed = message.clone();
    let length = text.encode_utf16().count();
    changed.text = Some(format!("{}{value}{}", slice(text, 0..span.start), slice(text, span.end..length)));
    let grown = value.encode_utf16().count();
    for entity in changed.entities.iter_mut().flatten() {
        let offset = usize::from(entity.offset);
        if offset >= span.end {
            entity.offset = u16::try_from(offset - span.len() + grown).ok()?;
        }
    }
    Some(changed)
}

/// Usernames the bot has seen.
pub trait UsernameDirectory: Sync {
    fn find(&self, username: &str) -> anyhow::Result<Option<u64>>;
    /// Forgets that this account has this username.
    fn forget(&self, username: &str, user_id: u64) -> anyhow::Result<()>;
}

impl UsernameDirectory for Games {
    fn find(&self, username: &str) -> anyhow::Result<Option<u64>> {
        Ok(self.telegram_id_by_username(username)?.and_then(|id| id.parse().ok()))
    }

    fn forget(&self, username: &str, user_id: u64) -> anyhow::Result<()> {
        Ok(self.delete_username(&normalize_username(username), &user_id.to_string())?)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Resolved {
    User {
        id: u64,
        /// Telegram's details about them, when it has any.
        user: Option<Box<User>>,
        /// They are in this chat, as far as Telegram says.
        is_member: bool,
    },
    /// Nobody the bot has seen has this username.
    Unknown {
        username: String,
    },
    /// Reading the usernames failed, which says nothing about whether they exist.
    LookupFailed {
        username: String,
    },
    /// The username may belong to someone else now.
    NotVerified {
        username: String,
    },
    Sender,
    /// Also an account that Telegram uses for many people.
    Bot,
}

/// What to say about a username that is [`Resolved::NotVerified`], as HTML.
pub fn not_verified_text(username: &str) -> String {
    let username = escape_html(&harmless(username));
    format!(
        "I couldn't verify <code>{username}</code>. Reply to their message or pick them from Telegram's mention list."
    )
}

/// Finds the account of someone a command names. A typed username must still belong to the
/// account that Telegram returns, because usernames change owners.
pub async fn resolve(ctx: &Ctx, named: &Named, sender: u64, directory: &dyn UsernameDirectory) -> Resolved {
    let lookup_failed = |username: &str, error: anyhow::Error| {
        error!("Could not look up a username: {error:#}");
        Resolved::LookupFailed { username: username.to_string() }
    };
    let id = match &named.who {
        Who::Picked(user) => user.id,
        Who::Username(username) => match directory.find(username) {
            Ok(Some(id)) => id,
            Ok(None) => return Resolved::Unknown { username: username.clone() },
            Err(error) => return lookup_failed(username, error),
        },
    };
    if id == sender {
        return Resolved::Sender;
    }
    if is_shared_account(id) || matches!(&named.who, Who::Picked(user) if user.is_bot) {
        return Resolved::Bot;
    }
    let member = match ctx.chat_id() {
        // Without an answer a picked account is still sure, and a typed one is refused below.
        Some(chat_id) => ctx.tg.chat_member(chat_id, id).await.ok(),
        None => None,
    };
    if member.as_ref().is_some_and(|user| user.is_bot) {
        return Resolved::Bot;
    }
    match &named.who {
        Who::Picked(user) => Resolved::User { id, user: Some(user.clone()), is_member: member.is_some() },
        Who::Username(username) => {
            let not_verified = Resolved::NotVerified { username: username.clone() };
            let Some(member) = member.filter(|member| member.id == id) else { return not_verified };
            let current = member.username.as_deref().unwrap_or_default();
            if normalize_username(current) != normalize_username(username) {
                return directory
                    .forget(username, id)
                    .map_or_else(|error| lookup_failed(username, error), |()| not_verified);
            }
            Resolved::User { id, user: Some(Box::new(member)), is_member: true }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telegram::parse;
    use crate::testing::{alice, message, test_app, TestApp};
    use serde_json::{json, Value};
    use std::sync::Mutex;

    /// The answer of the TypeScript bot for someone, see `fixtures/mentions.json`.
    fn person(named: &Named) -> Value {
        let user = match &named.who {
            Who::Picked(user) => Some(user.id),
            Who::Username(_) => None,
        };
        json!({ "user": user, "username": named.username(), "label": named.label })
    }

    #[test]
    fn finds_whom_the_typescript_bot_finds() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("../../fixtures/mentions.json")).unwrap();
        for case in &cases {
            let mut command = message(5, "", true);
            command["text"] = case["message"]["text"].clone();
            command["entities"] = case["message"]["entities"].clone();
            let command = parse::message(command).unwrap();
            if case["one_is_wrong"] == false {
                let one = named_user(&command).map_or(Value::Null, |(named, rest)| {
                    let mut one = person(&named);
                    one["args"] = json!(rest.args);
                    one["positions"] = json!(rest.positions);
                    one
                });
                assert_eq!(one, case["one"], "{case}");
            }
            let many = named_users(&command).map_or(Value::Null, |(named, rest)| {
                let users: Vec<_> = named.iter().map(person).collect();
                json!({ "users": users, "args": rest.args, "positions": rest.positions })
            });
            assert_eq!(many, case["many"], "{case}");
            let position = case["replaced"]["position"].as_u64().unwrap() as usize;
            let replaced = replace_word(&command, position, "replacement").unwrap();
            let offsets: Vec<_> = replaced.entities.unwrap().iter().map(|entity| entity.offset).collect();
            let replaced = json!({ "position": position, "text": replaced.text, "offsets": offsets });
            assert_eq!(replaced, case["replaced"], "{case}");
        }
        assert_eq!(cases.len(), 500);
    }

    fn command(text: &str, entities: Value) -> Message {
        let mut command = message(5, text, true);
        command["entities"] = entities;
        parse::message(command).unwrap()
    }

    #[test]
    fn a_mention_removes_only_the_words_it_touches() {
        let entity = json!([{ "type": "mention", "offset": 6, "length": 4 }]);
        let (named, rest) = named_user(&command("/tip (@ana) 5", entity)).unwrap();
        assert_eq!(named.username().as_deref(), Some("@ana"));
        assert_eq!(rest, Rest { args: vec!["/tip".into(), "5".into()], positions: vec![0, 2] });
        let far = json!([{ "type": "mention", "offset": 400, "length": 4 }]);
        assert_eq!(named_user(&command("/tip 5", far.clone())), None);
        assert_eq!(named_users(&command("/tip 5", far)), None);
        let picked = json!([{ "type": "text_mention", "offset": 400, "length": 4, "user": alice() }]);
        let (named, rest) = named_users(&command("/tip 5 @bob", picked)).unwrap();
        assert_eq!(named.iter().map(|named| named.label.as_deref()).collect::<Vec<_>>(), [None, Some("Alice")]);
        assert_eq!(rest.args, ["/tip", "5"]);
    }

    #[test]
    fn a_mention_that_ends_or_starts_with_a_space_keeps_the_words_beside_it() {
        let picked =
            |offset, length| json!([{ "type": "text_mention", "offset": offset, "length": length, "user": alice() }]);
        for (offset, length, left) in [(5, 4, ["/tip", "Bob", "5"]), (8, 4, ["/tip", "Ana", "5"])] {
            let command = command("/tip Ana Bob 5", picked(offset, length));
            assert_eq!(named_user(&command).unwrap().1.args, left);
            assert_eq!(named_users(&command).unwrap().1.args, left);
        }
    }

    #[test]
    fn a_name_that_somebody_copied_from_a_list_is_a_name() {
        let command = command("/tip @\u{2060}ana,@\u{2060}bob 5", json!([]));
        let (named, rest) = named_users(&command).unwrap();
        assert_eq!(named, [typed("@ana"), typed("@bob")]);
        assert_eq!(rest, Rest { args: vec!["/tip".into(), "5".into()], positions: vec![0, 2] });
        let command = self::command("/tip @\u{2060}ana 5", json!([]));
        assert_eq!(named_user(&command).unwrap(), (typed("@ana"), rest));
        // Together with a mention that Telegram marked.
        let marked = json!([{ "type": "mention", "offset": 5, "length": 4 }]);
        let command = self::command("/ga @ana,@\u{2060}bob,x 5", marked);
        let named = named_users(&command).unwrap().0;
        assert_eq!(named[1], typed("@ana,@bob,x"), "a word with anything else is no name");
    }

    #[test]
    fn the_command_itself_names_nobody() {
        let odd = command("@ana 5", json!([]));
        assert_eq!((named_user(&odd), named_users(&odd)), (None, None));
    }

    #[test]
    fn a_word_that_is_not_there_cannot_be_replaced() {
        assert!(replace_word(&command("/tip 5", json!([])), 2, "x").is_none());
        let far = command("/tip 5", json!([{ "type": "bold", "offset": 65535, "length": 1 }]));
        assert!(replace_word(&far, 1, "longer").is_none(), "the place of the entity does not fit");
        assert_eq!(replace_word(&far, 1, "6").unwrap().text.as_deref(), Some("/tip 6"));
    }

    #[test]
    fn usernames_compare_without_case_and_sign() {
        assert_eq!(normalize_username(" @Ana_1 "), "ana_1");
        assert_eq!(normalize_username("@@ana"), "@ana");
        assert_eq!(normalize_username("ANA"), "ana");
    }

    /// Knows `@ana` as 50 and `@me` as 7, who sends the messages.
    #[derive(Default)]
    struct Directory {
        fails: bool,
        forgotten: Mutex<Vec<(String, u64)>>,
    }

    impl UsernameDirectory for Directory {
        fn find(&self, username: &str) -> anyhow::Result<Option<u64>> {
            Ok(match username {
                "@ana" => Some(50),
                "@me" => Some(7),
                "@broken" => anyhow::bail!("the database is locked"),
                _ => None,
            })
        }

        fn forget(&self, username: &str, user_id: u64) -> anyhow::Result<()> {
            anyhow::ensure!(!self.fails, "the database is locked");
            self.forgotten.lock().unwrap().push((username.to_string(), user_id));
            Ok(())
        }
    }

    fn user(id: u64, username: Option<&str>, is_bot: bool) -> Box<User> {
        Box::new(
            User::builder()
                .id(id)
                .is_bot(is_bot)
                .first_name("Ana")
                .maybe_username(username.map(str::to_string))
                .build(),
        )
    }

    fn is_member(test: &TestApp, status: &str, user: &User) {
        test.tg.answer("getChatMember", Ok(json!({ "ok": true, "result": { "status": status, "user": user } })));
    }

    #[tokio::test]
    async fn a_typed_name_must_still_belong_to_its_account() {
        let test = test_app();
        let ctx = test.message("/tip @ana 5", true);
        let directory = Directory::default();
        let ana = user(50, Some("Ana"), false);
        for status in ["creator", "administrator", "member", "restricted", "left", "kicked"] {
            is_member(&test, status, &ana);
            let found = resolve(&ctx, &typed("@ana"), 7, &directory).await;
            assert_eq!(found, Resolved::User { id: 50, user: Some(ana.clone()), is_member: true }, "{status}");
        }
        assert_eq!(test.tg.calls("getChatMember")[0], json!({ "chat_id": -100, "user_id": 50 }));
        let not_verified = Resolved::NotVerified { username: "@ana".into() };
        assert_eq!(
            not_verified_text("@a<na"),
            "I couldn't verify <code>@a&lt;na</code>. Reply to their message or pick them from Telegram's mention list."
        );
        is_member(&test, "member", &user(51, Some("ana"), false));
        assert_eq!(resolve(&ctx, &typed("@ana"), 7, &directory).await, not_verified);
        test.tg.refuse("getChatMember", 400, "Bad Request: user not found");
        assert_eq!(resolve(&ctx, &typed("@ana"), 7, &directory).await, not_verified);
        assert!(directory.forgotten.lock().unwrap().is_empty(), "nobody said that the name changed");
        is_member(&test, "member", &user(50, Some("ana2"), false));
        assert_eq!(resolve(&ctx, &typed("@ana"), 7, &directory).await, not_verified);
        is_member(&test, "member", &user(50, None, false));
        assert_eq!(resolve(&ctx, &typed("@ana"), 7, &directory).await, not_verified);
        assert_eq!(*directory.forgotten.lock().unwrap(), [("@ana".to_string(), 50), ("@ana".to_string(), 50)]);
        is_member(&test, "member", &user(50, None, false));
        let failing = Directory { fails: true, ..Directory::default() };
        let failed = resolve(&ctx, &typed("@ana"), 7, &failing).await;
        assert_eq!(failed, Resolved::LookupFailed { username: "@ana".into() });
    }

    #[tokio::test]
    async fn a_picked_person_needs_no_check() {
        let test = test_app();
        let ctx = test.message("/tip Ana 5", true);
        let picked = |user: &User| Named { who: Who::Picked(Box::new(user.clone())), label: None };
        let ana = user(50, None, false);
        test.tg.refuse("getChatMember", 400, "Bad Request: user not found");
        let found = resolve(&ctx, &picked(&ana), 7, &Directory::default()).await;
        assert_eq!(found, Resolved::User { id: 50, user: Some(ana.clone()), is_member: false });
        is_member(&test, "member", &ana);
        let found = resolve(&ctx, &picked(&ana), 7, &Directory::default()).await;
        assert_eq!(found, Resolved::User { id: 50, user: Some(ana.clone()), is_member: true });
        is_member(&test, "member", &user(50, None, true));
        assert_eq!(resolve(&ctx, &picked(&ana), 7, &Directory::default()).await, Resolved::Bot);
        assert_eq!(resolve(&ctx, &picked(&user(50, None, true)), 7, &Directory::default()).await, Resolved::Bot);
        assert_eq!(resolve(&ctx, &picked(&user(7, None, false)), 7, &Directory::default()).await, Resolved::Sender);
        assert_eq!(test.tg.calls("getChatMember").len(), 3);
        let nowhere = test.ctx(json!({ "update_id": 1, "callback_query": {
            "id": "cb1", "from": alice(), "chat_instance": "1", "inline_message_id": "i",
        }}));
        let found = resolve(&nowhere, &picked(&ana), 7, &Directory::default()).await;
        assert_eq!(found, Resolved::User { id: 50, user: Some(ana), is_member: false });
    }

    #[tokio::test]
    async fn an_account_of_many_people_is_like_a_bot() {
        let test = test_app();
        let ctx = test.message("/tip Telegram 5", true);
        let games = &test.app.stores.games;
        for (id, name) in [(1_087_968_824, "GroupAnonymousBot"), (136_817_688, "Channel_Bot"), (777_000, "news")] {
            let picked = Named { who: Who::Picked(user(id, None, false)), label: None };
            assert_eq!(resolve(&ctx, &picked, 7, games).await, Resolved::Bot, "{id}");
            games.save_username(name, &id.to_string(), None, 1).unwrap();
            assert_eq!(resolve(&ctx, &typed(&format!("@{name}")), 7, games).await, Resolved::Bot, "{id}");
        }
        assert!(test.tg.methods().is_empty(), "Telegram knows nothing more about it");
    }

    #[tokio::test]
    async fn an_unknown_name_is_not_a_failed_lookup() {
        let test = test_app();
        let ctx = test.message("/tip @x 5", true);
        let resolve = async |name: &str| resolve(&ctx, &typed(name), 7, &Directory::default()).await;
        assert_eq!(resolve("@x").await, Resolved::Unknown { username: "@x".into() });
        assert_eq!(resolve("@broken").await, Resolved::LookupFailed { username: "@broken".into() });
        assert_eq!(resolve("@me").await, Resolved::Sender);
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test]
    async fn the_database_is_a_directory() {
        let test = test_app();
        let games = &test.app.stores.games;
        games.save_username("Bob", "8", Some("@Bob"), 1).unwrap();
        let directory: &dyn UsernameDirectory = games;
        assert_eq!(directory.find("@bob").unwrap(), Some(8));
        directory.forget("@Bob", 9).unwrap();
        assert_eq!(directory.find("bob").unwrap(), Some(8), "it belongs to someone else");
        directory.forget("@Bob", 8).unwrap();
        assert_eq!(directory.find("bob").unwrap(), None);
    }
}
