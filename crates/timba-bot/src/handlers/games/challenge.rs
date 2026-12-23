//! Whom a coinflip challenges: the people it names, or the author of the message that it answers.

use frankenstein::types::{Message, User};
use timba_protocol::schema::is_js_whitespace;

use super::command::{asks_for, Refusal, Wish};
use super::player_limit;
use crate::format::name_html;
use crate::games::ChallengedPlayer;
use crate::telegram::display::display_name;
use crate::telegram::mention::{
    named_users, normalize_username, not_verified_text, resolve, Named, Resolved, Rest, Who,
};
use crate::telegram::{answered, author, Ctx};

/// The message of a game mentions each of them, so they stay few.
const MOST_PEOPLE: usize = 5;

const YOURSELF: &str = "You can't challenge yourself.";
const A_BOT: &str = "You can't challenge a bot.";
const REPLY_OR_NAME: &str = "To challenge someone, reply to their message or name them without replying.";
const OTHER_PLACE: &str = "To challenge someone, reply to their message in this chat and topic.";
const ONLY_IN_GROUPS: &str = "Challenges only work in groups.";
const REPLY_NEEDS_AMOUNT: &str =
    "To challenge someone, reply to their message with <code>/cf &lt;amount&gt; [TOKEN]</code>.";
const NAME_NEEDS_AMOUNT: &str = "To challenge someone by name, use <code>/cf &lt;amount&gt; [TOKEN] @username</code>.";
/// One reply cannot challenge several people, so this is the way to a challenge for all of them.
const USE_THE_BOT: &str = "Ask them to use the bot here, then try again.";

/// A coinflip command without the names in it.
#[derive(Debug, PartialEq)]
pub struct Invitation {
    pub words: Vec<String>,
    /// Empty when everybody can join.
    pub players: Vec<ChallengedPlayer>,
}

/// The words of a command, itself first.
pub fn words(message: &Message) -> Vec<String> {
    let text = message.text.as_deref().unwrap_or_default();
    text.split(is_js_whitespace).filter(|word| !word.is_empty()).map(str::to_string).collect()
}

/// Reads whom a command invites. The error is the reply for the user.
pub async fn read(ctx: &Ctx, message: &Message, creator: u64) -> Result<Invitation, Refusal> {
    let named = named_users(message);
    let Some((answered, replied)) = answered(message).and_then(|answered| Some((answered, answered.from.as_deref()?)))
    else {
        return match named {
            Some((people, rest)) => {
                Ok(Invitation { players: named_players(ctx, people, &rest, creator).await?, words: rest.args })
            }
            // Nobody here is the author of a message from another chat or topic.
            None if message.external_reply.is_some() => Err(OTHER_PLACE.into()),
            None => Ok(Invitation { words: words(message), players: Vec::new() }),
        };
    };
    let is_person = author(answered).is_some();
    if let Some((people, _)) = &named {
        // A reply challenges only the author of its message, so nobody else can be named.
        if !is_person {
            return Err(REPLY_OR_NAME.into());
        }
        if replied.is_bot {
            return Err(A_BOT.into());
        }
        if replied.id == creator {
            return Err(YOURSELF.into());
        }
        if !people.iter().all(|person| names(person, replied)) {
            return Err(REPLY_OR_NAME.into());
        }
    }
    let words = named.map_or_else(|| words(message), |(_, rest)| rest.args);
    // An answer to a bot, a channel or oneself is a game for everybody.
    let is_challenge = is_person && !replied.is_bot && replied.id != creator;
    if !is_challenge {
        return Ok(Invitation { words, players: Vec::new() });
    }
    if matches!(asks_for(&words), Wish::Menu { .. }) {
        return Err(Refusal::Html(REPLY_NEEDS_AMOUNT.into()));
    }
    Ok(Invitation { words, players: vec![player(replied.id, Some(replied), "Player")] })
}

/// Whether a command is about someone in particular: it names somebody, or answers a person or a
/// message of another place. For a chain without challenges.
pub fn invites_someone(message: &Message, creator: u64) -> bool {
    let is_person = |answered: &Message| author(answered).is_some_and(|user| !user.is_bot && user.id != creator);
    message.external_reply.is_some() || named_users(message).is_some() || answered(message).is_some_and(is_person)
}

