//! The bot container: its files, network and life.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use indexmap::IndexMap;
use serde_json::json;
use tokio::process::{Child, Command};

use crate::cast::{made_up_key, MNEMONIC};
use crate::fakes::{
    evm, fixedfloat, oracle, telegram, ALPHA_HOST, BETA_HOST, ORACLE_HOST, PLAIN_HOSTS, TELEGRAM_HOST, TLS_HOSTS,
};
use crate::scenario::Scenario;
use crate::tls::Authority;

/// Made up. The fake exchange refuses any other key.
pub const JUPITER_KEY: &str = "parity-made-up-jupiter-key";
pub const LABEL: &str = "timba-parity";
/// States of a thread that has something to do, see `man 5 proc_pid_stat`.
const WORKING: [char; 2] = ['R', 'D'];
const SOCKET_PORT: u16 = 8900;
const INTERNAL_PORT: u16 = 3002;
const CLOCK_SOURCE: &str = include_str!("../clock/clock.c");
/// Real time that podman gets to remove the container of a bot that ended.
const EXIT_LIMIT: Duration = Duration::from_secs(60);

/// Ports of the fakes on the host.
#[derive(Debug, Clone, Copy)]
pub struct Ports {
    pub http: u16,
    pub tls: u16,
    pub sockets: u16,
    /// Where the harness reaches the internal HTTP server of the bot.
    pub internal: u16,
}

pub struct Bot {
    pub name: String,
    pub image: String,
    directory: PathBuf,
    ports: Ports,
    environment: IndexMap<String, String>,
    process: Option<Child>,
    /// Process ids of the bot and its network on the host.
    processes: Vec<u32>,
    /// The process of the bot itself.
    bot: Option<u32>,
}

