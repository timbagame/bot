//! The menus for a new game. The database keeps them, so that they still work after a restart.
//!
//! Every change of a menu gives its buttons a new generation. A press on an older one does nothing,
//! except when the last edit failed: then the user still sees the old buttons, and a press on one
//! of them shows the current menu.

use alloy_primitives::U256;
use anyhow::{bail, Context};
use frankenstein::types::{ForceReply, InlineKeyboardMarkup, Message, ReplyMarkup};
use serde::{Deserialize, Serialize};
use serde_json::json;
use timba_protocol::games::GameType;
use timba_runtime::warn;

use super::create::{Terms, CREATING, MAX_PLAYERS};
use super::token::{parse_units, Token};
use super::Evm;
use crate::args::whole_number;
use crate::format::escape_html;
use crate::setup::{
    amount_menu, clamp_players, clamp_timeout, confirm_keyboard, confirm_text, headline, min_players, players_keyboard,
    players_text, Action, Options, Press, Step,
};
use crate::store::evm::{ActionKind, ActionPhase};
use crate::store::StoreError;
use crate::telegram::{author, Ctx, MessageRef, Outgoing};

/// The amounts of the first menu, as multiples of the minimum.
const MULTIPLES: [u64; 4] = [1, 2, 5, 10];
/// What the buttons of the first menu do, besides `amount:5`.
const CUSTOM_AMOUNT: &str = "custom_amount";
const CANCEL: &str = "cancel";
/// The buttons of the other menus come without an amount, because the setup knows it.
const NO_AMOUNT: &str = "0";

#[derive(Serialize, Deserialize)]
#[serde(remote = "GameType", rename_all = "lowercase")]
enum GameName {
    Coinflip,
    Giveaway,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Screen {
    Amount,
    Players,
    Confirm,
}

/// What the user types as a reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Input {
    Amount,
    Players,
}

/// An open menu, stored as JSON. Older rows have the same names, so they must stay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Setup {
    id: String,
    user: String,
    chat: i64,
    message: i32,
    #[serde(rename = "type", with = "GameName")]
    game: GameType,
    token: Token,
    /// In whole tokens.
    amount: String,
    players: u32,
    min_players: u32,
    timeout_seconds: i64,
    is_private: bool,
    screen: Screen,
    /// What each button of the current menu does.
    actions: Vec<String>,
    generation: u64,
    /// The generation that the user can still see, while nobody knows whether the edit worked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_previous_generation: Option<u64>,
    /// The message with the question for `input`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prompt: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    input: Option<Input>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    done: bool,
}

/// Opens the first menu. A command that arrives again has its menu already.
pub async fn open(
    ctx: &Ctx,
    evm: &Evm,
    user: u64,
    game: GameType,
    token: &Token,
    players: u32,
    options: Options,
) -> anyhow::Result<()> {
    let id = ctx.update.update_id.to_string();
    if let Some(setup) = evm.store.setup(&id)? {
        let mut setup = Setup::parse(&setup)?;
        if !setup.done && setup.pending_previous_generation.is_some() {
            setup.show(ctx, evm).await?;
        }
        return Ok(());
    }
    let (heading, _) = headline(game);
    let MessageRef { chat_id, message_id } = (&ctx.reply(Outgoing::html(heading)).await?).into();
    let mut setup = Setup {
        id,
        user: user.to_string(),
        chat: chat_id,
        message: message_id,
        game,
        token: token.clone(),
        amount: token.amount(token.minimum_amount.0),
        players,
        min_players: options.min_players,
        timeout_seconds: options.timeout_seconds,
        is_private: options.is_private,
        screen: Screen::Amount,
        actions: Vec::new(),
        generation: 0,
        pending_previous_generation: None,
        prompt: None,
        input: None,
        done: false,
    };
    setup.change(ctx, evm).await
}

