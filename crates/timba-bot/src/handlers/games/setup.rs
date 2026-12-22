//! The menus where a user chooses the options of a new game.
//!
//! The buttons carry what the user chose so far, but not the token. So the bot remembers each
//! open menu. A menu that it forgot creates no game, because nobody knows in which token.

use timba_protocol::games::GameType;
use timba_runtime::env::js_trim;
use timba_runtime::{error, warn};

use super::comeback::{is_passing, Comeback};
use super::create::{balance, create, obstacle, ticker, Order, CREATING};
use super::player_limit;
use crate::amounts;
use crate::app::App;
use crate::args::whole_number;
use crate::error::UserError;
use crate::format::amount;
use crate::games::{self, Place};
use crate::setup::{clamp_players, clamp_timeout, min_players, Action, Choices, Options, Press, Step};
use crate::telegram::{after_rate_limits, author, Ctx, MessageRef, Outgoing, TgError};
use crate::tokens::{in_dollars, AmountProblem, Purpose, Token, MAX_GAME_AMOUNT};

const EXPIRED: &str = "⏱️ This setup expired. Start a new game with /coinflip or /giveaway.";
pub const INTERRUPTED: &str = "❌ Game creation was interrupted. Please try again.";

#[cfg(test)]
mod tests;

/// An open menu.
#[derive(Debug, Clone, PartialEq)]
pub struct Setup {
    pub creator: u64,
    pub game: GameType,
    pub token: Token,
    /// The smallest amount of a game, in base units.
    pub minimum: u64,
    /// The command that opened the menu. One command creates one game, which replies to it.
    pub request: i32,
    choices: Choices,
    question: Option<Question>,
}

/// What the creator types as a reply to the menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Question {
    Amount,
    /// For a game with this amount.
    Players(u64),
}

/// Opens the first menu for the command at `command`. `named` is the token that it names.
pub async fn open(
    ctx: &Ctx,
    command: MessageRef,
    creator: u64,
    game: GameType,
    named: Option<&str>,
) -> anyhow::Result<()> {
    let app = &ctx.app;
    let chat_token = app.stores.chats.default_token(command.chat_id)?;
    let token = match app.tokens.choose(Purpose::Game, chat_token.as_ref(), named).await {
        Ok(token) => token,
        Err(problem) => {
            let reason = match named {
                Some(_) => Outgoing::text("Token unavailable. Check its symbol or address."),
                None => Outgoing::html(problem.html()),
            };
            ctx.reply_to_sender(reason).await?;
            return Ok(());
        }
    };
    let minimum = games::minimum(app, &token.mint).await.map_err(|problem| UserError::err(problem.text()))?;
    let request = command.message_id;
    let setup = Setup { creator, game, token, minimum, request, choices: Choices::default(), question: None };
    let menu = setup.first_menu(app, known_balance(app, &setup).await).await;
    let sent = ctx.reply(menu).await?;
    app.states.games.setups.insert((&sent).into(), setup);
    Ok(())
}

/// The balance of the creator, or the highest one when nobody knows it: the menus only warn.
async fn known_balance(app: &App, setup: &Setup) -> u64 {
    balance(app, setup.creator, &setup.token).await.unwrap_or_else(|error| {
        warn!("Could not read a balance for a game setup: {error:#}");
        u64::MAX
    })
}

fn not_yours(action: &Action) -> &'static str {
    match action {
        Action::Cancel => "❌ Only the game creator can cancel this setup!",
        Action::Step(_, Step::Amount { .. } | Step::Players { .. }) => {
            "🚫 Only the game creator can modify this game setup!"
        }
        Action::Step(_, Step::SetPrivate { .. }) => "🚫 Only the game creator can adjust visibility!",
        Action::Step(_, Step::ChangeTimeout { .. }) => "🚫 Only the game creator can set a custom timeout!",
        Action::Step(_, Step::ChangeMinPlayers { .. }) => "🚫 Only the game creator can adjust minimum players!",
        Action::Step(_, Step::Confirm { .. }) => "❌ Only the game creator can confirm this setup!",
        Action::Step(_, Step::CustomAmount | Step::BackToAmounts | Step::CustomPlayers { .. }) => {
            "❌ Only the game creator can modify this setup!"
        }
    }
}

