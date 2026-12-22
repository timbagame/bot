//! `/status` for the admins and `/oracle` with the rules of the contract.

use std::collections::BTreeMap;
use std::time::Duration;

use futures::future::join_all;
use serde_json::json;
use timba_runtime::solana::pool::endpoint_host;
use timba_runtime::solana::rpc::{RpcError, RpcErrorKind};
use timba_runtime::warn;
use tokio::time::Instant;

use crate::app::App;
use crate::format::{duration, escape_html, grouped};
use crate::telegram::{Ctx, Outgoing};

/// How long an RPC has to answer.
const PROBE_LIMIT: Duration = Duration::from_secs(3);
/// An RPC that needs this long gets a warning.
const SLOW: Duration = Duration::from_millis(800);
const DAY: i64 = 86_400;

/// When the bot started.
pub struct State(Instant);

impl Default for State {
    fn default() -> Self {
        Self(Instant::now())
    }
}

/// `/status`. Everybody but an admin gets no answer.
pub async fn status(ctx: &Ctx) -> anyhow::Result<()> {
    let is_admin = ctx.user_id().is_some_and(|user| ctx.app.config.admins.contains(&user));
    if is_admin && ctx.is_private() {
        ctx.reply(Outgoing::html(report(&ctx.app).await).no_preview()).await?;
    }
    Ok(())
}

async fn report(app: &App) -> String {
    let rpc = app.wallet.rpc();
    let probes = rpc.endpoints().iter().map(|endpoint| probe(app, endpoint));
    let mut lines = vec!["🩺 <b>Bot status</b>".to_string(), String::new(), "<b>RPC endpoints</b>".to_string()];
    let answers = join_all(probes).await;
    for (index, (endpoint, answer)) in rpc.endpoints().iter().zip(answers).enumerate() {
        let active = if endpoint == rpc.active_endpoint() { " (active)" } else { "" };
        let name = format!("{}. {}{active}", index + 1, escape_html(&endpoint_host(endpoint)));
        lines.push(match answer {
            Ok((time, slot)) => {
                let icon = if time < SLOW { "✅" } else { "⚠️" };
                let time = u64::try_from(time.as_millis()).unwrap_or(u64::MAX);
                format!("{icon} {name}: {} ms, slot {}", grouped(time), grouped(slot))
            }
            Err(error) => format!("❌ {name}: {}", explain(&error)),
        });
    }
    let State(started) = app.states.services.status;
    let memory = std::fs::read_to_string("/proc/self/status").ok().and_then(|status| resident_megabytes(&status));
    lines.extend([
        String::new(),
        "<b>Queues</b>".to_string(),
        format!("Active game locks: {}", app.games.busy()),
        pending_creations(app),
        String::new(),
        "<b>Process</b>".to_string(),
        format!("Uptime: {}", uptime(started.elapsed())),
        format!("Memory: {}", memory.map_or("unknown".into(), |megabytes| format!("{megabytes} MB RSS"))),
    ]);
    lines.join("\n")
}

/// How long the endpoint needed to name its slot.
async fn probe(app: &App, endpoint: &str) -> Result<(Duration, u64), RpcError> {
    let started = Instant::now();
    let slot = app.wallet.rpc().request_on(endpoint, "getSlot", json!([]), PROBE_LIMIT).await?;
    let slot = slot.as_u64().ok_or_else(|| RpcError::decode("getSlot gave no slot"))?;
    Ok((started.elapsed(), slot))
}

/// The text of the error itself could name a key.
fn explain(error: &RpcError) -> String {
    match (error.kind, error.status, error.code) {
        (RpcErrorKind::Transport, ..) if *error == RpcError::timed_out() => "timed out".into(),
        (RpcErrorKind::Transport, ..) => "no connection".into(),
        (_, Some(status), _) => format!("answered {status}"),
        (_, _, Some(code)) => format!("refused with code {code}"),
        _ => "unknown answer".into(),
    }
}

fn pending_creations(app: &App) -> String {
    let creations = app.stores.games.all_creations().unwrap_or_else(|error| {
        warn!("Unable to load pending game creations for /status: {error}");
        Vec::new()
    });
    let mut states = BTreeMap::<&str, usize>::new();
    for creation in &creations {
        *states.entry(creation.state.as_str()).or_default() += 1;
    }
    let paused = creations.iter().filter(|creation| creation.recovery_paused_at.is_some()).count();
    let mut parts: Vec<String> = states.iter().map(|(state, count)| format!("{count} {state}")).collect();
    if paused > 0 {
        parts.push(format!("{paused} paused"));
    }
    let parts = if parts.is_empty() { String::new() } else { format!(" ({})", parts.join(", ")) };
    format!("Pending game creations: {}{parts}", creations.len())
}