/// A press on a button of a menu.
pub async fn press(ctx: &Ctx, evm: &Evm, id: &str, generation: &str, index: &str) -> anyhow::Result<()> {
    let setup = evm.store.setup(id)?.map(|body| Setup::parse(&body)).transpose()?;
    let (user, at) = (ctx.user_id().map(|user| user.to_string()), ctx.at());
    let generation: Option<u64> = generation.parse().ok();
    let is_usable = |setup: &Setup| {
        !setup.done
            && Some(&setup.user) == user.as_ref()
            && Some(setup.at()) == at
            && generation.is_some()
            && (generation == Some(setup.generation) || generation == setup.pending_previous_generation)
    };
    let Some(mut setup) = setup.filter(is_usable) else {
        ctx.answer("This setup is unavailable.").await;
        return Ok(());
    };
    let done = match generation == Some(setup.generation) {
        true => setup.press(ctx, evm, index).await,
        false => setup.show(ctx, evm).await,
    };
    match done {
        Ok(()) => ctx.answer("").await,
        Err(error) => {
            warn!("Could not continue an EVM game setup: {error:#}");
            ctx.refuse("Unable to continue. Check the amount, players and wallet balance.").await;
        }
    }
    Ok(())
}

/// The setup that asked the question which this message replies to.
pub fn answered(evm: &Evm, message: &Message) -> Result<Option<String>, StoreError> {
    let Some((user, question)) = author(message).zip(message.reply_to_message.as_ref()) else { return Ok(None) };
    evm.store.asking_setup(user.id, message.chat.id, question.message_id)
}

/// Takes the reply to a question of a setup. Returns whether this message is one.
pub async fn reply(ctx: &Ctx, evm: &Evm, message: &Message, text: &str) -> anyhow::Result<bool> {
    let Some(setup) = answered(evm, message)? else { return Ok(false) };
    let mut setup = Setup::parse(&setup)?;
    if setup.fill(text) {
        setup.change(ctx, evm).await?;
    } else {
        ctx.reply("Invalid value. Reply to the prompt again.").await?;
    }
    Ok(true)
}

impl Setup {
    fn parse(body: &str) -> anyhow::Result<Self> {
        // The error of the parser can quote the text.
        serde_json::from_str(body).ok().context("a game setup is unreadable")
    }

    fn at(&self) -> MessageRef {
        MessageRef { chat_id: self.chat, message_id: self.message }
    }

    fn options(&self) -> Options {
        let Self { timeout_seconds, min_players, is_private, .. } = *self;
        Options { timeout_seconds, min_players, is_private }
    }

    fn save(&self, evm: &Evm) -> anyhow::Result<()> {
        Ok(evm.store.save_setup(&self.id, &json!(self).to_string())?)
    }

    /// Shows a menu that changed.
    async fn change(&mut self, ctx: &Ctx, evm: &Evm) -> anyhow::Result<()> {
        self.pending_previous_generation = Some(self.generation);
        self.generation += 1;
        self.show(ctx, evm).await
    }

    async fn show(&mut self, ctx: &Ctx, evm: &Evm) -> anyhow::Result<()> {
        let (text, mut keyboard) = self.menu(&evm.config.name)?;
        self.actions.clear();
        for button in keyboard.inline_keyboard.iter_mut().flatten() {
            let data = format!("evs:{}:{}:{}", self.id, self.generation, self.actions.len());
            self.actions.extend(button.callback_data.replace(data));
        }
        self.save(evm)?;
        let menu = Outgoing::html(format!("{text}\nNetwork: {}", evm.config.name)).keyboard(keyboard);
        ctx.app.tg.edit_menu(self.at(), false, &menu).await?;
        self.pending_previous_generation = None;
        self.save(evm)
    }

    /// The current menu. Its buttons say what they do, instead of the data that Telegram gets.
    fn menu(&self, network: &str) -> anyhow::Result<(String, InlineKeyboardMarkup)> {
        let Self { game, players, token, .. } = self;
        let creator = self.user.parse()?;
        let symbol = escape_html(&token.symbol);
        let stake = format!("<b>{} {symbol}</b>", self.amount);
        Ok(match self.screen {
            Screen::Amount => {
                let (heading, question) = headline(*game);
                let amounts = MULTIPLES.map(|multiple| {
                    let units = token.minimum_amount.0.saturating_mul(U256::from(multiple));
                    let amount = token.amount(units);
                    (amount.clone(), format!("amount:{amount}"))
                });
                let text = format!("{heading}\n\nToken: <b>{symbol}</b> ({network})\n\n{question}");
                (text, amount_menu(&amounts, CUSTOM_AMOUNT, CANCEL))
            }
            Screen::Players => (players_text(*game, &stake), players_keyboard(*game, creator, NO_AMOUNT)),
            Screen::Confirm => (
                confirm_text(*game, &stake, *players, self.options()),
                confirm_keyboard(*game, creator, NO_AMOUNT, *players, self.options(), true),
            ),
        })
    }

