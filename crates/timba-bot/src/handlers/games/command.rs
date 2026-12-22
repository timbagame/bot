//! `/coinflip` and `/giveaway`.

use frankenstein::types::Message;
use timba_protocol::games::GameType;

use super::create::{create, obstacle, Order, CREATING};
use super::show::delete_placeholder;
use super::{challenge, player_limit, setup};
use crate::args;
use crate::games::{self, ChallengedPlayer, Place};
use crate::setup::{default_players, min_players, name, Choices, Options};
use crate::telegram::Ctx;
use crate::telegram::{MessageRef, Outgoing};
use crate::tokens::Purpose;

/// What a command asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum Wish<'a> {
    /// Without an amount: the menu of a new game, for the token that the command names.
    Menu { token: Option<&'a str> },
    /// With an amount: a game at once.
    Game,
}

/// Why a command creates no game, for the user who sent it.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    Text(String),
    Html(String),
}

impl From<&str> for Refusal {
    fn from(text: &str) -> Self {
        Self::Text(text.into())
    }
}

async fn refuse(ctx: &Ctx, refusal: Refusal) -> anyhow::Result<()> {
    let reply = match refusal {
        Refusal::Text(text) => Outgoing::text(text),
        Refusal::Html(html) => Outgoing::html(html),
    };
    ctx.reply_to_sender(reply).await?;
    Ok(())
}

/// `words` starts with the command itself.
pub fn asks_for(words: &[String]) -> Wish<'_> {
    match words.get(1..).unwrap_or_default() {
        [] => Wish::Menu { token: None },
        [word] if !is_amount(word) => Wish::Menu { token: Some(word) },
        _ => Wish::Game,
    }
}

/// `5`, `.5` and `5.`, also with a dollar sign on each side.
pub fn is_amount(word: &str) -> bool {
    let number = word.strip_prefix('$').unwrap_or(word);
    let number = number.strip_suffix('$').unwrap_or(number);
    let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
    (!whole.is_empty() || !fraction.is_empty()) && [whole, fraction].concat().bytes().all(|byte| byte.is_ascii_digit())
}

/// `/coinflip`
pub async fn coinflip(ctx: &Ctx, message: &Message) -> anyhow::Result<()> {
    let creator = ctx.require_user()?;
    match challenge::read(ctx, message, creator).await {
        Ok(invitation) => open(ctx, message, creator, GameType::Coinflip, &invitation.words, invitation.players).await,
        Err(refusal) => refuse(ctx, refusal).await,
    }
}

/// `/giveaway`
pub async fn giveaway(ctx: &Ctx, message: &Message) -> anyhow::Result<()> {
    let creator = ctx.require_user()?;
    open(ctx, message, creator, GameType::Giveaway, &challenge::words(message), Vec::new()).await
}

async fn open(
    ctx: &Ctx,
    message: &Message,
    creator: u64,
    game: GameType,
    words: &[String],
    challenge: Vec<ChallengedPlayer>,
) -> anyhow::Result<()> {
    let at = MessageRef::from(message);
    if ctx.app.stores.games.has_creation_request(&creator.to_string(), at.chat_id, at.message_id)? {
        // Telegram can deliver a command again. It already has its game.
        return Ok(());
    }
    if let Wish::Menu { token } = asks_for(words) {
        return setup::open(ctx, at, creator, game, token).await;
    }
    let order = match read_order(ctx, at.chat_id, game, words, challenge).await? {
        Ok(order) => order,
        Err(refusal) => return refuse(ctx, refusal).await,
    };
    if let Some(reason) = obstacle(&ctx.app, creator, &order).await? {
        return refuse(ctx, Refusal::Html(reason)).await;
    }
    let placeholder = MessageRef::from(&ctx.reply(CREATING).await?);
    // When the bot stops before the creation is saved, the next start ends the message.
    ctx.app.stores.games.save_creating_message(placeholder)?;
    let place = Place { chat_id: at.chat_id, request: Some(at.message_id), placeholder: Some(placeholder.message_id) };
    let asked_at = i64::try_from(message.date)?.saturating_mul(1000);
    let Some(reason) = create(ctx, creator, order, place, asked_at).await else { return Ok(()) };
    let told = refuse(ctx, Refusal::Html(reason)).await;
    if told.is_ok() {
        delete_placeholder(&ctx.app, &place);
        ctx.app.stores.games.forget_creating_message(placeholder)?;
        games::refusal_told(&ctx.app, creator, at.chat_id, at.message_id)?;
    } else if !games::refusal_untold(&ctx.app, creator, at.chat_id, at.message_id)? {
        // Recovery knows nothing about it, so the message changes later like after a stop.
        ctx.app.states.games.comebacks.insert(placeholder, None);
    }
    told
}

