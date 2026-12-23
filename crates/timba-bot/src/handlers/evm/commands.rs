//! Which messages belong to the EVM games.

use frankenstein::types::{Message, MessageEntity, MessageEntityType};
use timba_protocol::games::GameType;
use timba_protocol::schema::is_js_whitespace;

use super::withdraw::Request;
use super::{choice, create, invite, setup, wallet, withdraw, Evm};
use crate::store::evm::Network;
use crate::telegram::Ctx;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Wallet,
    Game(GameType),
    Invite,
    Withdraw,
}

/// The commands for the network of the chat. Without a chat on this chain most of them are for the
/// Solana bot.
const SHARED: &[(&str, Command)] = &[
    ("cf", Command::Game(GameType::Coinflip)),
    ("coinflip", Command::Game(GameType::Coinflip)),
    ("ga", Command::Game(GameType::Giveaway)),
    ("giveaway", Command::Game(GameType::Giveaway)),
    ("balance", Command::Wallet),
    ("wallet", Command::Wallet),
    ("invite", Command::Invite),
    ("withdraw", Command::Withdraw),
    ("wh", Command::Withdraw),
];

/// The commands that always mean this chain.
const OWN: &[(&str, Command)] = &[
    ("evm", Command::Wallet),
    ("ecf", Command::Game(GameType::Coinflip)),
    ("egiveaway", Command::Game(GameType::Giveaway)),
    ("einvite", Command::Invite),
    ("ewithdraw", Command::Withdraw),
];

fn named(commands: &[(&str, Command)], name: &str) -> Option<Command> {
    commands.iter().find(|(known, _)| *known == name).map(|(_, command)| *command)
}

pub fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(is_js_whitespace).filter(|word| !word.is_empty())
}

/// A command for the network of the chat, with the text after it. The name and `@botname` are in
/// any case.
pub fn shared<'a>(text: &'a str, me: &str) -> Option<(Command, &'a str)> {
    let text = text.strip_prefix('/')?;
    let (word, args) = text.split_at(text.find(is_js_whitespace).unwrap_or(text.len()));
    let args = args.trim_start_matches(is_js_whitespace);
    let (name, bot) = word.split_once('@').unwrap_or((word, me));
    let name = name.to_ascii_lowercase();
    let command = match name.as_str() {
        // With a text it is a link into the bot.
        "start" if args.is_empty() => Command::Wallet,
        name => named(SHARED, name)?,
    };
    bot.eq_ignore_ascii_case(me).then_some((command, args))
}

/// A command of this chain. Unlike the other commands, Telegram must mark it at the start of the
/// text, and its name has no capital letters.
fn own<'a>(message: &'a Message, me: &str) -> Option<(Command, &'a str)> {
    let text = message.text.as_deref()?;
    let is_command = |entity: &&MessageEntity| entity.type_field == MessageEntityType::BotCommand && entity.offset == 0;
    let marked = message.entities.iter().flatten().find(is_command)?;
    // A command has only ASCII characters, so its length in UTF-16 is its length here.
    let (word, args) = text.split_at_checked(marked.length.into())?;
    let word = word.strip_prefix('/')?;
    let (name, bot) = word.split_once('@').unwrap_or((word, me));
    let command = named(OWN, name).filter(|_| bot.eq_ignore_ascii_case(me))?;
    Some((command, args.trim_start_matches(is_js_whitespace)))
}

fn username(ctx: &Ctx) -> &str {
    ctx.app.tg.me().map(|me| me.username.as_str()).unwrap_or_default()
}

/// Whether a message is a command that can be for this chain, or answers a setup.
pub fn expects(ctx: &Ctx, evm: &Evm, message: &Message) -> bool {
    let (me, text) = (username(ctx), message.text.as_deref().unwrap_or_default());
    shared(text, me).is_some() || own(message, me).is_some() || !matches!(setup::answered(evm, message), Ok(None))
}

/// Takes a message, unless it is for the Solana bot.
pub async fn message(ctx: &Ctx, evm: &Evm) -> anyhow::Result<bool> {
    let Some((message, chat)) = ctx.message().zip(ctx.chat_id()) else { return Ok(false) };
    let Some(text) = message.text.as_deref() else { return Ok(false) };
    let me = username(ctx);
    let id = ctx.update.update_id.to_string();
    if let Some((command, args)) = shared(text, me) {
        let request = Request::address_first(args);
        let network = match command {
            // Reading a wallet can go to another chain when the setting changes. Money cannot.
            Command::Wallet => Some(evm.store.network(chat)?),
            Command::Invite => Some(evm.store.command_network(&id, chat, None)?),
            Command::Game(game) => choice::of_game(ctx, evm, message, game, args).await?,
            Command::Withdraw => choice::of_withdrawal(ctx, evm, &request).await?,
        };
        match network {
            // The user got a question or a reason.
            None => return Ok(true),
            Some(Network::Evm) => {
                run(ctx, evm, command, args, &request).await?;
                return Ok(true);
            }
            Some(Network::Solana) => {}
        }
    }
    if setup::reply(ctx, evm, message, text).await? {
        return Ok(true);
    }
    let Some((command, args)) = own(message, me) else { return Ok(false) };
    run(ctx, evm, command, args, &Request::symbol_first(args)).await?;
    Ok(true)
}

async fn run(ctx: &Ctx, evm: &Evm, command: Command, args: &str, request: &Request<'_>) -> anyhow::Result<()> {
    // Nobody plays, pays or gets paid without a name.
    let user = ctx.require_user()?;
    match command {
        Command::Wallet => wallet::show(ctx, evm).await,
        Command::Game(game) => create::game(ctx, evm, user, game, args).await,
        Command::Invite => invite::invite(ctx, evm, user, args).await,
        Command::Withdraw => withdraw::propose(ctx, evm, user, request).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::evm::testing::VALUES;
    use crate::testing::section;

    #[test]
    fn commands_are_the_ones_of_the_typescript_bot() {
        let rows = section(VALUES, "commands");
        assert!(rows.len() > 20);
        for row in rows {
            let text = row[0].as_str().unwrap();
            let read = shared(text, "timba_bot").map(|(command, args)| match command {
                Command::Withdraw => (command, format!("{:?}", with_coin(Request::address_first(args)))),
                _ => (command, args.to_string()),
            });
            let expected = row[1].as_array().map(|route| {
                let (name, args) = (route[0].as_str().unwrap(), route[1].as_str().unwrap());
                let command = named(OWN, name).unwrap();
                match command {
                    Command::Withdraw => (command, format!("{:?}", with_coin(Request::symbol_first(args)))),
                    _ => (command, args.to_string()),
                }
            });
            assert_eq!(read, expected, "{text:?}");
        }
    }

    /// The TypeScript bot adds the symbol of the coin when the user names none.
    fn with_coin(mut request: Request<'_>) -> Request<'_> {
        request.symbol = request.symbol.or(Some("ETH"));
        request
    }
}
