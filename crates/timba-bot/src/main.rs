use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand};
use timba_bot::config::{internal_port, Config};
use timba_bot::{admin, startup, App};
use timba_runtime::signal::on_termination;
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
    #[command(flatten)]
    Admin(admin::Command),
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
            Command::Admin(command) => admin::run(&app()?, command).await,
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

fn app() -> anyhow::Result<Arc<App>> {
    Ok(Arc::new(App::new(Config::from_env()?)?))
}

async fn serve() -> anyhow::Result<()> {
    // First of all: a stop during the start must end the bot, not be ignored.
    let shutdown = Shutdown::new();
    on_termination({
        let shutdown = shutdown.clone();
        move |signal| {
            info!("🛑 Received {signal}, shutting down gracefully...");
            shutdown.trigger();
        }
    });
    startup::run(app()?, shutdown).await
}

async fn healthcheck() -> anyhow::Result<()> {
    let port = internal_port()?;
    let client = http_client::client_builder().timeout(Duration::from_secs(4)).build()?;
    let response = client.get(format!("http://127.0.0.1:{port}/health")).send().await?;
    anyhow::ensure!(response.status().is_success(), "the bot answered {}", response.status());
    Ok(())
}