fn player(id: u64, user: Option<&User>, fallback: &str) -> ChallengedPlayer {
    ChallengedPlayer { telegram_id: id.to_string(), display_name: display_name(user, fallback) }
}

/// Whether a command names this account.
fn names(named: &Named, user: &User) -> bool {
    if let Who::Picked(picked) = &named.who {
        return picked.id == user.id;
    }
    let username = normalize_username(user.username.as_deref().unwrap_or_default());
    !username.is_empty() && named.username().is_some_and(|named| normalize_username(&named) == username)
}

async fn named_players(
    ctx: &Ctx,
    people: Vec<Named>,
    rest: &Rest,
    creator: u64,
) -> Result<Vec<ChallengedPlayer>, Refusal> {
    if !ctx.is_group() {
        return Err(ONLY_IN_GROUPS.into());
    }
    if matches!(asks_for(&rest.args), Wish::Menu { .. }) {
        return Err(Refusal::Html(NAME_NEEDS_AMOUNT.into()));
    }
    let mut keys = Vec::new();
    let mut different = Vec::new();
    for person in people {
        let key = key(&person);
        if !keys.contains(&key) {
            keys.push(key);
            different.push(person);
        }
    }
    // The creator also has a seat.
    let most = MOST_PEOPLE.min(player_limit(&ctx.app).saturating_sub(1) as usize);
    if different.len() > most {
        let people = if most == 1 { "person" } else { "people" };
        return Err(Refusal::Html(format!("You can challenge up to {most} {people} at once.")));
    }
    let mut players: Vec<ChallengedPlayer> = Vec::new();
    for person in &different {
        let player = named_player(ctx, person, creator, different.len() > 1).await.map_err(Refusal::Html)?;
        if !players.iter().any(|other| other.telegram_id == player.telegram_id) {
            players.push(player);
        }
    }
    Ok(players)
}

/// Someone from the mention list and the same username typed are one person.
fn key(person: &Named) -> String {
    match &person.who {
        Who::Picked(user) if user.username.is_none() => user.id.to_string(),
        Who::Picked(user) => format!("@{}", normalize_username(user.username.as_deref().unwrap_or_default())),
        Who::Username(username) => format!("@{}", normalize_username(username)),
    }
}