fn uptime(time: Duration) -> String {
    let seconds = i64::try_from(time.as_secs()).unwrap_or(i64::MAX);
    let (days, rest) = (seconds / DAY, duration(seconds % DAY));
    if days > 0 {
        format!("{days}d {rest}")
    } else {
        rest
    }
}

/// The memory of a process from its `/proc/<id>/status`.
fn resident_megabytes(status: &str) -> Option<u64> {
    let line = status.lines().find_map(|line| line.strip_prefix("VmRSS:"))?;
    let kilobytes: u64 = line.trim().strip_suffix(" kB")?.parse().ok()?;
    Some((kilobytes + 512) / 1024)
}

/// `/oracle`
pub async fn oracle(ctx: &Ctx) -> anyhow::Result<()> {
    let rules = ctx.app.games.program.oracle().await?;
    let time = |seconds: u64| duration(i64::try_from(seconds).unwrap_or(i64::MAX));
    let text = [
        "🔮 <b>Fees and game limits</b>".to_string(),
        String::new(),
        format!("💸 Fee: {}% of each prize pool", rules.fee_percentage),
        format!("⏱️ Game timeout: {} to {}", time(rules.min_timeout), time(rules.max_timeout)),
        format!("👥 Max players: {}", rules.max_tickets),
        format!("⏳ Grace period after expiry: {}", time(rules.oracle_buffer_time)),
        String::new(),
        format!("Oracle: <code>{}</code>", rules.operator),
    ];
    ctx.reply(Outgoing::html(text.join("\n"))).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::games::testing::table;
    use crate::store::games::NewCreation;
    use crate::testing::{test_app_with, TestApp};

    const ENDPOINTS: &[&str] = &[
        "https://one.example/v2/key",
        "https://two.example/?api-key=key",
        "https://user:key@three.example",
        "https://four.example",
        "https://five.example",
        "https://six.example",
    ];

    fn world(admin: u64) -> TestApp {
        let mut test = test_app_with(|config| config.admins = [admin].into());
        let wallet = test.chain.wallet_on(ENDPOINTS);
        Arc::get_mut(&mut test.app).unwrap().wallet = Arc::new(wallet);
        test
    }

    fn create(test: &TestApp, game_address: &str) {
        let creation = NewCreation {
            game_address,
            creator_telegram_id: "7",
            creator_display_name: None,
            amount: 5,
            game_type: "coinflip",
            token_mint: "Mint",
            token_ticker: "AAA",
            max_players: 2,
            min_players: 2,
            chat_id: -100,
            timeout_seconds: 60,
            expires_at: 60_000,
            is_private: false,
            transaction_signature: "sig",
            transaction_blockhash: "hash",
            last_valid_block_height: 9,
            signed_transaction_base64: "AAEC",
            reply_to_message_id: None,
            creation_message_id: None,
        };
        test.app.stores.games.prepare_creation(&creation, 1).unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn admins_see_how_the_bot_is_doing() {
        let test = world(7);
        test.chain.rpc.on(|endpoint, method, params| {
            assert_eq!((method, params), ("getSlot", &json!([])));
            Some(match ENDPOINTS.iter().position(|known| *known == endpoint) {
                Some(0 | 1) => Ok(json!(400_000_000)),
                Some(2) => Err(RpcError::http(503, "Service Unavailable at https://three.example/key", None)),
                Some(3) => Err(RpcError::json_rpc(-32_005, "the key is not valid")),
                Some(4) => Ok(json!("400000000")),
                _ => Err(RpcError::transport("could not connect to https://six.example/key")),
            })
        });
        test.chain.rpc.delay(ENDPOINTS[0], Duration::from_millis(799));
        test.chain.rpc.delay(ENDPOINTS[1], Duration::from_millis(1_200));
        for game in ["a", "b", "c"] {
            create(&test, game);
        }
        assert!(test.app.stores.games.fail_prepared_creation("b", "refused", 2).unwrap());
        tokio::time::sleep(Duration::from_secs(3 * 60 * 60)).await;
        status(&test.message("/status", false)).await.unwrap();

        let [sent] = &test.tg.calls("sendMessage")[..] else { panic!("one answer") };
        assert_eq!((&sent["parse_mode"], &sent["link_preview_options"]["is_disabled"]), (&json!("HTML"), &json!(true)));
        let text = sent["text"].as_str().unwrap();
        let (text, memory) = text.rsplit_once('\n').unwrap();
        let expected = [
            "🩺 <b>Bot status</b>",
            "",
            "<b>RPC endpoints</b>",
            "✅ 1. one.example (active): 799 ms, slot 400,000,000",
            "⚠️ 2. two.example: 1,200 ms, slot 400,000,000",
            "❌ 3. three.example: answered 503",
            "❌ 4. four.example: refused with code -32005",
            "❌ 5. five.example: unknown answer",
            "❌ 6. six.example: no connection",
            "",
            "<b>Queues</b>",
            "Active game locks: 0",
            "Pending game creations: 3 (1 failed, 2 prepared)",
            "",
            "<b>Process</b>",
            "Uptime: 3h",
        ];
        assert_eq!(text.lines().collect::<Vec<_>>(), expected);
        assert!(memory.starts_with("Memory: "), "{memory}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_endpoint_is_out_of_time_after_3_seconds() {
        let test = world(7);
        test.chain.rpc.on(|_, _, _| Some(Ok(json!(1))));
        for endpoint in ENDPOINTS {
            test.chain.rpc.delay(endpoint, Duration::from_secs(60));
        }
        let started = Instant::now();
        status(&test.message("/status", false)).await.unwrap();
        assert_eq!(started.elapsed(), PROBE_LIMIT);
        let text = test.tg.calls("sendMessage")[0]["text"].to_string();
        assert_eq!(text.matches(": timed out").count(), ENDPOINTS.len(), "{text}");
    }

    #[tokio::test]
    async fn nobody_else_gets_an_answer() {
        let test = world(8);
        status(&test.message("/status", false)).await.unwrap();
        let test = world(7);
        status(&test.message("/status", true)).await.unwrap();
        assert!(test.tg.methods().is_empty());
        assert!(test.chain.rpc.calls_for("getSlot").is_empty());
    }

    #[tokio::test]
    async fn pending_creations_are_counted_by_state() {
        let test = world(7);
        assert_eq!(pending_creations(&test.app), "Pending game creations: 0");
        create(&test, "a");
        let database = rusqlite::Connection::open(test.dir.path().join("games.sqlite")).unwrap();
        database.execute("UPDATE pending_game_creations SET recovery_paused_at = 5", ()).unwrap();
        assert_eq!(pending_creations(&test.app), "Pending game creations: 1 (1 prepared, 1 paused)");
        database.execute("DROP TABLE pending_game_creations", ()).unwrap();
        assert_eq!(pending_creations(&test.app), "Pending game creations: 0");
    }

    #[test]
    fn the_uptime_has_days_and_the_rest() {
        let texts = [59, 86_399, 86_400, 2 * 86_400 + 3 * 3_600 + 240].map(|time| uptime(Duration::from_secs(time)));
        assert_eq!(texts, ["59s", "23h 59m", "1d 0s", "2d 3h 4m"]);
    }

    #[test]
    fn linux_tells_the_memory_in_kilobytes() {
        assert_eq!(resident_megabytes("VmPeak:\t  9 kB\nVmRSS:\t  100864 kB\nThreads:\t1\n"), Some(99));
        assert_eq!(resident_megabytes("VmRSS:\t  100863 kB"), Some(98));
        assert_eq!(resident_megabytes("VmRSS:\t  many kB"), None);
        assert_eq!(resident_megabytes("VmRSS:\t  1 MB"), None);
        assert_eq!(resident_megabytes(""), None);
    }

    #[tokio::test(start_paused = true)]
    async fn everybody_can_read_the_rules_of_the_contract() {
        let table = table();
        let operator = table.chain().settings.operator;
        oracle(&table.test.message("/oracle", true)).await.unwrap();
        let expected = [
            "🔮 <b>Fees and game limits</b>",
            "",
            "💸 Fee: 2% of each prize pool",
            "⏱️ Game timeout: 1m to 1d",
            "👥 Max players: 40",
            "⏳ Grace period after expiry: 1h",
            "",
            &format!("Oracle: <code>{operator}</code>"),
        ];
        let sent = &table.test.tg.calls("sendMessage")[0];
        assert_eq!((sent["text"].as_str().unwrap(), &sent["parse_mode"]), (&*expected.join("\n"), &json!("HTML")));
    }
}
