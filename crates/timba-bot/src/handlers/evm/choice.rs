//! The chain of a command that both bots know.
//!
//! A token that only one chain has decides it. For a ticker of both chains the bot asks, unless the
//! chat has one of the two tokens as its default. The first answer for a command stays.

use anyhow::Context;
use frankenstein::types::Message;
use frankenstein::updates::UpdateContent;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use timba_protocol::games::GameType;

use super::commands::{shared, words, Command};
use super::create::Wish;
use super::token::{find, Token};
use super::withdraw::{Request, COIN};
use super::{create, remove_buttons, Evm};
use crate::handlers::games;
use crate::keyboards::Keyboard;
use crate::store::evm::Network;
use crate::telegram::mention::{named_users, replace_word};
use crate::telegram::{harmless, parse_update, Ctx, Outgoing};
use crate::tokens::{Purpose, Token as SolanaToken};

const NO_LOOKUP: &str = "Token lookup is temporarily unavailable. Please try again shortly.";
const NO_TOKEN: &str = "Token unavailable. Check its symbol or address.";

/// A command that waits for the choice of its token.
#[derive(Serialize, Deserialize)]
struct Question {
    /// As Telegram sent it.
    update: Value,
    user: u64,
    chat: i64,
    /// The addresses of the two tokens.
    solana: String,
    evm: String,
}

/// The Solana token with this name, or the default one of the chat. Trouble counts as not found.
async fn on_solana(ctx: &Ctx, chat: i64, named: Option<&str>) -> Option<SolanaToken> {
    let app = &ctx.app;
    let chosen = app.stores.chats.default_token(chat).ok()?;
    app.tokens.choose(Purpose::Game, chosen.as_ref(), named).await.ok()
}

/// The tokens of this chain. `None` when nobody knows them now.
async fn on_evm(evm: &Evm) -> Option<Vec<Token>> {
    evm.tokens().await.map_err(|error| evm.warn(&format!("{error:#}"))).ok()
}

fn is_solana_address(text: &str) -> bool {
    (32..=44).contains(&text.len()) && bs58::decode(text).into_vec().is_ok()
}

/// The network of a game command. `None` when the user got a question or a reason instead.
pub async fn of_game(
    ctx: &Ctx,
    evm: &Evm,
    message: &Message,
    game: GameType,
    args: &str,
) -> anyhow::Result<Option<Network>> {
    let user = ctx.require_user()?;
    let (chat, id) = (message.chat.id, ctx.update.update_id.to_string());
    let words = game_words(message, game, args);
    let mut network = evm.store.network(chat)?;
    if let Some(name) = Wish::read(&words).token {
        let (solana, tokens) = tokio::join!(on_solana(ctx, chat, Some(name)), on_evm(evm));
        if tokens.is_none() && !is_solana_address(name) {
            ctx.reply(NO_LOOKUP).await?;
            return Ok(None);
        }
        let tokens = tokens.unwrap_or_default();
        network = match (solana, find(&tokens, name)) {
            (None, None) => {
                ctx.reply(NO_TOKEN).await?;
                return Ok(None);
            }
            (Some(_), None) => Network::Solana,
            (None, Some(_)) => Network::Evm,
            (Some(solana), Some(token)) => {
                let is_default = match network {
                    Network::Solana => on_solana(ctx, chat, None).await.is_some_and(|other| other.mint == solana.mint),
                    Network::Evm => evm.default_token(&tokens, chat)? == token,
                };
                if !is_default {
                    let question = Question {
                        update: json!(*ctx.update),
                        user,
                        chat,
                        solana: solana.mint.to_base58(),
                        evm: token.address.to_string(),
                    };
                    evm.store.ask_token_choice(&id, &json!(question).to_string())?;
                    let keyboard = Keyboard::new()
                        .text(format!("{} on Solana", harmless(&solana.ticker)), format!("game_choice:{id}:solana"))
                        .text(format!("{} on {}", token.ticker(), evm.config.name), format!("game_choice:{id}:evm"));
                    let question = Outgoing::text("Choose the token for this game:").keyboard(keyboard.build());
                    ctx.reply(question).await?;
                    return Ok(None);
                }
                network
            }
        };
    }
    Ok(Some(evm.store.command_network(&id, chat, Some(network))?))
}

/// The words after a game command. The people that a coinflip names are not its token.
fn game_words(message: &Message, game: GameType, args: &str) -> Vec<String> {
    let named = (game == GameType::Coinflip).then_some(message).and_then(named_users);
    match named {
        Some((_, rest)) => rest.args.into_iter().skip(1).collect(),
        None => words(args).map(str::to_string).collect(),
    }
}

/// The network of a withdrawal. `None` when the user got a reason instead.
pub async fn of_withdrawal(ctx: &Ctx, evm: &Evm, request: &Request<'_>) -> anyhow::Result<Option<Network>> {
    let (chat, id) = (ctx.chat_id().context("a command has no chat")?, ctx.update.update_id.to_string());
    let mut network = evm.store.network(chat)?;
    if let Some(symbol) = request.symbol {
        let is_coin = symbol.eq_ignore_ascii_case(COIN);
        let (solana, tokens) = tokio::join!(on_solana(ctx, chat, Some(symbol)), on_evm(evm));
        if tokens.is_none() && !is_coin {
            ctx.reply(NO_LOOKUP).await?;
            return Ok(None);
        }
        let tokens = tokens.unwrap_or_default();
        let is_here = is_coin || tokens.iter().any(|token| token.has_name(symbol));
        network = match (solana.is_some(), is_here) {
            (false, true) => Network::Evm,
            (true, false) => Network::Solana,
            _ => network,
        };
    }
    Ok(Some(evm.store.command_network(&id, chat, Some(network))?))
}

