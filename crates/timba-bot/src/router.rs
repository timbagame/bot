//! Decides which handler takes an update. The order matches the registration order of the
//! TypeScript bot, because the first match wins.

use crate::telegram::Ctx;

/// Keys that must not run at the same time: one user's updates, and actions on one game.
pub fn order_keys(ctx: &Ctx) -> Vec<String> {
    let Some(user) = ctx.user_id() else { return Vec::new() };
    let game = ctx
        .callback_data()
        .filter(|data| data.starts_with("join_") || data.starts_with("refresh_"))
        .and_then(|data| data.split('_').nth(1));
    std::iter::once(user.to_string()).chain(game.map(|address| format!("game_{address}"))).collect()
}

pub async fn route(ctx: &Ctx) -> anyhow::Result<()> {
    let _ = ctx;
    Ok(())
}
