//! Alerts in the chats that asked for them when someone buys their token.

mod feed;
mod pairs;
#[cfg(test)]
mod tests;
mod text;

use std::sync::Arc;
use std::time::Duration;

use futures::future::join_all;
use indexmap::IndexSet;
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::{warn, Shutdown};
use tokio::sync::Notify;
use tokio::time::Instant;

use self::feed::Feed;
use self::pairs::Pairs;
use self::text::Details;
use crate::app::App;
use crate::cache::Cache;
use crate::config::DefaultToken;
use crate::format::{amount, amount_number};
use crate::limits::RateLimiter;
use crate::store::chats::{BuyAlerts, ChatToken, MediaType, NO_MEDIA};
use crate::store::swaps::{OpenSwap, SwapKind};
use crate::telegram::{Media, Outgoing};

/// How many alerts a chat gets in a minute.
const PER_MINUTE: usize = 10;
/// How long the bot remembers that it posted a buy. Both sources report it within minutes.
const REMEMBERED: Duration = Duration::from_secs(60 * 60);
const KEPT: usize = 10_000;
/// Nobody wants to hear about a buy much later.
const WANTED: Duration = Duration::from_secs(2 * 60);

pub struct State {
    changed: Notify,
    pairs: Pairs,
    /// The buys that went to a chat, by chat and signature.
    posted: Cache<(i64, String), ()>,
    /// The alerts of each chat in this minute.
    recent: RateLimiter<i64>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            changed: Notify::new(),
            pairs: Pairs::default(),
            posted: Cache::new(KEPT),
            recent: RateLimiter::new(Duration::from_secs(60)),
        }
    }
}

impl State {
    /// A chat chose other alerts or another token.
    pub fn changed(&self) {
        self.changed.notify_one();
    }
}

/// Someone got a token for another one.
#[derive(Debug, Clone, PartialEq)]
struct Buy {
    signature: String,
    mint: Address,
    trader: Address,
    /// What they paid, when it was SOL.
    lamports: Option<u64>,
    /// What they paid, in whole tokens, for the text only.
    paid: Option<f64>,
    /// The symbol of the token that they paid with.
    symbol: Option<String>,
    /// What they got, in whole tokens, for the text only.
    amount: f64,
    exchange: Option<String>,
}

/// Posts token buys to the chats that asked for them, until the shutdown.
pub async fn follow_buys(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    let mut feed = Feed::new();
    feed.watch(watched_mints(&app)?);
    loop {
        let next = async {
            tokio::time::sleep_until(feed.next).await;
            feed.poll(&app).await
        };
        tokio::select! {
            () = shutdown.wait() => return Ok(()),
            () = app.states.services.buy_alerts.changed.notified() => feed.watch(watched_mints(&app)?),
            buys = next => buys.into_iter().for_each(|buy| announce(&app, buy)),
        }
    }
}

/// Posts a swap that a user just made with the bot. The feed reports it too, but later.
pub fn announce_swap(app: &Arc<App>, swap: &OpenSwap) {
    let OpenSwap { user, plan, signed, .. } = swap;
    let (Some(signed), Ok(trader)) = (signed, app.wallet.address(*user)) else { return };
    if plan.kind != SwapKind::Swap {
        return;
    }
    let buy = Buy {
        signature: signed.signature.clone(),
        mint: plan.to.mint,
        trader,
        lamports: (plan.from.mint == WRAPPED_SOL_MINT).then_some(plan.amount),
        paid: Some(amount_number(plan.amount, plan.from.decimals)),
        symbol: Some(plan.from.ticker.clone()),
        amount: amount_number(plan.amount_out, plan.to.decimals),
        exchange: Some("jupiter".into()),
    };
    announce(app, buy);
}

fn watched_mints(app: &App) -> anyhow::Result<IndexSet<Address>> {
    let mut mints = IndexSet::new();
    for (chat, alerts) in app.stores.chats.enabled_buy_alerts()? {
        let token = app.stores.chats.default_token(chat)?;
        let (mint, _) = watched_token(Some(&alerts), token.as_ref(), &app.config.default_token);
        mints.extend(mint.parse::<Address>().ok());
    }
    Ok(mints)
}

/// Posts a buy in the background, so that a slow chat does not stop the feed.
fn announce(app: &Arc<App>, buy: Buy) {
    let shared = app.clone();
    app.tasks.spawn("buy alert", async move {
        if let Err(error) = post(&shared, &buy).await {
            warn!("Could not post the buy {}: {error:#}", buy.signature);
        }
    });
}

/// A chat that gets an alert.
struct Target {
    chat: i64,
    ticker: String,
    media: Option<Media>,
}

