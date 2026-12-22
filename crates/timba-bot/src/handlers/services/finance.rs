//! `/finance`: what the bot earned and spent.

mod capital;
mod ledger;
mod report;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};

use futures::future::join_all;
use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;
use timba_runtime::error;
use timba_runtime::time::now_ms;

pub use ledger::fill_finance_history;

use self::report::{Known, Report};
use crate::app::App;
use crate::config::FINANCE_ADMINS;
use crate::keyboards::Keyboard;
use crate::telegram::{Ctx, MessageRef, Outgoing, TgError};

const DAY_MS: i64 = 86_400_000;
const FAILED: &str = "❌ Unable to build the finance report right now. Please try again later.";

#[derive(Default)]
pub struct State {
    /// The admins whose report is being built.
    building: Mutex<HashSet<u64>>,
    /// Held by whoever adds to the history, because two at once would read the same transactions.
    reading: tokio::sync::Mutex<()>,
}

/// Ends with the report, in any way.
struct Building {
    app: Arc<App>,
    admin: u64,
}

impl Building {
    /// `None` while another report for this admin is being built.
    fn start(app: &Arc<App>, admin: u64) -> Option<Self> {
        let building = &app.states.services.finance.building;
        let is_first = building.lock().unwrap_or_else(PoisonError::into_inner).insert(admin);
        is_first.then(|| Self { app: app.clone(), admin })
    }
}

impl Drop for Building {
    fn drop(&mut self) {
        let building = &self.app.states.services.finance.building;
        building.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.admin);
    }
}

/// Everybody else gets no answer.
fn admin(ctx: &Ctx) -> Option<u64> {
    ctx.user_id().filter(|user| ctx.is_private() && FINANCE_ADMINS.contains(user))
}

/// `/finance`
pub async fn finance(ctx: &Ctx) -> anyhow::Result<()> {
    let Some(admin) = admin(ctx) else { return Ok(()) };
    let Some(building) = Building::start(&ctx.app, admin) else {
        ctx.reply("⏳ Your finance report is already being built.").await?;
        return Ok(());
    };
    let loading = ctx.reply("⏳ Building the finance report. You can continue using the bot.").await?;
    let at = MessageRef::from(&loading);
    let app = ctx.app.clone();
    show_later(building, 30, at, async move { app.tg.edit_text(at, &FAILED.into()).await });
    Ok(())
}

/// The buttons under a report. `period` is `7d`, `30d` or `90d`.
pub async fn show_finance(ctx: &Ctx, period: &str) -> anyhow::Result<()> {
    let (admin, days) = (admin(ctx), period.trim_end_matches('d').parse()?);
    let (Some(admin), Some(at)) = (admin, ctx.at()) else {
        ctx.answer("").await;
        return Ok(());
    };
    let Some(building) = Building::start(&ctx.app, admin) else {
        ctx.answer("Your finance report is already being built.").await;
        return Ok(());
    };
    ctx.answer("Refreshing finance report…").await;
    let shared = ctx.clone();
    show_later(building, days, at, async move { shared.reply(FAILED).await.map(drop) });
    Ok(())
}

/// Puts the report in the message `at` when it is ready.
fn show_later(
    building: Building,
    days: u16,
    at: MessageRef,
    fail: impl Future<Output = Result<(), TgError>> + Send + 'static,
) {
    building.app.tasks.clone().spawn("finance report", async move {
        let Err(error) = show(&building.app, days, at).await else { return };
        error!("Unable to build finance report: {error:#}");
        if let Err(error) = fail.await {
            error!("Unable to report finance background failure: {error}");
        }
    });
}

async fn show(app: &App, days: u16, at: MessageRef) -> anyhow::Result<()> {
    let keyboard = Keyboard::new()
        .text("7 days", "finance:7d")
        .text("30 days", "finance:30d")
        .text("90 days", "finance:90d")
        .build();
    let report = build(app, days).await?;
    match app.tg.edit_text(at, &Outgoing::html(report).keyboard(keyboard)).await {
        Err(error) if !error.is_not_modified() => Err(error.into()),
        _ => Ok(()),
    }
}

async fn build(app: &App, days: u16) -> anyhow::Result<String> {
    let (claimable, deposits, is_current) =
        tokio::join!(ledger::claimable(app), capital::deposits(app), ledger::catch_up(app));
    let now = now_ms();
    let (start, end) = (now - i64::from(days) * DAY_MS, now + 1);
    let mut report = Report {
        days,
        events: app.stores.history.events(start, end)?,
        sponsors: app.stores.history.sponsored(start, end)?,
        claimable,
        deposits,
        progress: app.stores.history.backfill_progress()?,
        is_current,
        tokens: HashMap::new(),
        sol_usd: None,
    };
    let mints: Vec<Address> = report.mints().into_iter().filter_map(|mint| mint.parse().ok()).collect();
    let priced: Vec<Address> = mints.iter().copied().chain([WRAPPED_SOL_MINT]).collect();
    let names: Vec<String> = mints.iter().map(Address::to_base58).collect();
    let (prices, tokens) =
        tokio::join!(app.prices.refresh(&priced), join_all(names.iter().map(|mint| app.tokens.find(mint))));
    let usd = |mint: &Address| prices.get(mint).map(|quote| quote.usd);
    report.sol_usd = usd(&WRAPPED_SOL_MINT);
    let known = tokens.into_iter().flatten().map(|token| {
        (token.mint.to_base58(), Known { usd: usd(&token.mint), ticker: token.ticker, decimals: token.decimals })
    });
    report.tokens = known.collect();
    Ok(report.html())
}
