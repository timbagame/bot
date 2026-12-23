//! A new game: `/cf 5 TEST 3 private` creates it at once, and without an amount the menus open.

use alloy_primitives::{Address, U256};
use anyhow::{ensure, Context};
use frankenstein::types::Message;
use timba_protocol::games::{game_capabilities, validate_game_draft, Chain, GameDraft, GameType};
use timba_runtime::warn;

use super::body::Body;
use super::commands::words;
use super::journal::COINFLIP;
use super::token::{find, Decimal, Token};
use super::{setup, Evm};
use crate::app::App;
use crate::handlers::games::{invites_someone, is_amount};
use crate::setup::{default_players, Choices, Options};
use crate::store::evm::{ActionKind, ActionPhase};
use crate::telegram::Ctx;

/// The most players of a game.
pub const MAX_PLAYERS: u32 = 100;
pub const CREATING: &str = "⏳ Creating game…";
const GIVEAWAY: u8 = 1;

/// What the first words after a game command mean.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Wish<'a> {
    /// Without an amount the menus open.
    pub amount: Option<&'a str>,
    pub token: Option<&'a str>,
}

impl<'a> Wish<'a> {
    pub fn read<T: AsRef<str>>(words: &'a [T]) -> Self {
        let word = |index: usize| words.get(index).map(AsRef::as_ref);
        let Some(first) = word(0) else { return Self::default() };
        if words.len() == 1 && !is_amount(first) {
            return Self { amount: None, token: Some(first) };
        }
        let is_other = |word: &str| ["USD", "PRIVATE", "PUBLIC"].iter().any(|other| other.eq_ignore_ascii_case(word));
        Self { amount: Some(first), token: word(1).filter(|word| !is_amount(word) && !is_other(word)) }
    }
}

/// The terms of a game, before the token and the balance are checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Terms {
    pub game: GameType,
    pub amount: String,
    pub max_players: u32,
    /// The timeout is in seconds.
    pub options: Options,
}

impl Terms {
    /// The stake in base units, when the token and the contract allow the game.
    fn stake(&self, token: &Token) -> anyhow::Result<U256> {
        let Self { game, amount, max_players, options } = self;
        let draft = GameDraft {
            game_type: *game,
            token_mint: token.address.to_string(),
            amount: amount.clone(),
            min_players: options.min_players.into(),
            max_players: (*max_players).into(),
            timeout_minutes: options.timeout_seconds as f64 / 60.0,
            is_private: options.is_private,
        };
        let minimum = token.amount(token.minimum_amount.0);
        let stake = validate_game_draft(&draft, token.decimals.into(), &minimum, &game_capabilities(Chain::Evm))?;
        Ok(U256::from(stake))
    }

    fn body(&self, token: &Token, stake: U256) -> anyhow::Result<Body> {
        let Options { timeout_seconds, min_players, is_private } = self.options;
        Ok(Body {
            token: Some(token.address),
            amount: Some(Decimal(stake)),
            game_type: Some(if self.game == GameType::Coinflip { COINFLIP } else { GIVEAWAY }),
            min_players: Some(min_players),
            max_players: Some(self.max_players),
            timeout: Some(timeout_seconds.try_into()?),
            is_private: Some(is_private),
            ..Body::new()
        })
    }
}

impl Evm {
    /// The body of a new game, or `None` when the wallet cannot pay its stake.
    pub async fn order(&self, app: &App, user: u64, token: &Token, terms: &Terms) -> anyhow::Result<Option<Body>> {
        let stake = terms.stake(token)?;
        let owner: Address = app.wallet.evm_signer(user)?.address();
        if self.chain.token_balance(token.address, owner).await? < stake {
            return Ok(None);
        }
        terms.body(token, stake).map(Some)
    }
}