/// Reads the amount, the token and the number of players, with the defaults of the chat.
async fn read_order(
    ctx: &Ctx,
    chat_id: i64,
    game: GameType,
    words: &[String],
    challenge: Vec<ChallengedPlayer>,
) -> anyhow::Result<Result<Order, Refusal>> {
    let app = &ctx.app;
    let (chat, chat_token) = (app.stores.chats.game_settings(chat_id)?, app.stores.chats.default_token(chat_id)?);
    let words: Vec<&str> = words.iter().map(String::as_str).collect();
    let amount = match app.tokens.amount(&app.prices, Purpose::Game, chat_token.as_ref(), &words, 1).await {
        Ok(amount) => amount,
        Err(problem) => return Ok(Err(Refusal::Html(problem.html(&usage(game))))),
    };
    let limit = player_limit(app);
    let default = default_players(game, chat.as_ref(), limit);
    let players = match args::players(&words, amount.token_named, default, min_players(game)..=limit) {
        Ok(players) => players,
        Err(problem) => return Ok(Err(Refusal::Text(format!("❌ {} {problem}", name(game))))),
    };
    let mut options = Options::new(game, players, Choices::default(), chat.as_ref());
    options.is_private &= !ctx.is_private();
    let mut max_players = players;
    if !challenge.is_empty() {
        // The creator and everybody in the challenge play, and nobody else.
        max_players = u32::try_from(challenge.len())? + 1;
        options = Options { min_players: max_players, is_private: true, ..options };
    }
    Ok(Ok(Order { game, token: amount.token, amount: amount.units, max_players, options, challenge }))
}

fn usage(game: GameType) -> String {
    let command = match game {
        GameType::Coinflip => "cf",
        GameType::Giveaway => "ga",
    };
    format!(
        "❌ Please provide a valid amount greater than 0.\n\nUsage: <code>/{command} &lt;amount&gt; [TOKEN]</code>, \
         <code>/{command} &lt;amount&gt; USD</code>, or <code>/{command} $&lt;usd&gt; [TOKEN]</code>"
    )
}

#[cfg(test)]
mod tests {
    use super::super::testing::{app, challenged};
    use super::*;
    use crate::store::chats::{GameSettings, Privacy};

    #[test]
    fn an_amount_creates_a_game_at_once() {
        let wish = |text: &str| {
            let words: Vec<String> = text.split(' ').map(str::to_string).collect();
            match asks_for(&words) {
                Wish::Menu { token } => Some(token.map(str::to_string)),
                Wish::Game => None,
            }
        };
        assert_eq!(wish("/cf"), Some(None));
        for token in ["TIMBA", ".", "$", "$$", "5x", "1.2.3", "-5", "1e3", "٣"] {
            assert_eq!(wish(&format!("/cf {token}")), Some(Some(token.into())), "{token}");
        }
        for amount in ["5", ".5", "5.", "$5", "5$", "$5$", "5.5"] {
            assert_eq!(wish(&format!("/cf {amount}")), None, "{amount}");
        }
        assert_eq!(wish("/cf TIMBA 5"), None, "the reply explains the order");
        assert_eq!(asks_for(&[]), Wish::Menu { token: None });
    }

    /// The lowest number of players, the highest one, and whether the game is private.
    async fn players(is_group: bool, challenge: &[ChallengedPlayer]) -> (u32, u32, bool) {
        let test = app();
        let ctx = test.message("/cf 5 TIMBA 4", is_group);
        let chat_id = ctx.at().unwrap().chat_id;
        let private = |settings: &mut GameSettings| settings.coinflip_default_privacy = Some(Privacy::Private);
        if challenge.is_empty() {
            test.app.stores.chats.update_game_settings(chat_id, 1, private).unwrap();
        }
        let words = ["/cf", "5", "TIMBA", "4"].map(String::from);
        let order = read_order(&ctx, chat_id, GameType::Coinflip, &words, challenge.to_vec()).await.unwrap().unwrap();
        (order.options.min_players, order.max_players, order.options.is_private)
    }

    #[tokio::test]
    async fn a_challenge_is_private_and_waits_for_everybody() {
        let challenge = [challenged(8, "@bob"), challenged(9, "@carol")];
        assert_eq!(players(true, &challenge).await, (3, 3, true));
    }

    #[tokio::test]
    async fn only_a_group_can_make_its_games_private() {
        assert_eq!(players(true, &[]).await, (2, 4, true));
        assert_eq!(players(false, &[]).await, (2, 4, false));
    }
}
