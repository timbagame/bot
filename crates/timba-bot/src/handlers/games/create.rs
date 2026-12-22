//! Creates the game that a command or a menu asks for.

use std::sync::Arc;

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::contracts;
use timba_protocol::games::GameType;

use super::card;
use crate::app::App;
use crate::format::{amount, escape_html, symbol};
use crate::games::{self, ChallengedPlayer, CreateError, NewGame, Person, Place};
use crate::setup::Options;
use crate::telegram::display::display_name;
use crate::telegram::Ctx;
use crate::tokens::Token;

/// The message that a new game replaces.
pub const CREATING: &str = "⏳ Creating game…";

/// A game with all its choices.
#[derive(Debug, Clone, PartialEq)]
pub struct Order {
    pub game: GameType,
    pub token: Token,
    /// The stake of each player, or the prize of a giveaway, in base units.
    pub amount: u64,
    pub max_players: u32,
    pub options: Options,
    /// Only these people can join. Empty for everybody.
    pub challenge: Vec<ChallengedPlayer>,
}

pub fn name(game: GameType) -> &'static str {
    match game {
        GameType::Coinflip => "Coinflip",
        GameType::Giveaway => "Giveaway",
    }
}

/// The ticker of a token in HTML, as the user calls it: `SOL` also when the game holds wrapped SOL.
pub fn ticker(token: &Token) -> String {
    escape_html(&symbol(&token.ticker, &token.mint.to_base58()))
}

/// What a person has for a game with this token, in base units. A game with SOL takes wrapped SOL
/// and SOL.
pub async fn balance(app: &App, person: u64, token: &Token) -> anyhow::Result<u64> {
    let owner = app.wallet.address(person)?;
    let holdings = app.wallet.holdings(&owner).await?;
    let tokens = holdings.iter().find(|holding| holding.mint == token.mint).map_or(0, |holding| holding.amount);
    let sol = if token.mint == WRAPPED_SOL_MINT { app.wallet.sol_balance(&owner).await? } else { 0 };
    Ok(tokens.saturating_add(sol))
}

/// Why a game with this amount cannot start, as HTML for its creator.
pub async fn obstacle(app: &Arc<App>, creator: u64, order: &Order) -> anyhow::Result<Option<String>> {
    let token = &order.token;
    let ticker = ticker(token);
    match games::minimum(app, &token.mint).await {
        Ok(minimum) if order.amount < minimum => {
            let minimum = amount(minimum, token.decimals);
            return Ok(Some(format!("❌ Amount below current minimum of {minimum} {ticker}.")));
        }
        Ok(_) => {}
        Err(problem) => return Ok(Some(problem.text().into())),
    }
    if balance(app, creator, token).await? >= order.amount {
        return Ok(None);
    }
    Ok(Some(match token.mint == WRAPPED_SOL_MINT {
        true => "❌ Not enough SOL or wrapped SOL. Add more SOL or wrapped SOL and try again.".into(),
        false => format!("❌ Not enough {ticker}. Add more {ticker} or try a smaller amount."),
    }))
}

/// Creates a game, which shows itself in its chat. Returns why there is none, as HTML for that chat.
pub async fn create(ctx: &Ctx, creator: u64, order: Order, place: Place, asked_at: i64) -> Option<String> {
    let Order { game, token, amount, max_players, options, challenge } = order;
    let token = Token { ticker: card::ticker(&token), native: false, ..token };
    let new = NewGame {
        kind: match game {
            GameType::Coinflip => contracts::GameType::Coinflip,
            GameType::Giveaway => contracts::GameType::Giveaway,
        },
        token,
        amount,
        min_players: options.min_players,
        max_players,
        timeout_seconds: options.timeout_seconds.unsigned_abs(),
        is_private: options.is_private,
        challenge,
        creator: person(ctx, creator),
        place,
        asked_at,
    };
    match games::create(&ctx.app, new).await {
        // Recovery finds out whether there is a game, and tells the chat.
        Ok(_) | Err(CreateError::Pending { .. }) => None,
        // The exact reason can tell what is in the wallet.
        Err(problem) if ctx.is_private() => Some(problem.to_string()),
        Err(problem) => Some(group_text(&problem).into()),
    }
}

/// Why there is no game, for everybody in a group.
fn group_text(problem: &CreateError) -> &'static str {
    match problem {
        CreateError::NotEnough(_) => {
            "❌ Failed to create game: insufficient funds. Please add more funds and try again."
        }
        CreateError::TooFast(_) => "❌ Too many games are being created. Please try again shortly.",
        CreateError::TooMany(_) => "❌ You have too many active games. Finish or cancel one and try again.",
        CreateError::Refused(_) | CreateError::Pending { .. } => "❌ Failed to create game. Please try again.",
    }
}

/// The user of this update as a player.
pub fn person(ctx: &Ctx, telegram_id: u64) -> Person {
    let name = display_name(ctx.from(), "");
    Person { telegram_id, name: Some(name).filter(|name| !name.is_empty()) }
}
