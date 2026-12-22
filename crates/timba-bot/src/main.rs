use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand};
use timba_bot::config::{internal_port, secret, Config};
use timba_bot::http::Network;
use timba_bot::wallet::Wallet;
use timba_bot::{admin, startup, verify_state, App};
use timba_runtime::signal::Termination;
use timba_runtime::{error, http_client, info, Shutdown};

#[derive(Parser)]
#[command(name = "timba-bot", version, about = "Timba Telegram bot")]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Run the bot (default).
    Serve,
    /// Exit 0 when the local bot answers `GET /health` (container probe).
    Healthcheck,
    /// Check that this version can use the files of the running bot. Changes nothing.
    VerifyState(verify_state::Files),
    #[command(flatten)]
    Admin(admin::Command),
}

fn main() -> ExitCode {
    timba_runtime::time::mark_process_start();
    match run(Cli::parse().command.unwrap_or(Command::Serve)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            error!("{error:#}");
            ExitCode::FAILURE
        }
    }
}

fn run(command: Command) -> anyhow::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let result = runtime.block_on(async {
        match command {
            Command::Serve => serve().await,
            Command::Healthcheck => healthcheck().await,
            Command::VerifyState(files) => verify(&files),
            Command::Admin(command) => admin::run(&app()?, command).await,
        }
    });
    // A blocked thread, for example a slow name lookup, must not hold up the end.
    runtime.shutdown_timeout(Duration::from_millis(100));
    result
}

fn app() -> anyhow::Result<Arc<App>> {
    Ok(Arc::new(App::new(Config::from_env()?)?))
}

async fn serve() -> anyhow::Result<()> {
    // First of all: a stop during the start must end the bot, not be ignored.
    let shutdown = Shutdown::new();
    let mut signals = Termination::listen();
    tokio::spawn({
        let shutdown = shutdown.clone();
        async move {
            loop {
                let signal = signals.recv().await;
                info!("🛑 Received {signal}, shutting down gracefully...");
                // Another signal must not cut off the payments that the first one waits for.
                shutdown.trigger();
            }
        }
    });
    startup::run(app()?, shutdown).await
}

fn verify(files: &verify_state::Files) -> anyhow::Result<()> {
    let secret = secret("FIXEDFLOAT_API_SECRET", "FixedFloat API secret")?;
    let wallet = Wallet::from_config(&Config::from_env()?, Arc::new(Network::new()?))?;
    verify_state::run(files, secret.as_deref(), |telegram_id| Ok(wallet.address(telegram_id)?))
}

async fn healthcheck() -> anyhow::Result<()> {
    let port = internal_port()?;
    let client = http_client::client_builder().timeout(Duration::from_secs(4)).build()?;
    let response = client.get(format!("http://127.0.0.1:{port}/health")).send().await?;
    anyhow::ensure!(response.status().is_success(), "the bot answered {}", response.status());
    Ok(())
}
