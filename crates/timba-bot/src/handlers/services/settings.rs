//! `/settings`: what the admins of a group choose for it.

mod replies;
mod screens;

use std::ops::RangeInclusive;

use timba_protocol::games::GameType;
use timba_runtime::warn;

use super::buy_alerts::minimum_label;
use crate::prompts::{ChatSetting, Prompt, PromptKind};
use crate::store::chats::{BuyAlerts, ChatToken, GameSettings, MediaType, Privacy, NO_MEDIA};
use crate::store::Result;
use crate::telegram::{Ctx, MessageRef, Outgoing};
use crate::tokens::Token;
pub use replies::change_setting;
use screens::{named, Screen, MINIMUMS};

/// How many joins a chat can hear about in a minute.
const JOIN_RATES: RangeInclusive<u32> = 0..=30;

/// `/settings`, or `/settings TOKEN` to choose the default token.
pub async fn settings(ctx: &Ctx) -> anyhow::Result<()> {
    let Some(id) = ctx.chat_id() else { return Ok(()) };
    if ctx.is_private() {
        ctx.reply("🚫 Default tokens can only be set in groups or channels.").await?;
        return Ok(());
    }
    let words = ctx.words();
    let Some(token) = words.get(1) else {
        ctx.show(Screen::Main.show(&ctx.app, id)?).await?;
        return Ok(());
    };
    let user = ctx.require_user()?;
    if !is_admin(ctx, id, user).await {
        return Ok(());
    }
    if token.is_empty() {
        ctx.reply_to_sender("Please provide a token ticker.").await?;
        return Ok(());
    }
    let chat = Chat { ctx, id, user };
    match chat.choose_token(token, || true).await? {
        Some(Ok(done)) => ctx.reply(Outgoing::html(done)).await?,
        Some(Err(refusal)) => ctx.reply_to_sender(Outgoing::html(refusal)).await?,
        None => return Ok(()),
    };
    Ok(())
}

/// A press on a chat settings button, with the data after `chat_defaults_`.
pub async fn settings_press(ctx: &Ctx, choice: &str) -> anyhow::Result<()> {
    let (Some(id), Some(user)) = (ctx.chat_id(), ctx.user_id()) else { return Ok(()) };
    if !is_admin(ctx, id, user).await {
        ctx.refuse("Only admins can change chat defaults").await;
        return Ok(());
    }
    let chat = Chat { ctx, id, user };
    let (screen, toast) = chat.press(choice)?;
    chat.show(screen).await?;
    ctx.answer(&toast).await;
    Ok(())
}

/// When Telegram does not say who the admins are, nobody is one.
async fn is_admin(ctx: &Ctx, chat: i64, user: u64) -> bool {
    if ctx.is_private() {
        return false;
    }
    ctx.app.tg.is_chat_admin(chat, user).await.unwrap_or_else(|error| {
        warn!("Could not check whether user {user} is an admin: {error}");
        false
    })
}

fn is_reset(text: &str) -> bool {
    ["clear", "remove"].iter().any(|word| text.eq_ignore_ascii_case(word))
}

fn rate_label(rate: u32) -> String {
    match rate {
        0 => "disabled".into(),
        rate => format!("{rate}/min"),
    }
}

/// A chat, and the admin who changes it.
struct Chat<'a> {
    ctx: &'a Ctx,
    id: i64,
    user: u64,
}

