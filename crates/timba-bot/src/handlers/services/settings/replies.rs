//! New values that an admin sends as a reply to a prompt.

use std::time::Duration;

use frankenstein::types::Message;
use timba_protocol::games::GameType;
use timba_protocol::Address;
use timba_runtime::env::js_trim;
use timba_runtime::warn;

use super::screens::Screen;
use super::{is_admin, is_reset, rate_label, Chat, JOIN_RATES};
use crate::amounts::{self, AmountError};
use crate::args::whole_number;
use crate::error::PromptRefused;
use crate::format::{duration, name_html};
use crate::handlers::services::buy_alerts::minimum_label;
use crate::prompts::{ChatSetting, Filling, Prompt};
use crate::setup::{clamp_players, clamp_timeout, min_players};
use crate::store::chats::MediaType;
use crate::telegram::{Ctx, Media, Outgoing};
use crate::tokens::{Token, TokenProblem};

/// How long Telegram may take to show a video, and to deliver the news about it.
const PREVIEW_TIME: Duration = Duration::from_secs(5);
const NEWS_TIME: Duration = Duration::from_secs(2);
/// The limits of the smallest buy that a chat can choose: 0.001 and 10000 SOL.
const MINIMUM_BUY: std::ops::RangeInclusive<u64> = 1_000_000..=10_000_000_000_000;
/// Tokens to name when the one of the user is refused.
const NAMED_TOKENS: usize = 10;

/// A new value for a chat setting: a text, or media in the message of the update. The prompt
/// closes after `Ok`.
pub async fn change_setting(ctx: &Ctx, setting: ChatSetting, prompt: &Prompt, filling: &Filling) -> anyhow::Result<()> {
    let Some(message) = ctx.message() else { return Ok(()) };
    let chat = Chat { ctx, id: prompt.at.chat_id, user: prompt.owner };
    let is_admin = is_admin(ctx, chat.id, chat.user).await;
    if !filling.is_current() {
        return Ok(());
    }
    if !is_admin {
        ctx.reply_to_sender("🔒 Only group administrators can update chat defaults.").await?;
        return Ok(());
    }
    let text = js_trim(message.text.as_deref().unwrap_or_default());
    if setting.is_media() {
        let done = change_media(&chat, setting, message, text, filling).await?;
        tell_in_time(&chat, done, filling).await;
        return Ok(());
    }
    let done = if setting == ChatSetting::Token {
        let token = chat.named_token(text).await;
        if !filling.is_current() {
            return Ok(());
        }
        chat.choose_token(token.map_err(refuse)?.as_ref())?
    } else {
        change_number(&chat, setting, text)?
    };
    ctx.reply(Outgoing::html(done)).await?;
    chat.show(Screen::Main).await
}

/// The prompt stays open for a reply with a valid value.
fn refuse(reason: impl std::fmt::Display) -> anyhow::Error {
    PromptRefused::err(format!("{reason}\n\nReply to the prompt to try again."))
}

pub fn token_set(token: &Token) -> String {
    let ticker = name_html(&token.ticker);
    format!(
        "✅ Default token set to {ticker}\n🏷️ Token mint: <code>{}</code>\n\n\
        All games and transactions will now use {ticker} by default unless specified otherwise.",
        token.mint
    )
}

pub fn token_refused(problem: &TokenProblem, supported: &[(Address, &str)]) -> String {
    let reason = match problem {
        TokenProblem::Unknown(name) => {
            format!("❌ Token \"{}\" not found. Check it, or paste the address of the token.", name_html(name))
        }
        problem => problem.html(),
    };
    let mut text = format!("{reason}\n\n📋 Supported tokens:\n");
    for (_, ticker) in supported.iter().take(NAMED_TOKENS) {
        text += &format!("• {}\n", name_html(ticker));
    }
    if supported.len() > NAMED_TOKENS {
        text += &format!("... and {} more.", supported.len() - NAMED_TOKENS);
    }
    text
}

