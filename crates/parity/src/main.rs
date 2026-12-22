//! Proves that two bot images behave the same.
//!
//! `parity record` plays scenarios against an image and writes transcripts, `parity compare`
//! explains the differences between two sets of transcripts, and `parity check` does both.

mod bot;
mod clock;
mod coverage;
mod fakes;
mod faults;
mod record;
mod runner;
mod scenario;
mod sync;
mod tls;
mod transcript;
mod world;

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use clap::{Args, Parser, Subcommand};
use parity::{cast, chain, evm};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::runner::{Options, Recording};
use crate::scenario::Scenario;
use crate::tls::Authority;
use crate::transcript::{compare, write::render};

const DEFAULT_IMAGE: &str = "localhost/timba-bot:smoke";

#[derive(Parser)]
#[command(about = "Records what a bot image does against fake services and compares two recordings")]
struct Command {
    /// Folder with `scenarios`, `transcripts` and `differences.toml`.
    #[arg(long, default_value = "crates/parity", global = true)]
    home: PathBuf,
    #[command(subcommand)]
    action: Action,
}

#[derive(Subcommand)]
enum Action {
    /// Plays scenarios and writes one transcript per scenario.
    Record {
        #[command(flatten)]
        run: Run,
        /// Where the transcripts go. Left out: the committed transcripts of the reference.
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// Writes COVERAGE.md and prints what has no scenario.
    Coverage,
    /// Compares two folders with transcripts.
    Compare { reference: PathBuf, candidate: PathBuf },
    /// Records an image and compares it with the committed transcripts.
    Check {
        #[command(flatten)]
        run: Run,
    },
}

#[derive(Args, Clone)]
struct Run {
    #[arg(long, default_value = DEFAULT_IMAGE)]
    image: String,
    /// The image that runs after each restart of a scenario. It continues with the databases of the
    /// other one. Left out: the same image.
    #[arg(long)]
    after_restart: Option<String>,
    /// Scenarios to play, by name. Left out: all of them.
    scenarios: Vec<String>,
    /// Scenarios that run at the same time.
    #[arg(long, default_value_t = 6)]
    jobs: usize,
    /// Folder for the files of the run. It is replaced.
    #[arg(long, default_value = "target/parity")]
    work: PathBuf,
}

fn choose(home: &Path, wanted: &[String]) -> Result<Vec<Scenario>> {
    let all: Vec<Scenario> = runner::scenario_files(&home.join("scenarios"))?
        .iter()
        .map(|path| Scenario::load(path))
        .collect::<Result<_>>()?;
    for name in wanted {
        ensure!(all.iter().any(|scenario| scenario.name == *name), "there is no scenario {name:?}");
    }
    Ok(all.into_iter().filter(|scenario| wanted.is_empty() || wanted.contains(&scenario.name)).collect())
}

/// Plays one scenario on one thread. With more threads, a look at the bot could come while another
/// thread still holds back an answer, and the bot would look idle.
fn play(options: &Options, authority: &Authority, scenario: Scenario) -> Result<(String, Result<Recording>, Duration)> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let started = Instant::now();
    let recording = runtime.block_on(runner::record(options, authority, &scenario));
    Ok((scenario.name, recording, started.elapsed()))
}

