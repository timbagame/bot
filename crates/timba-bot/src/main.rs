use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand};
use timba_bot::{app::App, config::secret, config::Config, http::Network, server, telegram::poll};
use timba_bot::{verify_state, wallet::Wallet};
use timba_runtime::{error, http, http_client, info, signal::Termination, warn, Shutdown};

/// Shorter than `StopTimeout` in the Quadlet, so the bot still ends by itself.
const FINISH_LIMIT: Duration = Duration::from_secs(70);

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
}

fn main() -> ExitCode {
    timba_runtime::time::mark_process_start();
    let cli = Cli::parse();
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("Could not start the runtime: {error}");
            return ExitCode::FAILURE;
        }
    };
    let result = runtime.block_on(async {
        match cli.command.unwrap_or(Command::Serve) {
            Command::Serve => serve().await,
            Command::Healthcheck => healthcheck().await,
            Command::VerifyState(files) => {
                let secret = secret("FIXEDFLOAT_API_SECRET", "FixedFloat API secret")?;
                let wallet = Wallet::from_config(&Config::from_env()?, Arc::new(Network::new()?))?;
                verify_state::run(&files, secret.as_deref(), |telegram_id| Ok(wallet.address(telegram_id)?))
            }
        }
    });
    runtime.shutdown_timeout(Duration::from_millis(100));
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            error!("{error:#}");
            ExitCode::FAILURE
        }
    }
}

async fn serve() -> anyhow::Result<()> {
    // First of all: a stop during startup must end the bot, not be ignored.
    let shutdown = Shutdown::new();
    let mut termination = Termination::listen();
    tokio::spawn({
        let shutdown = shutdown.clone();
        async move {
            let signal = termination.recv().await;
            info!("🛑 Received {signal}, shutting down gracefully...");
            shutdown.trigger();
        }
    });
    let app = Arc::new(App::new(Config::from_env()?)?);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", app.config.internal_port)).await?;
    info!("🤖 Bot internal API listening on port {}", app.config.internal_port);
    let server = tokio::spawn({
        let (router, shutdown) = (server::router(app.clone()), shutdown.clone());
        async move { http::serve(listener, router, async move { shutdown.wait().await }).await }
    });
    let polled = poll::run(&app, &shutdown).await;
    shutdown.trigger();
    if !app.tasks.wait_idle(FINISH_LIMIT).await {
        warn!("{} task(s) did not finish in time", app.tasks.running());
    }
    server.await??;
    polled?;
    info!("✅ Bot stopped successfully");
    Ok(())
}

async fn healthcheck() -> anyhow::Result<()> {
    let port = Config::from_env()?.internal_port;
    let client = http_client::client_builder().timeout(Duration::from_secs(4)).build()?;
    let response = client.get(format!("http://127.0.0.1:{port}/health")).send().await?;
    anyhow::ensure!(response.status().is_success(), "the bot answered {}", response.status());
    Ok(())
}