    /// Does what a button of the current menu says.
    async fn press(&mut self, ctx: &Ctx, evm: &Evm, index: &str) -> anyhow::Result<()> {
        let action = index.parse().ok().and_then(|index: usize| self.actions.get(index));
        let action = action.context("the menu has no such button")?.clone();
        // The press proves that the user sees the current menu.
        self.pending_previous_generation = None;
        if let Some(amount) = action.strip_prefix("amount:") {
            self.amount = amount.into();
            self.screen = Screen::Players;
            return self.change(ctx, evm).await;
        }
        let step = match (action.as_str(), Press::parse(&action)) {
            (CUSTOM_AMOUNT, _) => Step::CustomAmount,
            (CANCEL, _) => {
                self.done = true;
                self.save(evm)?;
                return Ok(ctx.app.tg.edit_text(self.at(), &"Game setup cancelled.".into()).await?);
            }
            (_, Some(Press { action: Action::Step(_, step), .. })) => step,
            // A button that only shows something.
            _ => return Ok(()),
        };
        match step {
            Step::Players { players, .. } => self.set_players(players),
            Step::ChangeTimeout { minutes, .. } => {
                self.timeout_seconds = clamp_timeout(self.timeout_seconds.saturating_add(minutes.saturating_mul(60)));
            }
            Step::ChangeMinPlayers { change, .. } => {
                let fewest = i64::from(self.min_players).saturating_add(change);
                self.min_players = clamp_players(self.game, fewest, self.players);
            }
            Step::SetPrivate { is_private, .. } => self.is_private = is_private,
            Step::BackToAmounts => self.screen = Screen::Amount,
            Step::Amount { .. } => self.screen = Screen::Players,
            Step::CustomAmount => return self.ask(ctx, evm, Input::Amount).await,
            Step::CustomPlayers { .. } => return self.ask(ctx, evm, Input::Players).await,
            Step::Confirm { .. } => return self.create(ctx, evm).await,
        }
        self.change(ctx, evm).await
    }

    fn set_players(&mut self, players: u32) {
        self.players = players;
        self.min_players = self.min_players.min(players);
        self.screen = Screen::Confirm;
    }

    async fn ask(&mut self, ctx: &Ctx, evm: &Evm, input: Input) -> anyhow::Result<()> {
        let question = match input {
            Input::Amount => format!("Reply with the amount in {}.", self.token.symbol),
            Input::Players => format!("Reply with the maximum number of players (up to {MAX_PLAYERS})."),
        };
        let reply = ReplyMarkup::ForceReply(ForceReply::builder().force_reply(true).build());
        let asked = ctx.reply(Outgoing::text(question).markup(reply)).await?;
        (self.input, self.prompt) = (Some(input), Some(asked.message_id));
        self.save(evm)
    }

    /// Uses a typed value. Returns whether it is valid.
    fn fill(&mut self, text: &str) -> bool {
        if self.input == Some(Input::Amount) {
            let units = parse_units(text, self.token.decimals).filter(|units| *units >= self.token.minimum_amount.0);
            let Some(units) = units else { return false };
            self.amount = self.token.amount(units);
            self.screen = Screen::Players;
        } else {
            let players = whole_number(text).and_then(|players| u32::try_from(players).ok());
            let players = players.filter(|players| (min_players(self.game)..=MAX_PLAYERS).contains(players));
            let Some(players) = players else { return false };
            self.set_players(players);
        }
        (self.prompt, self.input) = (None, None);
        true
    }

    async fn create(&mut self, ctx: &Ctx, evm: &Evm) -> anyhow::Result<()> {
        let id = format!("setup:{}", self.id);
        if evm.store.action(&id)?.is_none() {
            let (user, amount) = (self.user.parse()?, self.amount.clone());
            let terms = Terms { game: self.game, amount, max_players: self.players, options: self.options() };
            let Some(body) = evm.order(&ctx.app, user, &self.token, &terms).await? else {
                bail!("the wallet cannot pay the stake");
            };
            evm.add(id, user, self.at(), ActionKind::Create, &body, ActionPhase::New)?;
            if let Err(error) = ctx.app.tg.edit_text(self.at(), &CREATING.into()).await {
                warn!("Could not show that an EVM game is on its way: {error}");
            }
        }
        self.done = true;
        self.save(evm)
    }
}
