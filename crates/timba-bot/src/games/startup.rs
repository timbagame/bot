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

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use timba_protocol::contracts::ContractVersion;
    use timba_runtime::solana::rpc::RpcError;

    use super::super::testing::{table, table_with};
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn the_start_reads_the_rules_and_the_height() {
        for (version, requests) in [(ContractVersion::V0_2_0, 0), (ContractVersion::V0_3_0, 1)] {
            let table = table_with(version, |_| ());
            start(&table.test.app).await.unwrap();
            assert_eq!(table.test.app.games.program.max_players(), 40);
            assert_eq!(table.oracle_requests("/token-policies").len(), requests);
        }
        let table = table();
        let app = &table.test.app;
        start(app).await.unwrap();
        // The minute before the first refund runs from the start.
        table.wait(Duration::from_secs(61)).await;
        assert!(unclear::is_past_start(app).await.unwrap());
    }

    #[tokio::test(start_paused = true)]
    async fn the_bot_starts_without_an_answer() {
        let table = table();
        table.test.chain.rpc.on(|_, _, _| Some(Err(RpcError::http(500, "", None))));
        start(&table.test.app).await.unwrap();
    }
}