/// A press on a button of a menu, with its whole data.
pub async fn press(ctx: &Ctx, data: &str) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let (Some(press), Some(at)) = (Press::parse(data), ctx.at()) else {
        ctx.answer("❌ Unable to process action").await;
        return Ok(());
    };
    let setups = &ctx.app.states.games.setups;
    let setup = setups.get(&at);
    // A client can send any data, so the menu that the bot remembers also has a say.
    if press.creator != user || setup.as_ref().is_some_and(|setup| setup.creator != user) {
        ctx.answer(not_yours(&press.action)).await;
        return Ok(());
    }
    match (press.action, setup) {
        // A menu that the bot does not remember stays as it is when its game is on its way.
        (_, None) if is_used(ctx, user, at)? => {
            ctx.answer("").await;
            Ok(())
        }
        (Action::Cancel, _) => {
            setups.take(&at);
            ctx.show(Outgoing::html("❌ Game creation cancelled.")).await?;
            ctx.answer("Cancelled").await;
            Ok(())
        }
        (Action::Step(game, step), Some(setup)) if setup.game == game => take_step(ctx, at, setup, step).await,
        (Action::Step(..), _) => {
            ctx.show(Outgoing::text(EXPIRED)).await?;
            ctx.answer("").await;
            Ok(())
        }
    }
}

/// Whether the bot already makes the game of this menu, or is about to say why there is none.
fn is_used(ctx: &Ctx, user: u64, at: MessageRef) -> anyhow::Result<bool> {
    if ctx.app.states.games.comebacks.contains(&at) {
        return Ok(true);
    }
    let (games, creator) = (&ctx.app.stores.games, user.to_string());
    let request = ctx.menu_message().and_then(|menu| menu.reply_to_message.as_ref());
    let request = request.map_or(at.message_id, |command| command.message_id);
    // A menu can be without its command, for example when somebody deleted the command.
    Ok(games.has_creation_request(&creator, at.chat_id, request)?
        || games.shows_creation(&creator, at.chat_id, at.message_id)?)
}

async fn take_step(ctx: &Ctx, at: MessageRef, mut setup: Setup, step: Step) -> anyhow::Result<()> {
    let (app, limit) = (&ctx.app, player_limit(&ctx.app));
    let mut toast = "";
    let menu = match step {
        Step::CustomAmount => {
            setup.question = Some(Question::Amount);
            toast = "Type your amount...";
            setup.ask_amount()
        }
        Step::BackToAmounts => {
            (setup.question, setup.choices) = (None, Choices::default());
            setup.amounts_menu(app, known_balance(app, &setup).await).await
        }
        Step::Amount { amount } => {
            setup.question = None;
            setup.players_menu(app, setup.units(&amount)?).await
        }
        Step::CustomPlayers { amount } => {
            let units = setup.units(&amount)?;
            setup.question = Some(Question::Players(units));
            toast = "Type the number of players...";
            setup.ask_players(units, limit)
        }
        Step::Players { amount, players } => setup.choose(ctx, &amount, players, |_| ()).await?,
        Step::ChangeTimeout { amount, players, minutes } => {
            let change = |options: &mut Options| {
                let seconds = options.timeout_seconds.saturating_add(minutes.saturating_mul(60));
                options.timeout_seconds = clamp_timeout(seconds);
            };
            setup.choose(ctx, &amount, players, change).await?
        }
        Step::ChangeMinPlayers { amount, players, change } => {
            let game = setup.game;
            let change = |options: &mut Options| {
                let fewest = i64::from(options.min_players).saturating_add(change);
                options.min_players = clamp_players(game, fewest, players);
            };
            setup.choose(ctx, &amount, players, change).await?
        }
        Step::SetPrivate { amount, players, is_private } => {
            setup.choose(ctx, &amount, players, |options| options.is_private = is_private).await?
        }
        Step::Confirm { amount, players, timeout_seconds, min_players, is_private } => {
            setup.check_players(players, limit)?;
            let options = Options {
                timeout_seconds: clamp_timeout(timeout_seconds),
                min_players: clamp_players(setup.game, min_players.into(), players),
                is_private: is_private && !ctx.is_private(),
            };
            let order = Order {
                game: setup.game,
                token: setup.token.clone(),
                amount: setup.units(&amount)?,
                max_players: players,
                options,
                challenge: Vec::new(),
            };
            return confirm(ctx, at, setup, order).await;
        }
    };
    let shown = ctx.show(menu).await?;
    remember(app, at, shown.at, setup);
    ctx.answer(toast).await;
    Ok(())
}