/// Stores a setting that is a number, and says so in HTML.
fn change_number(chat: &Chat, setting: ChatSetting, text: &str) -> anyhow::Result<String> {
    let players = |game: GameType| {
        if is_reset(text) {
            chat.set_players(game, None)?;
            return Ok("✅ Reset to bot default.".into());
        }
        let limit = chat.ctx.app.games.program.max_players();
        let players = whole_number(text).ok_or_else(|| {
            let lowest = min_players(game);
            refuse(format!("❌ Invalid number. Please enter a value between {lowest}-{limit}."))
        })?;
        let players = clamp_players(game, players, limit);
        chat.set_players(game, Some(players))?;
        Ok(format!("✅ Default {} players set to {players}.", game.as_str()))
    };
    match setting {
        ChatSetting::CoinflipPlayers => players(GameType::Coinflip),
        ChatSetting::GiveawayPlayers => players(GameType::Giveaway),
        ChatSetting::BuyAlertMinimum => {
            let minimum = minimum_buy(text)
                .ok_or_else(|| refuse("❌ Invalid amount. Enter a number between 0.001 and 10000 SOL, or 0 / off."))?;
            chat.change_alerts(|alerts| alerts.min_sol_lamports = minimum)?;
            Ok(format!("✅ Min buy set to {}", minimum_label(minimum)))
        }
        ChatSetting::JoinRate => {
            let rate = whole_number(text).and_then(|rate| u32::try_from(rate).ok());
            let rate = rate.filter(|rate| JOIN_RATES.contains(rate)).ok_or_else(|| {
                refuse(format!("❌ Invalid rate. Please enter a number between 0 and {}.", JOIN_RATES.end()))
            })?;
            chat.change_games(|games| games.join_notifications_per_minute = Some(rate))?;
            Ok(format!("✅ Rate limit set to {}", rate_label(rate)))
        }
        _ if is_reset(text) => {
            chat.change_games(|games| games.timeout_seconds = None)?;
            Ok("✅ Reset timeout to bot default.".into())
        }
        _ => {
            let seconds = whole_number(text).ok_or_else(|| refuse("❌ Please enter a valid number of seconds."))?;
            let seconds = clamp_timeout(seconds);
            chat.change_games(|games| games.timeout_seconds = Some(seconds))?;
            Ok(format!("✅ Default game timeout set to {}.", duration(seconds)))
        }
    }
}

/// The smallest buy to post, in lamports: `0.25`, `0,25 SOL` or `off`. The inner `None` posts all
/// buys, the outer one means that nobody can read the text.
fn minimum_buy(text: &str) -> Option<Option<u64>> {
    let text = text.to_lowercase().replace(',', ".");
    if matches!(text.as_str(), "off" | "none") {
        return Some(None);
    }
    match amounts::parse(text.strip_suffix("sol").unwrap_or(&text), 9) {
        Ok(lamports) if MINIMUM_BUY.contains(&lamports) => Some(Some(lamports)),
        Err(AmountError::Zero) => Some(None),
        _ => None,
    }
}

/// The file of a photo, a GIF or a video that Telegram delivered with this message.
fn attachment(message: &Message) -> Option<(MediaType, &str)> {
    if let Some(video) = &message.video {
        return Some((MediaType::Video, &video.file_id));
    }
    if let Some(animation) = &message.animation {
        return Some((MediaType::Animation, &animation.file_id));
    }
    let largest = message.photo.as_ref()?.last()?;
    Some((MediaType::Photo, &largest.file_id))
}

/// Stores the media of a message, or the video whose file ID is its text, and says so in HTML.
async fn change_media(
    chat: &Chat<'_>,
    setting: ChatSetting,
    message: &Message,
    text: &str,
    filling: &Filling,
) -> anyhow::Result<String> {
    let at = filling.at();
    if is_reset(text) {
        chat.set_media(setting, None, None, Some(at))?;
        let is_alert = setting == ChatSetting::BuyAlertMedia;
        return Ok(if is_alert { "✅ Buy alert media cleared." } else { "✅ Reset to bot default." }.into());
    }
    let (kind, file) = match attachment(message) {
        Some(attachment) => attachment,
        None => {
            preview(chat.ctx, text, filling).await?;
            (MediaType::Video, text)
        }
    };
    chat.set_media(setting, Some(file.into()), Some(kind), Some(at))?;
    let label = match kind {
        MediaType::Photo => "image",
        MediaType::Animation => "GIF",
        MediaType::Video => "video",
    };
    Ok(match setting {
        ChatSetting::CoinflipMedia => {
            format!("✅ Default coinflip {label} set. New games will use this {label}.")
        }
        ChatSetting::GiveawayMedia => {
            format!("✅ Default giveaway {label} set. New games will use this {label}.")
        }
        _ => format!("✅ Buy alert {label} set."),
    })
}