pub async fn game(ctx: &Ctx, evm: &Evm, user: u64, game: GameType, args: &str) -> anyhow::Result<()> {
    if let Err(error) = create(ctx, evm, user, game, args).await {
        warn!("Could not create an EVM game: {error:#}");
        let command = if game == GameType::Coinflip { "cf" } else { "ga" };
        let usage = format!(
            "Use /{command} AMOUNT [TOKEN] [PLAYERS] [private]. Check the token minimum and your wallet balance."
        );
        ctx.reply(usage).await?;
    }
    Ok(())
}

async fn create(ctx: &Ctx, evm: &Evm, user: u64, game: GameType, args: &str) -> anyhow::Result<()> {
    let (app, id) = (&ctx.app, ctx.update.update_id.to_string());
    if evm.store.action(&id)?.is_some() {
        // Telegram can deliver a command again. It already has its game.
        return Ok(());
    }
    let message: &Message = ctx.message().context("a command has no message")?;
    if game == GameType::Coinflip && invites_someone(message, user) {
        ctx.reply("Challenges only work with Solana tokens.").await?;
        return Ok(());
    }
    if evm.store.is_busy(user)? {
        ctx.reply(evm.busy_text()).await?;
        return Ok(());
    }
    let chat = message.chat.id;
    let words: Vec<&str> = words(args).collect();
    let amount = Wish::read(&words).amount;
    let rest = words.get(usize::from(amount.is_some())..).unwrap_or_default();
    let is_number = |word: &&&str| word.bytes().all(|byte| byte.is_ascii_digit());
    let players = rest.iter().find(is_number).copied();
    let privacy = rest.iter().find(|word| matches!(**word, "private" | "public")).copied();
    let is_dollars = |word: &str| word.eq_ignore_ascii_case("USD");
    let symbol =
        rest.iter().find(|word| Some(**word) != players && Some(**word) != privacy && !is_dollars(word)).copied();

    let tokens = evm.tokens().await?;
    let token = match symbol {
        Some(symbol) => find(&tokens, symbol).context("unknown token")?,
        None => evm.default_token(&tokens, chat)?,
    };
    let settings = app.stores.chats.game_settings(chat)?;
    let default = default_players(game, settings.as_ref(), MAX_PLAYERS);
    let max_players = players.map_or(Ok(default), str::parse).context("too many players")?;
    let mut options = Options::new(game, max_players, Choices::default(), settings.as_ref());
    let Some(amount) = amount else { return setup::open(ctx, evm, user, game, token, default, options).await };
    if amount.contains('$') || rest.iter().any(|word| is_dollars(word)) {
        let refusal = "USD pricing is unavailable for this token on this network. Enter the amount in token units.";
        ctx.reply(refusal).await?;
        return Ok(());
    }
    ensure!(options.min_players <= max_players, "too few players");
    if let Some(privacy) = privacy {
        options.is_private = privacy == "private";
    }
    let terms = Terms { game, amount: amount.into(), max_players, options };
    let Some(body) = evm.order(app, user, token, &terms).await? else {
        let (ticker, name) = (token.ticker(), &evm.config.name);
        let text = format!("Insufficient {ticker}. Use /balance in private chat to fund your {name} wallet.");
        ctx.reply(text).await?;
        return Ok(());
    };
    let shown = ctx.reply(CREATING).await?;
    evm.add(id, user, (&shown).into(), ActionKind::Create, &body, ActionPhase::New)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_words_name_an_amount_and_a_token() {
        for (words, amount, token) in [
            (&[][..], None, None),
            (&["test"], None, Some("test")),
            (&["5"], Some("5"), None),
            (&["5", "test"], Some("5"), Some("test")),
            // The number of players and the options are no tokens.
            (&["5", "3"], Some("5"), None),
            (&["5", "private"], Some("5"), None),
            (&["5", "Public", "test"], Some("5"), None),
            (&["5", "usd"], Some("5"), None),
            (&["test", "3"], Some("test"), None),
        ] {
            assert_eq!(Wish::read(words), Wish { amount, token }, "{words:?}");
        }
    }
}