/// Plays the scenarios. Returns the names of those that failed.
async fn record(home: &Path, run: &Run, out: &Path) -> Result<Vec<String>> {
    let started = Instant::now();
    let scenarios = choose(home, &run.scenarios)?;
    bot::remove_leftovers().await?;
    std::fs::create_dir_all(&run.work)?;
    std::fs::create_dir_all(out)?;
    let work = run.work.canonicalize()?;
    let options = Arc::new(Options {
        image: run.image.clone(),
        after_restart: run.after_restart.clone(),
        clock_library: bot::build_clock(&work)?,
        work,
    });
    let authority = Arc::new(Authority::create()?);
    let places = Arc::new(Semaphore::new(run.jobs.max(1)));
    let mut runs = JoinSet::new();
    for scenario in scenarios {
        let (options, authority, places) = (options.clone(), authority.clone(), places.clone());
        runs.spawn(async move {
            let _place = places.acquire_owned().await?;
            tokio::task::spawn_blocking(move || play(&options, &authority, scenario)).await?
        });
    }
    let mut failed = Vec::new();
    while let Some(result) = runs.join_next().await {
        let (name, recording, took) = result??;
        let problems = match recording {
            Ok(Recording { transcript, problems }) => {
                std::fs::write(out.join(format!("{name}.json")), render(&transcript))?;
                problems
            }
            Err(error) => vec![format!("{error:#}")],
        };
        println!("{} {name} ({:.1} s)", if problems.is_empty() { "ok    " } else { "FAILED" }, took.as_secs_f64());
        for problem in &problems {
            println!("    {problem}");
        }
        if !problems.is_empty() {
            failed.push(name);
        }
    }
    failed.sort();
    println!("recorded in {:.0} s", started.elapsed().as_secs_f64());
    Ok(failed)
}

fn read_transcripts(folder: &Path) -> Result<Vec<(String, serde_json::Value)>> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(folder).with_context(|| format!("read {}", folder.display()))? {
        let path = entry?.path();
        if path.extension().is_some_and(|extension| extension == "json") {
            let name = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
            let text = std::fs::read_to_string(&path)?;
            out.push((name, serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))?));
        }
    }
    out.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(out)
}

/// Prints the report. Returns true when every difference is expected.
fn compare_folders(home: &Path, reference: &Path, candidate: &Path, wanted: &[String]) -> Result<bool> {
    let expected = compare::load_expected(&home.join("differences.toml"))?;
    let chosen = |name: &str| wanted.is_empty() || wanted.iter().any(|wanted| wanted == name);
    let (reference, candidate) = (read_transcripts(reference)?, read_transcripts(candidate)?);
    let mut found = Vec::new();
    let mut compared = 0;
    let mut missing = Vec::new();
    for (name, left) in reference.iter().filter(|(name, _)| chosen(name)) {
        match candidate.iter().find(|(other, _)| other == name) {
            Some((_, right)) => {
                found.extend(compare::compare(left, right)?);
                compared += 1;
            }
            None => missing.push(name.clone()),
        }
    }
    let extra = candidate.iter().filter(|(name, _)| chosen(name) && !reference.iter().any(|(other, _)| other == name));
    missing.extend(extra.map(|(name, _)| name.clone()));
    let unused = compare::explain(&mut found, &expected);
    print!("{}", compare::report(&found));
    for name in &missing {
        println!("only one side has a transcript of {name}");
    }
    if wanted.is_empty() {
        for entry in unused {
            println!("an expected difference did not happen: {} at {}", entry.scenario, entry.place);
        }
    }
    let open = found.iter().filter(|difference| difference.reason.is_none()).count();
    let money = found.iter().filter(|difference| difference.reason.is_none() && difference.money).count();
    println!(
        "\n{compared} scenarios compared: {open} differences ({money} about money), {} expected differences",
        found.len() - open
    );
    Ok(open == 0 && missing.is_empty())
}

async fn run(command: Command) -> Result<bool> {
    let home = command.home;
    if !home.join("scenarios").is_dir() {
        bail!("{} has no scenarios. Run this in the root of the repository", home.display());
    }
    let transcripts = home.join("transcripts");
    match command.action {
        Action::Record { run, out } => {
            let out = out.unwrap_or(transcripts);
            Ok(record(&home, &run, &out).await?.is_empty())
        }
        Action::Coverage => coverage::write(&home).map(|()| true),
        Action::Compare { reference, candidate } => compare_folders(&home, &reference, &candidate, &[]),
        Action::Check { run } => {
            let out = run.work.join("transcripts");
            if out.exists() {
                std::fs::remove_dir_all(&out)?;
            }
            let failed = record(&home, &run, &out).await?;
            let same = compare_folders(&home, &transcripts, &out, &run.scenarios)?;
            if !failed.is_empty() {
                println!("scenarios that failed: {}", failed.join(", "));
            }
            Ok(same && failed.is_empty())
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    match run(Command::parse()).await {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!("{error:#}");
            ExitCode::from(2)
        }
    }
}
