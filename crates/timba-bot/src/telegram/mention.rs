//! Who a command names: people picked from Telegram's mention list and typed `@usernames`.
//!
//! Telegram counts positions in UTF-16 units, so all positions here do too.

use std::collections::BTreeSet;
use std::ops::Range;

use frankenstein::methods::GetChatMemberParams;
use frankenstein::types::{ChatMember, Message, MessageEntity, MessageEntityType, User};
use frankenstein::AsyncTelegramApi;
use timba_runtime::env::js_trim;
use timba_runtime::error;

use super::Ctx;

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

fn is_space(character: char) -> bool {
    character == '\u{feff}' || (character.is_whitespace() && character != '\u{85}')
}

/// The words of a text with their UTF-16 positions.
fn words(text: &str) -> Vec<Word> {
    let mut words: Vec<Word> = Vec::new();
    let mut inside = false;
    let mut at = 0;
    for character in text.chars() {
        let end = at + character.len_utf16();
        if is_space(character) {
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
        let label = if js_trim(&marked).is_empty() { user.first_name.clone() } else { marked };
        return Some(Named { who: Who::Picked(Box::new(user.clone())), label: Some(label) });
    }
    (entity.type_field == MessageEntityType::Mention && !marked.is_empty())
        .then(|| Named { who: Who::Username(marked.clone()), label: Some(marked) })
}

fn is_typed_name(word: &Word, position: usize) -> bool {
    position > 0 && word.text.starts_with('@') && word.text.len() > 1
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
    let named = Named { who: Who::Username(word.text.clone()), label: None };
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
        let is_name_character =
            |character: char| character.is_alphabetic() || character.is_numeric() || matches!(character, '_' | '@');
        let pieces: Vec<&str> =
            unmarked.split(|c| !is_name_character(c)).filter(|piece| !matches!(*piece, "" | "@")).collect();
        let typed = if pieces.iter().all(|piece| piece.starts_with('@')) { pieces } else { vec![word.text.as_str()] };
        for username in typed {
            found.push((position, Named { who: Who::Username(username.to_string()), label: None }));
        }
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
    Bot,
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
    if matches!(&named.who, Who::Picked(user) if user.is_bot) {
        return Resolved::Bot;
    }
    let member = match ctx.chat_id() {
        Some(chat_id) => {
            let params = GetChatMemberParams::builder().chat_id(chat_id).user_id(id).build();
            // Without an answer a picked account is still sure, and a typed one is refused below.
            ctx.tg.get_chat_member(&params).await.ok().map(|answer| member_user(answer.result))
        }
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

fn member_user(member: ChatMember) -> User {
    match member {
        ChatMember::Creator(member) => member.user,
        ChatMember::Administrator(member) => member.user,
        ChatMember::Member(member) => member.user,
        ChatMember::Restricted(member) => member.user,
        ChatMember::Left(member) => member.user,
        ChatMember::Kicked(member) => member.user,
    }
}