/// Saves a changed menu, which can have a new message.
fn remember(app: &App, before: MessageRef, now: MessageRef, setup: Setup) {
    let setups = &app.states.games.setups;
    setups.take(&before);
    setups.insert(now, setup);
}

impl Setup {
    /// The base units of the amount in a button.
    fn units(&self, text: &str) -> anyhow::Result<u64> {
        let units = amounts::parse(text, self.token.decimals).ok().filter(|units| *units <= MAX_GAME_AMOUNT);
        units.ok_or_else(|| UserError::err("Amount is too large; please enter a smaller value."))
    }

    fn check_players(&self, players: u32, limit: u32) -> anyhow::Result<()> {
        let fewest = min_players(self.game);
        if (fewest..=limit).contains(&players) {
            return Ok(());
        }
        Err(UserError::err(format!("❌ Invalid number of players. Choose between {fewest} and {limit}.")))
    }

    /// The last menu, after a change of its options.
    async fn choose(
        &mut self,
        ctx: &Ctx,
        amount: &str,
        players: u32,
        change: impl FnOnce(&mut Options),
    ) -> anyhow::Result<Outgoing> {
        self.check_players(players, player_limit(&ctx.app))?;
        let units = self.units(amount)?;
        self.last_menu(ctx, units, players, change).await
    }

    async fn last_menu(
        &mut self,
        ctx: &Ctx,
        units: u64,
        players: u32,
        change: impl FnOnce(&mut Options),
    ) -> anyhow::Result<Outgoing> {
        let chat = ctx.chat_id().map(|chat_id| ctx.app.stores.chats.game_settings(chat_id)).transpose()?.flatten();
        let mut options = Options::new(self.game, players, self.choices, chat.as_ref());
        change(&mut options);
        // A private chat has nobody to hide a game from.
        let can_hide = !ctx.is_private();
        options.is_private &= can_hide;
        self.question = None;
        self.choices = Choices {
            timeout_seconds: Some(options.timeout_seconds),
            min_players: Some(options.min_players),
            is_private: Some(options.is_private),
        };
        Ok(self.confirm_menu(&ctx.app, units, players, options, can_hide, None).await)
    }
}

/// Creates the game. When that is not possible, the menu comes back with the reason.
async fn confirm(ctx: &Ctx, at: MessageRef, setup: Setup, order: Order) -> anyhow::Result<()> {
    let app = &ctx.app;
    if app.stores.games.has_creation_request(&setup.creator.to_string(), at.chat_id, setup.request)? {
        ctx.answer("").await;
        return Ok(());
    }
    // When the bot stops before the creation is saved, the next start ends the message.
    app.stores.games.save_creating_message(at)?;
    // From here on, no other press on this menu does anything.
    app.states.games.setups.take(&at);
    if let Err(error) = app.tg.edit_text(at, &Outgoing::html(CREATING)).await {
        warn!("Could not show that a game is on its way: {error}");
    }
    ctx.answer("").await;
    let (units, players, options) = (order.amount, order.max_players, order.options);
    let reason = match obstacle(app, setup.creator, &order).await {
        Ok(Some(reason)) => reason,
        Ok(None) => {
            let place = Place { chat_id: at.chat_id, request: Some(setup.request), placeholder: Some(at.message_id) };
            match create(ctx, setup.creator, order, place, ctx.received_at).await {
                Some(reason) => reason,
                None => return Ok(()),
            }
        }
        Err(problem) => {
            error!("Could not check a new game: {problem:#}");
            INTERRUPTED.into()
        }
    };
    let menu = setup.confirm_menu(app, units, players, options, !ctx.is_private(), Some(&reason)).await;
    let comeback = Comeback { ctx: ctx.clone(), setup, menu };
    if let Err(error) = comeback.clone().show(at).await {
        warn!("A game setup in chat {} comes back later: {error:#}", at.chat_id);
        app.states.games.comebacks.insert(at, Some(comeback));
    }
    Ok(())
}