/// The answer to the question for the token of a game.
pub async fn press(ctx: &Ctx, evm: &Evm, id: &str, chosen: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let (Some(chosen), Some(choice)) = (Network::parse(chosen), evm.store.token_choice(id)?) else {
        ctx.answer("Selection unavailable.").await;
        return Ok(());
    };
    let question: Question = serde_json::from_str(&choice.body).ok().context("a token choice is unreadable")?;
    let Some(at) = ctx.at().filter(|at| question.user == user && question.chat == at.chat_id) else {
        ctx.answer("Only the creator can choose.").await;
        return Ok(());
    };
    // A command that already ran on one chain stays there.
    let network = evm.store.command_network(id, at.chat_id, Some(choice.selected.unwrap_or(chosen)))?;
    evm.store.choose_token(id, network)?;
    let command = with_token(ctx, question, network).context("a command has no token to choose")?;
    ctx.answer("").await;
    run(&command, evm, network).await?;
    remove_buttons(&ctx.app, at).await;
    Ok(())
}

/// The command again, with the address of the chosen token in place of its ticker.
fn with_token(ctx: &Ctx, question: Question, network: Network) -> Option<Ctx> {
    let mut update = parse_update(question.update).ok()?;
    let UpdateContent::Message(message) = &mut update.content else { return None };
    let named = named_users(message);
    let words = named.as_ref().map_or_else(|| words_of(message), |(_, rest)| rest.args.clone());
    // The token comes after the command, or after the amount.
    let index = if Wish::read(words.get(1..)?).amount.is_none() { 1 } else { 2 };
    let position = named.map_or(Some(index), |(_, rest)| rest.positions.get(index).copied())?;
    let address = match network {
        Network::Solana => &question.solana,
        Network::Evm => &question.evm,
    };
    **message = replace_word(message, position, address)?;
    Some(Ctx::new(ctx.app.clone(), update))
}

fn words_of(message: &Message) -> Vec<String> {
    words(message.text.as_deref().unwrap_or_default()).map(str::to_string).collect()
}

/// Creates the game of a command on the chain that was chosen for it.
async fn run(ctx: &Ctx, evm: &Evm, network: Network) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let message = ctx.message().context("a command has no message")?;
    let text = message.text.as_deref().unwrap_or_default();
    let me = ctx.app.tg.me().map(|me| me.username.as_str()).unwrap_or_default();
    let Some((Command::Game(game), args)) = shared(text, me) else { return Ok(()) };
    match (network, game) {
        (Network::Evm, game) => create::game(ctx, evm, user, game, args).await,
        (Network::Solana, GameType::Coinflip) => games::coinflip(ctx, message).await,
        (Network::Solana, GameType::Giveaway) => games::giveaway(ctx, message).await,
    }
}

#[cfg(test)]
mod tests {
    use alloy_primitives::U256;
    use serde_json::json;

    use super::*;
    use crate::handlers::evm::testing::{evm, person, GROUP};

    #[tokio::test(start_paused = true)]
    async fn the_token_replaces_its_ticker_and_nothing_else() {
        let test = evm();
        let usdc = test.chain().add_token("USDC", 6, U256::from(1)).to_string();
        for (update, text, replayed) in [
            (1, "/cf 1 usdc 3", "/cf 1 EVM 3"),
            (2, "/cf 1 @ana usdc", "/cf 1 @ana EVM"),
            (3, "/cf usdc @ana", "/cf EVM @ana"),
            (4, "/cf @ana 1 usdc", "/cf @ana 1 EVM"),
            (5, "/ga usdc", "/ga EVM"),
            (6, "/ga  5   usdc", "/ga  5   EVM"),
        ] {
            assert!(test.say(update, 7, GROUP, text).await, "{text}");
            let stored = test.evm().store.token_choice(&update.to_string()).unwrap().unwrap().body;
            let question = || serde_json::from_str::<Question>(&stored).unwrap();
            let solana = question().solana;
            for (network, address) in [(Network::Evm, &usdc), (Network::Solana, &solana)] {
                let command = with_token(&test.said(9, 7, GROUP, ""), question(), network).unwrap();
                assert_eq!(command.message().unwrap().text, Some(replayed.replace("EVM", address)));
                assert_eq!(command.update.update_id, u32::try_from(update).unwrap());
            }
        }
    }

    /// What the database has can come from another version of the bot.
    #[tokio::test(start_paused = true)]
    async fn a_stored_command_that_is_no_game_does_nothing() {
        let test = evm();
        let ctx = test.said(9, 7, GROUP, "/help");
        run(&ctx, test.evm(), Network::Evm).await.unwrap();
        assert!(test.tg.methods().is_empty());
        test.chain().add_token("USDC", 6, U256::from(1));
        test.say(1, 7, GROUP, "/cf 1 usdc").await;
        let stored = test.evm().store.token_choice("1").unwrap().unwrap().body;
        let mut question: Question = serde_json::from_str(&stored).unwrap();
        question.update = json!({ "update_id": 1, "callback_query": {
            "id": "1", "from": person(7), "chat_instance": "1", "data": "game_network",
        }});
        assert!(parse_update(question.update.clone()).is_ok());
        assert!(with_token(&ctx, question, Network::Evm).is_none(), "it has no message");
    }
}
