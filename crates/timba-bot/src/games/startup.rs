//! Checks before the bot takes updates.

use std::sync::Arc;

use timba_protocol::contracts::PROGRAM_ID;
use timba_protocol::Address;
use timba_runtime::{info, warn};

use super::{minimum, unclear};
use crate::app::App;
use crate::format::{amount, duration};

/// Reads the rules of the program and of the oracle, and logs what is wrong with them. The bot
/// starts anyway: every game reads them again.
pub async fn start(app: &Arc<App>) -> anyhow::Result<()> {
    let program = &app.games.program;
    info!("Timba program: {PROGRAM_ID}, contract {}", program.version().as_str());
    match program.oracle().await {
        Ok(rules) => {
            info!("Oracle found, operator: {}", rules.operator);
            info!("Oracle max tickets set to {}", rules.max_tickets);
            let buffer = rules.oracle_buffer_time;
            info!("Oracle buffer time set to {buffer} seconds (~{})", duration(i64::try_from(buffer)?));
        }
        Err(error) => warn!("Oracle not found, it might need to be initialized: {error}"),
    }
    let mint = Address::parse(&app.config.default_token.mint)?;
    match (app.tokens.by_address(&mint).await, minimum(app, &mint).await) {
        (Ok(token), Ok(least)) => info!("Token minimum: {} {}", amount(least, token.decimals), token.ticker),
        (token, least) => warn!("The default token is not ready for games: {:?}, {:?}", token.err(), least.err()),
    }
    // Refunds wait until every payment from before the start is on the chain or expired.
    if let Err(error) = unclear::is_past_start(app).await {
        warn!("The height of the chain is not readable: {error}");
    }
    Ok(())
}