/// Shows the video with this file ID, because only then it is certain that Telegram can send it.
/// Also fails when a newer action replaced this one.
async fn preview(ctx: &Ctx, file: &str, filling: &Filling) -> anyhow::Result<()> {
    // Telegram also reads URLs here, which have other characters.
    if file.is_empty() || !file.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')) {
        return Err(refuse("❌ Invalid file ID. Please send a valid Telegram file ID."));
    }
    let video = Outgoing::text("Video preview for this setting.").media(Media::Video(file.into())).silent();
    let ctx = ctx.while_wanted(filling.current_check());
    let shown = tokio::time::timeout(PREVIEW_TIME, ctx.reply(video)).await;
    if filling.is_current() && matches!(shown, Ok(Ok(message)) if message.video.is_some()) {
        return Ok(());
    }
    Err(refuse(
        "❌ Telegram could not preview this video. Check that the file ID is for a video from this bot, \
        or send the media directly. Your current media was not changed.",
    ))
}

/// Says that new media is stored. The next media does not wait for a slow Telegram.
async fn tell_in_time(chat: &Chat<'_>, done: String, filling: &Filling) {
    let ctx = chat.ctx.while_wanted(filling.current_check());
    let news = async {
        ctx.reply(Outgoing::html(done)).await?;
        Chat { ctx: &ctx, ..*chat }.show(Screen::Main).await
    };
    match tokio::time::timeout(NEWS_TIME, news).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => warn!("Could not say that a media setting changed: {error:#}"),
        Err(_) => warn!("Could not say in time that a media setting changed"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::ERROR_SHOWN;

    #[test]
    fn a_minimum_is_a_number_of_sol() {
        for (text, minimum) in [
            ("off", None),
            ("NONE", None),
            ("0", None),
            ("0.0 SOL", None),
            ("0.001", Some(1_000_000)),
            ("0,25", Some(250_000_000)),
            ("2 sol", Some(2_000_000_000)),
            (".5sol", Some(500_000_000)),
            ("10000", Some(10_000_000_000_000)),
        ] {
            assert_eq!(minimum_buy(text), Some(minimum), "{text}");
        }
        for text in ["", "sol", "-1", "0.000999999", "10000.000000001", "1.5.5", "1k", "0.0000000001", "$5"] {
            assert_eq!(minimum_buy(text), None, "{text}");
        }
    }

    #[test]
    fn a_refused_token_names_others() {
        let mint = Address([1; 32]);
        let few = token_refused(&TokenProblem::Unknown("<X>".into()), &[(mint, "A&B")]);
        assert_eq!(
            few,
            "❌ Token \"&lt;X&gt;\" not found. Check it, or paste the address of the token.\n\n\
            📋 Supported tokens:\n• A&amp;B\n"
        );
        let many = token_refused(&TokenProblem::Ambiguous("X".into()), &[(mint, "T"); 12]);
        let lines: Vec<_> = many.lines().collect();
        assert!(lines[0].starts_with("❌ Several tokens use the name <code>X</code>."), "{many}");
        assert_eq!((lines.len(), lines[13]), (14, "... and 2 more."));
        assert!(!token_refused(&TokenProblem::Ambiguous("X".into()), &[(mint, "T"); 10]).contains("more."));
    }

    #[test]
    fn a_token_can_have_the_name_error() {
        let mint = Address([1; 32]);
        let token = Token { mint, ticker: "ERROR".into(), decimals: 6, native: false };
        let set = token_set(&token);
        assert!(set.starts_with(&format!("✅ Default token set to {ERROR_SHOWN}\n")), "{set}");
        assert!(set.contains(&format!("will now use {ERROR_SHOWN} by default")), "{set}");
        let refused = token_refused(&TokenProblem::Unknown("ERROR".into()), &[(mint, "ERROR")]);
        assert!(refused.starts_with(&format!("❌ Token \"{ERROR_SHOWN}\" not found.")), "{refused}");
        assert!(refused.ends_with(&format!("\n• {ERROR_SHOWN}\n")), "{refused}");
    }
}
