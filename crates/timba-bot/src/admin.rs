//! Commands for operators, for example `podman exec bot timba-bot show-swap-stats`.

use std::sync::Arc;

use clap::builder::NonEmptyStringValueParser;
use clap::Subcommand;

use crate::app::App;
use crate::games;
use crate::handlers::{services, swaps, wallet};

#[derive(Debug, Clone, PartialEq, Eq, Subcommand)]
pub enum Command {
    /// End games on the chain that the database does not know. Stop the bot first.
    ///
    /// The running bot does the same every day. Only one process at a time can swap the tokens of a
    /// player for the fees of a refund.
    CloseOrphanedGames,
    /// Create the accounts that receive the swap fees in these tokens.
    InitializeReferralTokenAccounts {
        #[arg(required = true, value_name = "MINT")]
        mints: Vec<String>,
    },
    /// Print the game creations that the bot remembers.
    ListPendingGameCreations { game_address: Option<String> },
    /// Give up a game creation that the bot cannot finish, so that its creator can play again.
    ResolvePendingGameCreation(Resolution),
    /// Print how often each token was swapped.
    ShowSwapStats,
    /// Swap the tokens of the operator that are worth more than $5 into SOL.
    SweepToSol,
    /// Lightning deposits that need a person.
    #[command(subcommand)]
    Lightning(LightningCommand),
}

#[derive(Debug, Clone, PartialEq, Eq, clap::Args)]
pub struct Resolution {
    pub game_address: String,
    /// The state it must still have.
    #[arg(long, value_parser = ["prepared", "submitted", "unknown", "confirmed"])]
    pub state: String,
    /// Say that you checked the chain.
    #[arg(long, required = true)]
    pub confirm: bool,
    /// What you saw on the chain.
    #[arg(long, value_parser = NonEmptyStringValueParser::new())]
    pub reason: String,
    #[arg(long, env = "SERVICE_ADMIN_ACTOR", default_value = "service-admin")]
    pub actor: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Subcommand)]
pub enum LightningCommand {
    /// Print the deposits that are unknown, settling or in an emergency.
    List,
    /// Close one of them, so that the user can start a new deposit. Moves no money.
    Abandon {
        id: String,
        /// Say that you asked the provider.
        #[arg(long, required = true)]
        confirm: bool,
        /// What the provider said.
        #[arg(long, value_parser = NonEmptyStringValueParser::new())]
        reason: String,
    },
}

pub async fn run(app: &Arc<App>, command: Command) -> anyhow::Result<()> {
    let list = match command {
        Command::CloseOrphanedGames => return games::close_orphans(app).await,
        Command::InitializeReferralTokenAccounts { mints } => return wallet::open_referral_accounts(app, &mints).await,
        Command::ListPendingGameCreations { game_address } => games::list_creations(app, game_address.as_deref())?,
        Command::ResolvePendingGameCreation(resolution) => return games::resolve_creation(app, &resolution),
        Command::ShowSwapStats => swaps::stats(app)?,
        Command::SweepToSol => return swaps::sweep_everything(app).await,
        Command::Lightning(LightningCommand::List) => services::open_deposits(app)?,
        Command::Lightning(LightningCommand::Abandon { id, reason, .. }) => {
            return services::abandon_deposit(app, &id, &reason);
        }
    };
    println!("{list}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::test_app;
    use clap::{CommandFactory, Parser};
    use timba_protocol::address::WRAPPED_SOL_MINT;

    #[derive(Parser)]
    struct Cli {
        #[command(subcommand)]
        command: Command,
    }

    fn parse(line: &str) -> Option<Command> {
        Cli::try_parse_from(line.split(' ')).ok().map(|cli| cli.command)
    }

    #[tokio::test]
    async fn every_command_runs_its_part() {
        for line in ["bot lightning list", "bot lightning abandon id --confirm --reason said"] {
            let error = run(&test_app().app, parse(line).expect(line)).await.unwrap_err();
            assert_eq!(error.to_string(), "FixedFloat must be configured to read its journal");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn tokens_become_sol_with_the_key_of_the_operator() {
        let test = test_app();
        let price = serde_json::json!({ WRAPPED_SOL_MINT.to_base58(): { "usdPrice": 150 } });
        test.http.json("/price/v3", 200, price);
        let error = run(&test.app, parse("bot sweep-to-sol").unwrap()).await.unwrap_err();
        assert!(error.to_string().contains("Operator keypair"), "{error}");
        let market = crate::handlers::swaps::testing::Market::open();
        run(&market.test.app, parse("bot sweep-to-sol").unwrap()).await.unwrap();
    }

    #[tokio::test]
    async fn the_statistics_need_the_history() {
        let test = test_app();
        run(&test.app, parse("bot show-swap-stats").unwrap()).await.unwrap();
        let file = rusqlite::Connection::open(test.dir.path().join("transaction-history.sqlite")).unwrap();
        file.execute_batch("DROP TABLE swap_stats").unwrap();
        run(&test.app, parse("bot show-swap-stats").unwrap()).await.unwrap_err();
    }

    #[tokio::test(start_paused = true)]
    async fn the_commands_of_games_run_their_part() {
        let table = crate::games::testing::table();
        for line in
            ["bot close-orphaned-games", "bot list-pending-game-creations", "bot list-pending-game-creations game"]
        {
            run(&table.test.app, parse(line).expect(line)).await.expect(line);
        }
        let line = "bot resolve-pending-game-creation game --state unknown --confirm --reason seen";
        let error = run(&table.test.app, parse(line).unwrap()).await.unwrap_err();
        assert_eq!(error.to_string(), "No game creation intent found for game");
    }

    #[test]
    fn the_help_says_that_the_bot_must_not_run() {
        let help = Cli::command().find_subcommand("close-orphaned-games").unwrap().get_about().unwrap().to_string();
        assert!(help.ends_with("Stop the bot first"), "{help}");
    }

    #[tokio::test]
    async fn the_accounts_for_swap_fees_need_real_mints() {
        let command = parse("bot initialize-referral-token-accounts a b").unwrap();
        let error = run(&test_app().app, command).await.unwrap_err();
        assert_eq!(error.to_string(), "a is not the address of a mint");
        assert_eq!(parse("bot initialize-referral-token-accounts"), None);
    }

    #[test]
    fn a_decision_needs_its_evidence() {
        let valid = "bot resolve-pending-game-creation game --state prepared --confirm --reason seen --actor me";
        let expected = Resolution {
            game_address: "game".into(),
            state: "prepared".into(),
            confirm: true,
            reason: "seen".into(),
            actor: "me".into(),
        };
        assert_eq!(parse(valid), Some(Command::ResolvePendingGameCreation(expected)));
        for missing in ["game ", " --state prepared", " --confirm", " --reason seen", " seen", "prepared "] {
            assert_eq!(parse(&valid.replacen(missing, "", 1)), None, "without{missing}");
        }
        assert_eq!(parse(&valid.replace("prepared", "delivered")), None);
        assert_eq!(parse(&valid.replace("seen", "")), None, "an empty reason");
        assert_eq!(parse("bot lightning abandon id --reason said"), None);
        assert_eq!(parse("bot lightning abandon id --confirm"), None);
        assert_eq!(parse("bot initialize-referral-token-accounts"), None);
    }
}
