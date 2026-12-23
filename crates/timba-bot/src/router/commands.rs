//! The commands, their aliases and the command menu.

use frankenstein::types::Message;
use serde_json::{json, Map};
use timba_protocol::schema::is_js_whitespace;
use timba_runtime::{error, info};

use crate::telegram::Telegram;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Balance,
    Wallet,
    Deposit,
    Withdraw,
    Tip,
    Tips,
    Coinflip,
    Giveaway,
    Faucet,
    Active,
    Public,
    Games,
    Leaderboard,
    Globalboard,
    Tipboard,
    Settings,
    Help,
    WrappedLaunch,
    Finance,
    Status,
    Oracle,
}

/// Where the command menu lists a command. Hidden commands work everywhere too.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Menu {
    Everywhere(&'static str),
    Private(&'static str),
    Groups(&'static str),
    Hidden,
}

/// In the order of the menu. The first name is the one in the menu, the others are aliases.
const COMMANDS: &[(Command, &[&str], Menu)] = &[
    // Other bots answer /start too, so the menu does not show it.
    (Command::Balance, &["balance", "start"], Menu::Everywhere("Check your balances")),
    (Command::Wallet, &["wallet"], Menu::Everywhere("Open your wallet")),
    (Command::Deposit, &["deposit"], Menu::Private("Add funds to your wallet")),
    (Command::Withdraw, &["withdraw", "wh"], Menu::Everywhere("Send tokens to another wallet")),
    (Command::Tip, &["tip"], Menu::Everywhere("Tip someone in this chat")),
    (Command::Tips, &["tips"], Menu::Everywhere("Your recent tips")),
    (Command::Coinflip, &["coinflip", "cf"], Menu::Everywhere("Start a coinflip")),
    (Command::Giveaway, &["giveaway", "ga"], Menu::Everywhere("Start a giveaway")),
    (Command::Faucet, &["faucet", "rain"], Menu::Everywhere("Drop tokens to the first people who claim")),
    (Command::Active, &["active"], Menu::Everywhere("Games in progress")),
    (Command::Public, &["public"], Menu::Everywhere("Browse open public games")),
    (Command::Games, &["games"], Menu::Everywhere("Your recent games")),
    (Command::Leaderboard, &["leaderboard", "lb"], Menu::Groups("Top players in this group")),
    (Command::Globalboard, &["globalboard", "gb"], Menu::Everywhere("Top players everywhere")),
    (Command::Tipboard, &["tipboard", "tb"], Menu::Groups("Top tippers in this group")),
    (
        Command::Settings,
        &["settings", "default", "config", "configs"],
        Menu::Everywhere("Chat settings (token, games, alerts)"),
    ),
    (Command::Help, &["help"], Menu::Everywhere("How to use the bot")),
    (Command::WrappedLaunch, &["wrappedlaunch"], Menu::Hidden),
    (Command::Finance, &["finance"], Menu::Hidden),
    (Command::Status, &["status"], Menu::Hidden),
    (Command::Oracle, &["oracle"], Menu::Hidden),
];

/// The command of a message, in its text or its caption, with the rules of `@grammyjs/commands`:
/// the text starts with `/`, the name is in any case, and `@botname` must match exactly.
pub fn command(message: &Message, bot_username: &str) -> Option<Command> {
    let text = message.text.as_deref().or(message.caption.as_deref())?;
    let (name, target) = split_command(text)?;
    if !target.is_empty() && target != bot_username {
        return None;
    }
    let name = name.to_lowercase();
    COMMANDS.iter().find(|(_, names, _)| names.contains(&name.as_str())).map(|(command, ..)| *command)
}

/// The name after the first `/` that has one, and what follows an `@`. The name ends at a space
/// or an `@` only, so a line break right after it makes it unknown.
fn split_command(text: &str) -> Option<(&str, &str)> {
    if !text.starts_with('/') {
        return None;
    }
    text.match_indices('/').find_map(|(slash, _)| {
        let rest = &text[slash + 1..];
        let end = rest.find(['@', ' ']).unwrap_or(rest.len());
        let (name, after) = rest.split_at(end);
        let target = after.strip_prefix('@').unwrap_or_default();
        let target = target.split(is_js_whitespace).next().unwrap_or_default();
        (!name.is_empty()).then_some((name, target))
    })
}

/// The description of a command, when a menu shows it.
type Description = fn(Menu) -> Option<&'static str>;

/// Publishes the command menu. The bot works without it, so a failure is only logged.
pub async fn publish_menu(tg: &Telegram) {
    let scopes: [(Option<&str>, Description); 3] = [
        (None, |menu| match menu {
            Menu::Everywhere(text) | Menu::Private(text) | Menu::Groups(text) => Some(text),
            Menu::Hidden => None,
        }),
        (Some("all_private_chats"), |menu| match menu {
            Menu::Everywhere(text) | Menu::Private(text) => Some(text),
            _ => None,
        }),
        (Some("all_group_chats"), |menu| match menu {
            Menu::Everywhere(text) | Menu::Groups(text) => Some(text),
            _ => None,
        }),
    ];
    for (scope, shown) in scopes {
        let commands: Vec<_> = COMMANDS
            .iter()
            .filter_map(|(_, names, menu)| Some(json!({ "command": names.first()?, "description": shown(*menu)? })))
            .collect();
        let mut fields = Map::from_iter([("commands".to_string(), json!(commands))]);
        fields.extend(scope.map(|scope| ("scope".to_string(), json!({ "type": scope }))));
        if let Err(error) = tg.call_raw("setMyCommands", fields, None).await {
            error!("Failed to register bot commands in the Telegram command menu: {error}");
            return;
        }
    }
    info!("Registered bot commands in the Telegram command menu");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::test_app;
    use serde_json::Value;

    fn parse(text: &str) -> Option<Command> {
        let test = test_app();
        let ctx = test.message(text, true);
        command(ctx.message().unwrap(), "Timba_bot")
    }

    #[test]
    fn names_match_in_any_case_and_for_this_bot() {
        for (text, expected) in [
            ("/balance", Some(Command::Balance)),
            ("/START payload", Some(Command::Balance)),
            ("/Cf 10 TIMBA", Some(Command::Coinflip)),
            ("/cf@Timba_bot 10", Some(Command::Coinflip)),
            ("/cf@Timba_bot\n10", Some(Command::Coinflip)),
            ("/cf@timba_bot 10", None),
            ("/cf@other_bot 10", None),
            ("/cf@ 10", Some(Command::Coinflip)),
            ("/cf@\u{feff}x", Some(Command::Coinflip)),
            ("/cf@Timba_bot\u{85}", None),
            ("/cf\n10", None),
            ("/cf\t10", None),
            ("/cfx", None),
            (" /cf", None),
            ("hi /cf", None),
            ("//cf", None),
            ("/", None),
            ("/ x /balance", Some(Command::Balance)),
            ("/@x /balance", Some(Command::Balance)),
            ("/configs", Some(Command::Settings)),
            ("/oracle", Some(Command::Oracle)),
        ] {
            assert_eq!(parse(text), expected, "{text:?}");
        }
    }

    #[test]
    fn a_caption_can_hold_a_command() {
        let test = test_app();
        let mut photo = crate::testing::message(5, "", true);
        photo.as_object_mut().unwrap().remove("text");
        let ctx = test.ctx(json!({ "update_id": 1, "message": photo }));
        assert_eq!(command(ctx.message().unwrap(), "Timba_bot"), None);
        photo["caption"] = json!("/tip 5");
        let ctx = test.ctx(json!({ "update_id": 1, "message": photo }));
        assert_eq!(command(ctx.message().unwrap(), "Timba_bot"), Some(Command::Tip));
    }

    #[test]
    fn no_name_is_used_twice() {
        let mut names: Vec<_> = COMMANDS.iter().flat_map(|(_, names, _)| names.iter()).collect();
        let count = names.len();
        names.sort();
        names.dedup();
        assert_eq!((names.len(), count), (32, 32));
    }

    #[tokio::test]
    async fn the_menu_fits_the_chat() {
        let test = test_app();
        publish_menu(&test.app.tg).await;
        let calls = test.tg.calls("setMyCommands");
        let names = |call: &Value| -> Vec<String> {
            let commands = call["commands"].as_array().unwrap();
            commands.iter().map(|command| command["command"].as_str().unwrap().to_string()).collect()
        };
        let all = [
            "balance",
            "wallet",
            "deposit",
            "withdraw",
            "tip",
            "tips",
            "coinflip",
            "giveaway",
            "faucet",
            "active",
            "public",
            "games",
            "leaderboard",
            "globalboard",
            "tipboard",
            "settings",
            "help",
        ];
        let without = |names: &[&str]| all.into_iter().filter(|name| !names.contains(name)).collect::<Vec<_>>();
        assert_eq!(names(&calls[0]), all);
        assert_eq!(names(&calls[1]), without(&["leaderboard", "tipboard"]));
        assert_eq!(names(&calls[2]), without(&["deposit"]));
        let scopes: Vec<_> = calls.iter().map(|call| call.get("scope").cloned()).collect();
        let scope = |name: &str| Some(json!({ "type": name }));
        assert_eq!(scopes, [None, scope("all_private_chats"), scope("all_group_chats")]);
        assert_eq!(calls[0]["commands"][0], json!({ "command": "balance", "description": "Check your balances" }));
    }

    #[tokio::test]
    async fn a_refused_menu_does_not_stop_the_bot() {
        let test = test_app();
        test.tg.refuse("setMyCommands", 400, "Bad Request");
        publish_menu(&test.app.tg).await;
        assert_eq!(test.tg.calls("setMyCommands").len(), 1);
    }
}