/// Shows a menu in this message, or in a new one when nobody can change this one.
pub async fn replace(ctx: &Ctx, at: MessageRef, menu: Outgoing) -> Result<MessageRef, TgError> {
    match after_rate_limits(|| ctx.app.tg.edit_menu(at, false, &menu)).await {
        Ok(()) => Ok(at),
        Err(error) if is_passing(&error) => Err(error),
        Err(error) => {
            warn!("Could not edit a game setup, sending it again: {error}");
            Ok((&ctx.reply(menu).await?).into())
        }
    }
}

/// The menu whose question this message answers.
fn answered_menu(ctx: &Ctx) -> Option<(MessageRef, Setup)> {
    let message = ctx.message()?;
    let text = message.text.as_deref()?;
    if author(message).is_none() && text.starts_with('/') {
        // Some commands need no account, so they still work for anonymous admins.
        return None;
    }
    let at = MessageRef { chat_id: message.chat.id, message_id: message.reply_to_message.as_ref()?.message_id };
    let setup = ctx.app.states.games.setups.get(&at)?;
    setup.question.is_some().then_some((at, setup))
}

pub fn expects_reply(ctx: &Ctx) -> bool {
    answered_menu(ctx).is_some()
}

/// Takes the amount or the number of players that the creator typed.
pub async fn reply(ctx: &Ctx) -> anyhow::Result<()> {
    let user = ctx.require_user()?;
    let Some((at, mut setup)) = answered_menu(ctx) else { return Ok(()) };
    if setup.creator != user {
        ctx.reply_to_sender("Only the game creator can update this setup").await?;
        return Ok(());
    }
    let typed = js_trim(ctx.message().and_then(|message| message.text.as_deref()).unwrap_or_default());
    // After a mistake the question stays open.
    let menu = match setup.question {
        Some(Question::Players(units)) => match setup.typed_players(typed, player_limit(&ctx.app)) {
            Ok(players) => setup.last_menu(ctx, units, players, |_| ()).await?,
            Err(mistake) => Outgoing::html(mistake),
        },
        _ => match setup.typed_amount(&ctx.app, typed).await {
            Ok(units) => {
                setup.question = None;
                setup.players_menu(&ctx.app, units).await
            }
            Err(mistake) => Outgoing::html(mistake),
        },
    };
    let now = replace(ctx, at, menu).await?;
    remember(&ctx.app, at, now, setup);
    Ok(())
}

impl Setup {
    fn typed_players(&self, typed: &str, limit: u32) -> Result<u32, String> {
        let fewest = min_players(self.game);
        let players = whole_number(typed).and_then(|players| u32::try_from(players).ok());
        players
            .filter(|players| (fewest..=limit).contains(players))
            .ok_or_else(|| format!("❌ Invalid number of players. Please enter a number between {fewest} and {limit}."))
    }

    /// `1.5`, `$10` or `10 USD` in base units. The error is HTML.
    async fn typed_amount(&self, app: &App, typed: &str) -> Result<u64, String> {
        let (dollars, ticker) = (in_dollars(typed), ticker(&self.token));
        let number = dollars.unwrap_or(typed);
        let units = self.token.units(&app.prices, Purpose::Game, number, dollars.is_some()).await;
        let (units, _) = units.map_err(|problem| match problem {
            AmountProblem::TooLarge => "❌ Amount too high. Please try a lower amount.".into(),
            AmountProblem::NoPrice => {
                format!("❌ USD pricing unavailable for {ticker}. Please enter the amount in {ticker}.")
            }
            AmountProblem::Invalid if dollars.is_some() => {
                "❌ Invalid USD amount. Try something like <code>$10</code>.".into()
            }
            other => other.html("❌ Invalid amount. Please use /coinflip or /giveaway to try again."),
        })?;
        if units > known_balance(app, self).await {
            return Err("❌ Amount too high. Please try a lower amount.".into());
        }
        if units < self.minimum {
            let minimum = amount(self.minimum, self.token.decimals);
            return Err(format!("❌ Amount below current minimum of {minimum} {ticker}."));
        }
        Ok(units)
    }
}