async fn podman(arguments: &[&str]) -> Result<String> {
    let output = Command::new("podman").args(arguments).stdin(Stdio::null()).output().await.context("run podman")?;
    let shown = arguments.first().copied().unwrap_or_default();
    if !output.status.success() {
        bail!("podman {shown} failed: {}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub async fn kill(name: &str) -> Result<()> {
    podman(&["kill", name]).await.map(drop)
}

fn is_alive(process: u32) -> bool {
    let stat = fs::read_to_string(format!("/proc/{process}/stat")).unwrap_or_default();
    thread_state(&stat).is_some_and(|state| !matches!(state, 'Z' | 'X'))
}

/// The state in `42 (name of the thread) S 1 ...`.
fn thread_state(stat: &str) -> Option<char> {
    stat.rsplit(") ").next()?.chars().next()
}

/// Name of the container of a scenario. It holds the process ID of the harness, so that a later run
/// knows whose container it is.
pub fn container_name(scenario: &str) -> String {
    format!("{LABEL}-{}-{scenario}", std::process::id())
}

/// Removes containers of an earlier run that was stopped by force.
pub async fn remove_leftovers() -> Result<()> {
    let filter = format!("label={LABEL}");
    let names = podman(&["ps", "--all", "--format", "{{.Names}}", "--filter", &filter]).await?;
    for name in names.lines() {
        let harness = name.strip_prefix(LABEL).and_then(|rest| rest.trim_start_matches('-').split('-').next());
        let program = harness.and_then(|id| fs::read_to_string(format!("/proc/{id}/comm")).ok());
        if !program.is_some_and(|program| program.contains("parity")) {
            podman(&["rm", "--force", name]).await?;
        }
    }
    Ok(())
}

/// Compiles the clock library with the C compiler of the host.
pub fn build_clock(directory: &Path) -> Result<PathBuf> {
    let source = directory.join("clock.c");
    let library = directory.join("clock.so");
    fs::write(&source, CLOCK_SOURCE)?;
    let status = std::process::Command::new("cc")
        // A signal handler of the library uses thread variables, so they must need no memory later.
        .args(["-shared", "-fPIC", "-O2", "-Wall", "-Wextra", "-Werror", "-ftls-model=initial-exec", "-o"])
        .arg(&library)
        .arg(&source)
        .status()
        .context("the C compiler `cc` is needed to build the clock library")?;
    ensure!(status.success(), "cc could not build the clock library");
    Ok(library)
}

fn write_secret(path: &Path, text: &str) -> Result<()> {
    fs::write(path, text)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(())
}

impl Bot {
    /// Writes what the container reads: the clock, the certificate and the made-up keys.
    pub fn write_files(&self, clock_library: &Path, authority: &Authority) -> Result<()> {
        let mount = self.directory.join("mount");
        fs::copy(clock_library, mount.join("clock.so")).context("copy the clock library")?;
        authority.write(&mount.join("ca.pem"))?;
        write_secret(&mount.join("mnemonic"), MNEMONIC)?;
        let operator = made_up_key("operator").to_keypair_bytes().to_vec();
        write_secret(&mount.join("operator.json"), &json!(operator).to_string())?;
        write_secret(&mount.join("oracle-token"), oracle::TOKEN)?;
        Ok(fs::write(mount.join("evm.json"), evm::configuration().to_string())?)
    }

    pub fn prepare(name: String, image: &str, directory: &Path, ports: Ports, scenario: &Scenario) -> Result<Self> {
        fs::create_dir_all(directory.join("state"))?;
        let mut environment: IndexMap<String, String> = [
            ("NODE_ENV", "production".to_owned()),
            ("TELEGRAM_TOKEN", telegram::TOKEN.to_owned()),
            ("TELEGRAM_API_ROOT", format!("http://{TELEGRAM_HOST}")),
            ("SOLANA_NETWORK", format!("http://{ALPHA_HOST},http://{BETA_HOST}")),
            ("SOLANA_WS_ENDPOINT", format!("ws://{ALPHA_HOST}:{SOCKET_PORT}")),
            ("ORACLE_API_URL", format!("http://{ORACLE_HOST}")),
            ("ORACLE_API_TOKEN", oracle::TOKEN.to_owned()),
            ("CONTRACT_VERSION", scenario.contract.clone()),
            ("MNEMONIC_FILE", "/parity/mnemonic".to_owned()),
            ("OPERATOR_KEYPAIR_PATH", "/parity/operator.json".to_owned()),
            ("BOT_DB_DIR", "/state".to_owned()),
            ("BOT_INTERNAL_PORT", INTERNAL_PORT.to_string()),
            ("BOT_ADMIN_TELEGRAM_IDS", "700000009".to_owned()),
            ("JUPITER_API_KEY", JUPITER_KEY.to_owned()),
            // A scenario turns the service on with FIXEDFLOAT_ENABLED.
            ("FIXEDFLOAT_API_KEY", fixedfloat::KEY.to_owned()),
            ("FIXEDFLOAT_API_SECRET", fixedfloat::SECRET.to_owned()),
            ("FIXEDFLOAT_REFCODE", "parity".to_owned()),
            // Most scenarios do not want the sweeper. Its own scenario turns it on.
            ("ENABLE_FEE_SWEEPER", "false".to_owned()),
            ("LD_PRELOAD", "/parity/clock.so".to_owned()),
            ("NODE_EXTRA_CA_CERTS", "/parity/ca.pem".to_owned()),
            ("SSL_CERT_FILE", "/parity/ca.pem".to_owned()),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .collect();
        if scenario.evm.is_some() {
            environment.insert("EVM_BOT_CONFIG_FILE".into(), "/parity/evm.json".into());
        }
        environment.extend(scenario.env.clone());
        environment.retain(|_, value| !value.is_empty());
        Ok(Self {
            name,
            image: image.to_owned(),
            directory: directory.to_owned(),
            ports,
            environment,
            process: None,
            processes: Vec::new(),
            bot: None,
        })
    }

    fn arguments(&self) -> Vec<String> {
        let Ports { http, tls, sockets, internal } = self.ports;
        // Only these three ports of the host are open to the container. `-o 127.0.0.1` binds every
        // other connection to the loopback device, so nothing in it can reach the internet.
        let network = format!(
            "pasta:-4,-T,80:{http},-T,443:{tls},-T,{SOCKET_PORT}:{sockets},-o,127.0.0.1,--no-udp,--no-icmp,--no-map-gw"
        );
        let mut out: Vec<String> = ["run", "--rm", "--log-driver", "none", "--pull", "never", "--dns", "127.0.0.1"]
            .map(str::to_owned)
            .to_vec();
        out.extend(["--name".into(), self.name.clone(), "--label".into(), LABEL.into(), "--network".into(), network]);
        out.extend(["--cpus".into(), "1".into(), "--memory".into(), "768m".into()]);
        out.extend(["--security-opt".into(), "label=disable".into()]);
        out.extend(["--publish".into(), format!("127.0.0.1:{internal}:{INTERNAL_PORT}")]);
        // The bot reads this file for every connection, and the file of the host can be very long.
        out.extend(["--hosts-file".into(), "none".into()]);
        for (host, _) in PLAIN_HOSTS.iter().chain(TLS_HOSTS) {
            out.extend(["--add-host".into(), format!("{host}:127.0.0.1")]);
        }
        for (name, value) in &self.environment {
            out.extend(["--env".into(), format!("{name}={value}")]);
        }
        let mount = self.directory.join("mount");
        out.extend(["--volume".into(), format!("{}:/parity:ro", mount.display())]);
        out.extend(["--volume".into(), format!("{}:/parity/clock", mount.join("clock").display())]);
        out.extend(["--volume".into(), format!("{}:/state", self.directory.join("state").display())]);
        out
    }

    pub fn start(&mut self) -> Result<()> {
        let log = fs::OpenOptions::new().create(true).append(true).open(self.directory.join("bot.log"))?;
        let mut arguments = self.arguments();
        arguments.push(self.image.clone());
        let process = Command::new("podman")
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            .kill_on_drop(true)
            .spawn()
            .context("start the bot container")?;
        self.process = Some(process);
        self.bot = None;
        self.processes.clear();
        Ok(())
    }

    /// Looks up the bot and the program that forwards its connections. Returns false until they run.
    pub async fn find_processes(&mut self) -> Result<bool> {
        let Ok(pid) = podman(&["inspect", "--format", "{{.State.Pid}}", &self.name]).await else { return Ok(false) };
        let bot: u32 = pid.parse().with_context(|| format!("process id {pid:?}"))?;
        if bot == 0 {
            return Ok(false);
        }
        let forwarded = format!("80:{}", self.ports.http);
        let forwards = |pid: &u32| {
            let words = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
            words.split(|byte| *byte == 0).any(|word| word == forwarded.as_bytes())
        };
        let all = fs::read_dir("/proc")?.flatten().filter_map(|entry| entry.file_name().to_str()?.parse().ok());
        self.processes = all.filter(forwards).chain([bot]).collect();
        self.bot = Some(bot);
        Ok(true)
    }

    /// The threads of the bot: name, state, and processor time in nanoseconds.
    fn threads(&self) -> Vec<(String, char, u64)> {
        let mut out = Vec::new();
        for pid in &self.processes {
            let Ok(threads) = fs::read_dir(format!("/proc/{pid}/task")) else { continue };
            for thread in threads.flatten() {
                // A thread can end while this reads the list.
                let read = |name: &str| fs::read_to_string(thread.path().join(name)).unwrap_or_default();
                let state = thread_state(&read("stat")).unwrap_or(' ');
                let used = read("schedstat").split(' ').next().and_then(|time| time.parse().ok()).unwrap_or(0);
                out.push((read("comm").trim().to_owned(), state, used));
            }
        }
        out
    }

    /// Names of the threads that run, or that wait for a processor or a disk.
    pub fn working_threads(&self) -> Vec<String> {
        self.threads().into_iter().filter(|(_, state, _)| WORKING.contains(state)).map(|(name, ..)| name).collect()
    }

    /// Processor time that the bot used so far, or `None` while one of its threads runs or waits
    /// for a processor or a disk. On a machine with much to do, a thread can wait for long.
    pub fn processor_time(&self) -> Option<Duration> {
        let threads = self.threads();
        let works = threads.iter().any(|(_, state, _)| WORKING.contains(state));
        (!works).then(|| Duration::from_nanos(threads.iter().map(|(.., used)| used).sum()))
    }

    /// False as soon as the bot ended, even when podman still cleans up.
    pub fn is_running(&mut self) -> bool {
        let container = self.process.as_mut().is_some_and(|process| matches!(process.try_wait(), Ok(None)));
        container && self.bot.is_none_or(is_alive)
    }

    /// Asks the bot to end with SIGTERM, so that it can close its databases. It ends later.
    pub async fn stop(&mut self) -> Result<()> {
        if self.is_running() {
            podman(&["kill", "--signal", "TERM", &self.name]).await?;
        }
        Ok(())
    }

    pub async fn crash(&mut self) -> Result<()> {
        if self.is_running() {
            kill(&self.name).await?;
        }
        self.wait_for_exit().await
    }

    pub async fn wait_for_exit(&mut self) -> Result<()> {
        if let Some(mut process) = self.process.take() {
            tokio::time::timeout(EXIT_LIMIT, process.wait()).await.context("the container did not stop")??;
        }
        Ok(())
    }

    pub fn state(&self) -> PathBuf {
        self.directory.join("state")
    }

    pub fn log(&self) -> String {
        fs::read_to_string(self.directory.join("bot.log")).unwrap_or_default()
    }
}