impl Chat<'_> {
    /// Shows a screen in place of the pressed one, or as a new message.
    async fn show(&self, screen: Screen) -> anyhow::Result<()> {
        let prompts = &self.ctx.app.prompts;
        if let Some(at) = self.ctx.at().filter(|_| self.ctx.callback().is_some()) {
            prompts.close(at);
        }
        let shown = self.ctx.show(screen.show(&self.ctx.app, self.id)?).await?;
        if let Screen::Prompt(setting) = screen {
            prompts.open(Prompt { at: shown.at, owner: self.user, kind: PromptKind::ChatSetting(setting) });
        }
        Ok(())
    }

    fn change_games(&self, change: impl FnOnce(&mut GameSettings)) -> Result<()> {
        let change = |games: &mut GameSettings| {
            change(games);
            games.set_by_telegram_id = Some(self.user.to_string());
        };
        self.ctx.app.stores.chats.update_game_settings(self.id, self.ctx.received_at, change)?;
        Ok(())
    }

    fn change_alerts(&self, change: impl FnOnce(&mut BuyAlerts)) -> Result<()> {
        let change = |alerts: &mut BuyAlerts| {
            change(alerts);
            alerts.set_by_telegram_id = Some(self.user.to_string());
        };
        self.ctx.app.stores.chats.update_buy_alerts(self.id, self.ctx.received_at, change)?;
        self.ctx.app.states.services.buy_alerts.changed();
        Ok(())
    }

    fn set_token(&self, token: Option<&Token>) -> Result<()> {
        let chats = &self.ctx.app.stores.chats;
        match token {
            Some(token) => chats.set_default_token(&ChatToken {
                chat_id: self.id,
                token_mint: token.mint.to_base58(),
                token_ticker: token.ticker.clone(),
                set_by_telegram_id: self.user.to_string(),
                set_at: self.ctx.received_at,
            }),
            None => chats.remove_default_token(self.id),
        }?;
        self.ctx.app.states.services.buy_alerts.changed();
        Ok(())
    }

    fn set_players(&self, game: GameType, players: Option<u32>) -> Result<()> {
        self.change_games(|games| match game {
            GameType::Coinflip => games.coinflip_max_players = players,
            GameType::Giveaway => games.giveaway_max_players = players,
        })
    }

    fn set_privacy(&self, game: GameType, privacy: Option<Privacy>) -> Result<()> {
        self.change_games(|games| match game {
            GameType::Coinflip => games.coinflip_default_privacy = privacy,
            GameType::Giveaway => games.giveaway_default_privacy = privacy,
        })
    }

    /// Stores new media, and ends the older replies for the same setting that are still in work.
    /// `prompt` shows the one that this media answers.
    fn set_media(
        &self,
        setting: ChatSetting,
        file: Option<String>,
        kind: Option<MediaType>,
        prompt: Option<MessageRef>,
    ) -> Result<()> {
        match setting {
            ChatSetting::CoinflipMedia => {
                self.change_games(|games| (games.coinflip_video_id, games.coinflip_media_type) = (file, kind))
            }
            ChatSetting::GiveawayMedia => {
                self.change_games(|games| (games.giveaway_video_id, games.giveaway_media_type) = (file, kind))
            }
            _ => self.change_alerts(|alerts| (alerts.media_file_id, alerts.media_type) = (file, kind)),
        }?;
        self.ctx.app.prompts.supersede(self.id, setting, prompt);
        Ok(())
    }

    fn clear(&self, setting: ChatSetting) -> Result<()> {
        match setting {
            ChatSetting::Token => self.set_token(None),
            ChatSetting::Timeout => self.change_games(|games| games.timeout_seconds = None),
            ChatSetting::CoinflipPlayers => self.set_players(GameType::Coinflip, None),
            ChatSetting::GiveawayPlayers => self.set_players(GameType::Giveaway, None),
            media => self.set_media(media, None, None, None),
        }
    }

    /// The token that a user names becomes the default, or `clear` restores the one of the bot.
    /// Gives the HTML that says what happened, or why the token is refused. `None` when the answer
    /// is no longer wanted.
    async fn choose_token(
        &self,
        named: &str,
        is_wanted: impl Fn() -> bool,
    ) -> Result<Option<std::result::Result<String, String>>> {
        if is_reset(named) {
            self.set_token(None)?;
            return Ok(Some(Ok("✅ Default token cleared for this chat. Using bot default token now.".into())));
        }
        let found = self.ctx.app.tokens.find(named).await;
        if !is_wanted() {
            return Ok(None);
        }
        Ok(Some(match found {
            Ok(token) => {
                self.set_token(Some(&token))?;
                Ok(replies::token_set(&token))
            }
            Err(problem) => Err(replies::token_refused(&problem, &self.ctx.app.tokens.for_games())),
        }))
    }

    /// Does what a button says. Gives the screen to show then, and the answer to the press.
    fn press(&self, choice: &str) -> Result<(Screen, String)> {
        let after = |prefix: &str| choice.strip_prefix(prefix).and_then(named);
        let changed = |setting| if setting == ChatSetting::BuyAlertMedia { Screen::BuyAlerts } else { Screen::Main };
        if let Some(setting) = after("clear_") {
            self.clear(setting)?;
            return Ok((changed(setting), "Setting reset to default".into()));
        }
        if let Some(setting) = after("disable_") {
            self.set_media(setting, Some(NO_MEDIA.into()), None, None)?;
            let toast = match setting {
                ChatSetting::CoinflipMedia => "coinflip media disabled - games will send text only",
                ChatSetting::GiveawayMedia => "giveaway media disabled - games will send text only",
                _ => "Buy alert media disabled",
            };
            return Ok((changed(setting), toast.into()));
        }
        if let Some(setting) = after("set_") {
            return Ok((Screen::Prompt(setting), String::new()));
        }
        if let Some(setting) = named(choice) {
            let screen = if setting.is_media() { Screen::Media(setting) } else { Screen::Prompt(setting) };
            return Ok((screen, String::new()));
        }
        if let Some(choice) = choice.strip_prefix("set_") {
            return self.set(choice);
        }
        let screen = match choice {
            "game_coinflip" => Screen::Game(GameType::Coinflip),
            "game_giveaway" => Screen::Game(GameType::Giveaway),
            "privacy_coinflip" => Screen::Privacy(GameType::Coinflip),
            "privacy_giveaway" => Screen::Privacy(GameType::Giveaway),
            "join_notifications" => Screen::Joins,
            "public_game_feed" => Screen::PublicFeed,
            "buy_alerts" => Screen::BuyAlerts,
            "buy_alerts_media" => Screen::Media(ChatSetting::BuyAlertMedia),
            "clear_join_notifications" => {
                self.change_games(|games| {
                    (games.join_notifications_external, games.join_notifications_per_minute) = (None, None);
                })?;
                return Ok((Screen::Main, "Join notifications reset to defaults".into()));
            }
            // "cancel"
            _ => Screen::Main,
        };
        Ok((screen, String::new()))
    }

    /// The buttons that hold the new value.
    fn set(&self, choice: &str) -> Result<(Screen, String)> {
        let main = |toast: &str| Ok((Screen::Main, toast.to_string()));
        let prompt = |setting| Ok((Screen::Prompt(setting), String::new()));
        let (what, value) = choice.rsplit_once('_').unwrap_or_default();
        let on = value == "on";
        match what {
            "public_game_feed" => {
                self.change_games(|games| games.global_public_game_feed = Some(on))?;
                main(if on { "Global public game feed enabled" } else { "Global public game feed disabled" })
            }
            "join_external" => {
                self.change_games(|games| games.join_notifications_external = Some(on))?;
                main(if on { "External notifications enabled" } else { "External notifications disabled" })
            }
            "join_rate" => {
                let Ok(rate) = value.parse() else { return prompt(ChatSetting::JoinRate) };
                self.change_games(|games| games.join_notifications_per_minute = Some(rate))?;
                main(&format!("Rate limit set to {}", rate_label(rate)))
            }
            "privacy_coinflip" | "privacy_giveaway" => {
                let game = if what.ends_with("coinflip") { GameType::Coinflip } else { GameType::Giveaway };
                let privacy = Privacy::parse(value);
                self.set_privacy(game, privacy)?;
                main(if privacy.is_some() { "Privacy setting updated" } else { "Privacy setting reset" })
            }
            "buy_alerts_min" => {
                let Some((_, _, minimum)) = MINIMUMS.iter().find(|(_, name, _)| *name == value) else {
                    return prompt(ChatSetting::BuyAlertMinimum);
                };
                self.change_alerts(|alerts| alerts.min_sol_lamports = *minimum)?;
                Ok((Screen::BuyAlerts, format!("Min buy set to {}", minimum_label(*minimum))))
            }
            _ => {
                self.change_alerts(|alerts| alerts.enabled = on)?;
                let toast = if on { "Buy alerts enabled" } else { "Buy alerts disabled" };
                Ok((Screen::BuyAlerts, toast.into()))
            }
        }
    }
}

#[cfg(test)]
mod tests;