/// `several` says that the command also names other people.
async fn named_player(ctx: &Ctx, named: &Named, creator: u64, several: bool) -> Result<ChallengedPlayer, String> {
    let code = |username: String| format!("<code>{}</code>", name_html(&username));
    Err(match resolve(ctx, named, creator, &ctx.app.stores.games).await {
        Resolved::User { id, user, .. } => {
            let fallback = named.username().unwrap_or_else(|| "Player".into());
            return Ok(player(id, user.as_deref(), &fallback));
        }
        Resolved::Unknown { username } if several => {
            format!("I don't know who {} is yet. {USE_THE_BOT}", code(username))
        }
        Resolved::Unknown { username } => {
            format!("I don't know who {} is. Reply to one of their messages to challenge them.", code(username))
        }
        Resolved::NotVerified { username } if several => {
            format!("I couldn't verify {}. {USE_THE_BOT}", code(username))
        }
        Resolved::NotVerified { username } => not_verified_text(&username),
        Resolved::LookupFailed { username } if several => {
            format!("I couldn't look up {}. Try again.", code(username))
        }
        Resolved::LookupFailed { username } => {
            format!("I couldn't look up {}. Try again, or reply to one of their messages.", code(username))
        }
        Resolved::Sender => YOURSELF.into(),
        Resolved::Bot => A_BOT.into(),
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use timba_protocol::contracts::OracleAccount;

    use super::*;
    use crate::games::testing::table;
    use crate::handlers::games::testing::{challenged, damage};
    use crate::testing::{alice, message, test_app, TestApp};

    fn bob() -> Value {
        json!({ "id": 8, "is_bot": false, "first_name": "Bob", "username": "bob" })
    }

    fn html(text: &str) -> Refusal {
        Refusal::Html(text.into())
    }

    async fn invited(test: &TestApp, text: &str, fields: Value) -> Result<Invitation, Refusal> {
        let mut command = message(5, text, true);
        command.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        let ctx = test.ctx(json!({ "update_id": 1, "message": command }));
        read(&ctx, ctx.message().unwrap(), 7).await
    }

    /// A message that answers one of this author.
    fn answering(from: Value) -> Value {
        let mut answered = message(4, "hi", true);
        answered["from"] = from;
        json!({ "reply_to_message": answered })
    }

    fn picked(users: &[(u16, u16, Value)]) -> Value {
        let entity = |(offset, length, user): &(u16, u16, Value)| json!({ "type": "text_mention", "offset": offset, "length": length, "user": user });
        json!({ "entities": users.iter().map(entity).collect::<Vec<_>>() })
    }

    fn invitation(words: &[&str], players: Vec<ChallengedPlayer>) -> Invitation {
        Invitation { words: words.iter().map(|word| word.to_string()).collect(), players }
    }

    /// The next lookup of a member finds this person.
    fn member(test: &TestApp, user: Value) {
        test.tg.answer("getChatMember", Ok(json!({ "ok": true, "result": { "status": "member", "user": user } })));
    }

    #[tokio::test]
    async fn a_game_without_names_is_for_everybody() {
        let test = test_app();
        let everybody = Ok(invitation(&["/cf", "10", "TIMBA"], Vec::new()));
        assert_eq!(invited(&test, "/cf  10\nTIMBA", json!({})).await, everybody);
        let mut channel = answering(json!({ "id": 9, "is_bot": false, "first_name": "Channel" }));
        channel["reply_to_message"]["sender_chat"] = json!({ "id": -5, "type": "channel", "title": "News" });
        let bot = json!({ "id": 9, "is_bot": true, "first_name": "Bot" });
        let shared = answering(json!({ "id": 777_000, "is_bot": false, "first_name": "Telegram" }));
        for open_to_all in [channel, answering(bot), answering(alice()), shared] {
            assert_eq!(invited(&test, "/cf 10 TIMBA", open_to_all.clone()).await, everybody, "{open_to_all}");
        }
        assert_eq!(invited(&test, "/cf", answering(alice())).await, Ok(invitation(&["/cf"], Vec::new())));
        assert!(test.tg.methods().is_empty());
    }

    #[tokio::test]
    async fn an_answer_challenges_its_author() {
        let test = test_app();
        let bob = challenged(8, "@bob");
        let answer = answering(self::bob());
        assert_eq!(invited(&test, "/cf 10", answer.clone()).await, Ok(invitation(&["/cf", "10"], vec![bob.clone()])));
        let nameless = answering(json!({ "id": 8, "is_bot": false, "first_name": " " }));
        let player = challenged(8, "Player");
        assert_eq!(invited(&test, "/cf 10", nameless).await, Ok(invitation(&["/cf", "10"], vec![player])));
        for menu in ["/cf", "/cf TIMBA"] {
            assert_eq!(invited(&test, menu, answer.clone()).await, Err(html(REPLY_NEEDS_AMOUNT)));
        }
        // Naming the same person changes nothing.
        let named = invited(&test, "/cf 10 @BOB", answer.clone()).await;
        assert_eq!(named, Ok(invitation(&["/cf", "10"], vec![bob.clone()])));
        let mut picked = picked(&[(7, 3, self::bob())]);
        picked.as_object_mut().unwrap().extend(answer.as_object().unwrap().clone());
        assert_eq!(invited(&test, "/cf 10 Bob", picked).await, Ok(invitation(&["/cf", "10"], vec![bob])));
    }

    #[tokio::test]
    async fn an_answer_cannot_challenge_somebody_else() {
        let test = test_app();
        let mut channel = answering(bob());
        channel["reply_to_message"]["sender_chat"] = json!({ "id": -5, "type": "channel", "title": "News" });
        let bot = answering(json!({ "id": 9, "is_bot": true, "first_name": "Bot" }));
        let unnamed = answering(json!({ "id": 8, "is_bot": false, "first_name": "Bob" }));
        for (answer, refusal) in [
            (answering(bob()), REPLY_OR_NAME),
            (unnamed, REPLY_OR_NAME),
            (channel, REPLY_OR_NAME),
            (bot, A_BOT),
            (answering(alice()), YOURSELF),
        ] {
            assert_eq!(invited(&test, "/cf 10 @carol", answer).await, Err(refusal.into()));
        }
        let foreign = json!({ "external_reply": { "origin": {
            "type": "user", "date": 1, "sender_user": bob(),
        }}});
        assert_eq!(invited(&test, "/cf 10", foreign).await, Err(OTHER_PLACE.into()));
    }

    #[tokio::test]
    async fn a_command_can_be_about_someone() {
        let test = test_app();
        let about = |text: &str, fields: Value| {
            let mut command = message(5, text, true);
            command.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            let ctx = test.ctx(json!({ "update_id": 1, "message": command }));
            invites_someone(ctx.message().unwrap(), 7)
        };
        let origin = json!({ "type": "user", "date": 1, "sender_user": bob() });
        assert!(about("/cf 10", json!({ "external_reply": { "origin": origin } })));
        assert!(about("/cf 10 @bob", json!({})));
        assert!(about("/cf 10", answering(bob())));
        assert!(!about("/cf 10", json!({})));
        assert!(!about("/cf 10", answering(alice())), "the creator");
        let bot = json!({ "id": 99, "is_bot": true, "first_name": "Timba" });
        assert!(!about("/cf 10", answering(bot)));
    }

    #[tokio::test]
    async fn names_challenge_people() {
        let test = test_app();
        let games = &test.app.stores.games;
        games.save_username("bob", "8", Some("@bob"), 1).unwrap();
        let carol = json!({ "id": 9, "is_bot": false, "first_name": "Carol" });
        member(&test, bob());
        let named = invited(&test, "/cf 10 @bob", json!({})).await;
        assert_eq!(named, Ok(invitation(&["/cf", "10"], vec![challenged(8, "@bob")])));
        // Twice the same person, once from the list and once typed.
        member(&test, bob());
        member(&test, carol.clone());
        let people = picked(&[(7, 3, bob()), (16, 5, carol)]);
        let named = invited(&test, "/cf 10 Bob @bob Carol", people).await;
        let players = vec![challenged(8, "@bob"), challenged(9, "Carol")];
        assert_eq!(named, Ok(invitation(&["/cf", "10"], players)));
        // The mention does not know the username of the same account.
        let nameless = json!({ "id": 8, "is_bot": false, "first_name": "Bob" });
        member(&test, bob());
        member(&test, bob());
        let named = invited(&test, "/cf 10 @bob Bob", picked(&[(12, 3, nameless)])).await;
        assert_eq!(named.unwrap().players, [challenged(8, "@bob")]);
    }

    #[tokio::test]
    async fn two_people_without_a_username_are_two_people() {
        let test = test_app();
        let person = |id: u64, name: &str| json!({ "id": id, "is_bot": false, "first_name": name });
        let (dave, erin) = (person(10, "Dave"), person(11, "Erin"));
        member(&test, dave.clone());
        member(&test, erin.clone());
        let named = invited(&test, "/cf 10 Dave Erin", picked(&[(7, 4, dave), (12, 4, erin)])).await;
        assert_eq!(named.unwrap().players, [challenged(10, "Dave"), challenged(11, "Erin")]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_game_for_two_has_one_opponent() {
        let table = table();
        let settings = OracleAccount { max_tickets: 2, ..table.chain().settings.clone() };
        table.chain().ledger.put_oracle(&settings);
        table.test.app.games.program.oracle().await.unwrap();
        let two = invited(&table.test, "/cf 10 @bob @carol", json!({})).await;
        assert_eq!(two, Err(html("You can challenge up to 1 person at once.")));
    }

    #[tokio::test]
    async fn a_challenge_needs_a_group_an_amount_and_few_people() {
        let test = test_app();
        let ctx = test.message("/cf 10 @bob", false);
        assert_eq!(read(&ctx, ctx.message().unwrap(), 7).await, Err(ONLY_IN_GROUPS.into()));
        assert_eq!(invited(&test, "/cf @bob", json!({})).await, Err(html(NAME_NEEDS_AMOUNT)));
        assert_eq!(invited(&test, "/cf TIMBA @bob", json!({})).await, Err(html(NAME_NEEDS_AMOUNT)));
        let six = invited(&test, "/cf 10 @a1 @a2 @a3 @a4 @a5 @a6", json!({})).await;
        assert_eq!(six, Err(html("You can challenge up to 5 people at once.")));
        assert!(test.tg.methods().is_empty(), "nobody is looked up");
        let five = invited(&test, "/cf 10 @a1 @a1 @a2 @a3 @a4 @a5", json!({})).await;
        let unknown = "I don't know who <code>@a1</code> is yet. Ask them to use the bot here, then try again.";
        assert_eq!(five, Err(html(unknown)));
    }

    #[tokio::test]
    async fn somebody_who_cannot_play_is_named_in_the_refusal() {
        let test = test_app();
        let games = &test.app.stores.games;
        let both = async |name: &str| {
            let alone = invited(&test, &format!("/cf 10 {name}"), json!({})).await;
            (alone, invited(&test, &format!("/cf 10 {name} @other"), json!({})).await)
        };
        let code = "<code>@bob</code>";
        let alone = format!("I don't know who {code} is. Reply to one of their messages to challenge them.");
        let several = format!("I don't know who {code} is yet. {USE_THE_BOT}");
        assert_eq!(both("@bob").await, (Err(html(&alone)), Err(html(&several))));

        games.save_username("bob", "8", Some("@bob"), 1).unwrap();
        test.tg.refuse("getChatMember", 400, "Bad Request: user not found");
        test.tg.refuse("getChatMember", 400, "Bad Request: user not found");
        let several = format!("I couldn't verify {code}. {USE_THE_BOT}");
        assert_eq!(both("@bob").await, (Err(html(&not_verified_text("@bob"))), Err(html(&several))));

        games.save_username("alice", "7", Some("@alice"), 1).unwrap();
        assert_eq!(invited(&test, "/cf 10 @alice", json!({})).await, Err(html(YOURSELF)));
        let bot = json!({ "id": 9, "is_bot": true, "first_name": "Bot" });
        assert_eq!(invited(&test, "/cf 10 Bot", picked(&[(7, 3, bot)])).await, Err(html(A_BOT)));

        damage(&test, "games.sqlite", "DROP TABLE username_mappings");
        let alone = format!("I couldn't look up {code}. Try again, or reply to one of their messages.");
        let several = format!("I couldn't look up {code}. Try again.");
        assert_eq!(both("@bob").await, (Err(html(&alone)), Err(html(&several))));
    }

    #[tokio::test]
    async fn a_typed_name_does_not_hide_the_answer() {
        let test = test_app();
        let (name, shown) = ("@bob,error", "@b\u{2060}o\u{2060}b,e\u{2060}r\u{2060}r\u{2060}o\u{2060}r");
        let answers = async || {
            let mut answers = Vec::new();
            for text in [format!("/cf 10 {name}"), format!("/cf 10 {name} @other")] {
                let Err(Refusal::Html(answer)) = invited(&test, &text, json!({})).await else { panic!("{text}") };
                answers.push(answer);
            }
            answers
        };
        let mut texts = answers().await;
        test.app.stores.games.save_username("bob,error", "8", None, 1).unwrap();
        test.tg.refuse("getChatMember", 400, "Bad Request: user not found");
        test.tg.refuse("getChatMember", 400, "Bad Request: user not found");
        texts.extend(answers().await);
        damage(&test, "games.sqlite", "DROP TABLE username_mappings");
        texts.extend(answers().await);
        assert_eq!(texts.len(), 6);
        for text in texts {
            assert!(text.contains(&format!("<code>{shown}</code>")), "{text}");
        }
    }
}