async fn post(app: &App, buy: &Buy) -> anyhow::Result<()> {
    let targets = targets(app, buy)?;
    if targets.is_empty() {
        return Ok(());
    }
    let end = Instant::now() + WANTED;
    let tg = app.tg.while_wanted(move || Instant::now() < end);
    let (pairs, sol, is_new_holder) =
        tokio::join!(pairs::of(app, &buy.mint), app.prices.quote(&WRAPPED_SOL_MINT), is_new_holder(app, buy));
    let details = Details { pair: pairs.first().cloned(), sol_usd: sol.map(|quote| quote.usd), is_new_holder };
    let bot = app.tg.me().map(|me| me.username.as_str());
    join_all(targets.into_iter().map(|Target { chat, ticker, media }| {
        let text = text::alert(buy, &ticker, &details, app.explorer());
        let alert = Outgoing::html(text).no_preview().keyboard(text::button(&buy.mint, &ticker, bot));
        let alert = media.into_iter().fold(alert, Outgoing::media);
        let tg = &tg;
        async move {
            if let Err(error) = tg.send_with_fallback(chat, alert).await {
                warn!("Could not post a buy alert to {chat}: {error}");
            }
        }
    }))
    .await;
    Ok(())
}

/// The chats that want this buy and did not get it yet. From now on, it counts as posted there.
fn targets(app: &App, buy: &Buy) -> anyhow::Result<Vec<Target>> {
    let state = &app.states.services.buy_alerts;
    let mint = buy.mint.to_base58();
    let mut targets = Vec::new();
    for (chat, alerts) in app.stores.chats.enabled_buy_alerts()? {
        let token = app.stores.chats.default_token(chat)?;
        let (watched, ticker) = watched_token(Some(&alerts), token.as_ref(), &app.config.default_token);
        let key = (chat, buy.signature.clone());
        let is_wanted = watched == mint
            && buy.lamports.unwrap_or(0) >= alerts.min_sol_lamports.unwrap_or(0)
            && state.posted.get(&key).is_none()
            && state.recent.call(chat, PER_MINUTE).is_ok();
        if is_wanted {
            state.posted.put(key, (), REMEMBERED);
            targets.push(Target { chat, ticker: ticker.into(), media: media(&alerts) });
        }
    }
    Ok(targets)
}

fn media(alerts: &BuyAlerts) -> Option<Media> {
    let id = alerts.media_file_id.as_deref().map(str::trim).filter(|id| !id.is_empty() && *id != NO_MEDIA)?;
    Some(match alerts.media_type.unwrap_or(MediaType::Video) {
        MediaType::Photo => Media::Photo(id.into()),
        MediaType::Video => Media::Video(id.into()),
        MediaType::Animation => Media::Animation(id.into()),
    })
}

/// Whether the buyer had none of the token before. `None` when the chain does not say it.
async fn is_new_holder(app: &App, buy: &Buy) -> Option<bool> {
    let transaction = match app.wallet.rpc().get_transaction(&buy.signature).await {
        Ok(transaction) => transaction?,
        Err(error) => {
            warn!("Could not check who bought in {}: {error}", buy.signature);
            return None;
        }
    };
    let (mint, trader) = (buy.mint.to_base58(), buy.trader.to_base58());
    let had_some = transaction.raw["meta"]["preTokenBalances"].as_array()?.iter().any(|balance| {
        balance["mint"] == mint.as_str()
            && balance["owner"] == trader.as_str()
            && balance["uiTokenAmount"]["amount"] != "0"
    });
    Some(!had_some)
}

/// The mint and the ticker of the token whose buys a chat gets: the one chosen for its alerts, or
/// its default token, or the default token of the bot.
pub fn watched_token<'a>(
    alerts: Option<&'a BuyAlerts>,
    chat: Option<&'a ChatToken>,
    bot: &'a DefaultToken,
) -> (&'a str, &'a str) {
    let filled = |text: &'a Option<String>| text.as_deref().map(str::trim).filter(|text| !text.is_empty());
    match alerts.and_then(|alerts| Some((filled(&alerts.token_mint)?, filled(&alerts.token_ticker)))) {
        Some((mint, ticker)) => (mint, ticker.unwrap_or("TOKEN")),
        None => chat.map_or((&bot.mint, &bot.ticker), |chat| (&chat.token_mint, &chat.token_ticker)),
    }
}

/// The smallest buy that a chat gets, or `Off` when it gets all of them.
pub fn minimum_label(lamports: Option<u64>) -> String {
    match lamports.unwrap_or(0) {
        0 => "Off".into(),
        lamports => format!("{} SOL", amount(lamports, 9)),
    }
}
