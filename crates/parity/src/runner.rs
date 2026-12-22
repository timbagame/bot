//! Plays one scenario against one bot container.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, ensure, Context, Result};
use indexmap::IndexMap;
use serde_json::{json, Value};
use timba_protocol::address::find_associated_token_address;
use timba_protocol::contracts::{
    ata, close_game_instruction, join_game_instruction, refund_player_instruction, CloseGameAccounts, JoinGameAccounts,
    RefundPlayerAccounts, PROGRAM_ID,
};
use timba_protocol::plans::{create_associated_token_account_idempotent_instruction, transfer_sol_instruction};
use timba_protocol::{AccountMeta, Address, Instruction};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::Instant;

use crate::bot::{Bot, Ports};
use crate::cast::{address_of, made_up_key, wallet_key, User};
use crate::evm;
use crate::fakes::fixedfloat::hmac_sha256;
use crate::fakes::html::visible_text;
use crate::fakes::{self, fixedfloat, oracle, solana};
use crate::record::Event;
use crate::scenario::{
    duration, json_text, units, ChainStep, EvmStep, Fate, HttpStep, LightningStep, MarketStep, OutsideAction, Restart,
    Scenario, Step,
};
use crate::sync::lock;
use crate::tls::Authority;
use crate::transcript;
use crate::world::World;

const START_LIMIT: Duration = Duration::from_secs(120);
/// Bot time without any request that ends a step.
const SETTLE: Duration = Duration::from_secs(7);
/// The harness looks this often if the bot still works.
const LOOK: Duration = Duration::from_millis(6);
/// Real time without a request and without work before the clock may move.
const QUIET: Duration = Duration::from_millis(20);
/// The same, while the bot has no open request for updates.
const QUIET_UNPOLLED: Duration = Duration::from_millis(80);
/// A bot that uses less processor time than this between two looks is idle.
const IDLE_WORK: Duration = Duration::from_micros(500);
/// The bot has to be idle at so many looks in a row. When the machine has much to do, the harness gets
/// its requests late, but it also looks late.
const IDLE_LOOKS: u32 = 3;
/// A step that keeps the bot busy for longer than this bot time never ends.
const SETTLE_LIMIT: Duration = Duration::from_secs(900);
/// Bot time that the bot gets to end after SIGTERM.
const STOP_LIMIT: Duration = Duration::from_secs(60);
/// Real time that one request may take before the run is stuck.
const STUCK: Duration = Duration::from_secs(60);

pub struct Options {
    pub image: String,
    /// The image after a restart, when it is another one.
    pub after_restart: Option<String>,
    pub work: PathBuf,
    pub clock_library: PathBuf,
}

pub struct Recording {
    pub transcript: Value,
    /// Things that a scenario expected and did not see, and requests that no fake knows.
    pub problems: Vec<String>,
}

struct Player<'a> {
    world: Arc<World>,
    options: &'a Options,
    scenario: &'a Scenario,
    bot: Bot,
    ports: Ports,
    problems: Vec<String>,
    /// The HTTP request of this step, while the bot works on it.
    request: Option<JoinHandle<Result<Value>>>,
}

async fn free_port() -> Result<u16> {
    Ok(TcpListener::bind("127.0.0.1:0").await?.local_addr()?.port())
}

pub async fn record(options: &Options, authority: &Authority, scenario: &Scenario) -> Result<Recording> {
    let directory = options.work.join(&scenario.name);
    if directory.exists() {
        std::fs::remove_dir_all(&directory).with_context(|| format!("clear {}", directory.display()))?;
    }
    std::fs::create_dir_all(directory.join("mount"))?;
    let container = crate::bot::container_name(&scenario.name);
    let world = Arc::new(World::create(scenario, &directory, &container)?);

    let http = TcpListener::bind("127.0.0.1:0").await?;
    let tls = TcpListener::bind("127.0.0.1:0").await?;
    let sockets = TcpListener::bind("127.0.0.1:0").await?;
    let ports = Ports {
        http: http.local_addr()?.port(),
        tls: tls.local_addr()?.port(),
        sockets: sockets.local_addr()?.port(),
        internal: free_port().await?,
    };
    // Dropping the set at the end of this function stops the servers.
    let mut servers = JoinSet::new();
    servers.spawn(fakes::serve_http(world.clone(), http, None));
    servers.spawn(fakes::serve_http(world.clone(), tls, Some(authority.acceptor.clone())));
    servers.spawn(fakes::serve_sockets(world.clone(), sockets));

    let bot = Bot::prepare(container, &options.image, &directory, ports, scenario)?;
    bot.write_files(&options.clock_library, authority)?;
    let mut player =
        Player { world: world.clone(), options, scenario, bot, ports, problems: Vec::new(), request: None };
    let played = player.play().await;
    if let Err(error) = &played {
        // Leaves no container behind, whatever went wrong.
        if let Err(problem) = player.bot.crash().await {
            player.problems.push(format!("could not stop the container: {problem:#}"));
        }
        let log = player.bot.log();
        let tail: Vec<&str> = log.lines().rev().take(15).collect();
        let tail: Vec<&str> = tail.into_iter().rev().collect();
        player.problems.push(format!(
            "{error:#}\n    last lines of {}/bot.log:\n    {}",
            directory.display(),
            tail.join("\n    ")
        ));
    }
    player.problems.extend(world.recorder.problems());
    let transcript = transcript::build::transcript(&world, scenario, &player.bot.state())?;
    Ok(Recording { transcript, problems: player.problems })
}

impl Player<'_> {
    async fn play(&mut self) -> Result<()> {
        self.world.recorder.start_step("start", self.world.clock.now_ms());
        self.start().await?;
        self.settle(SETTLE).await?;
        let scenario = self.scenario;
        for (index, step) in scenario.steps.iter().enumerate() {
            let title = format!("{}. {}", index + 1, step.heading());
            self.start_step(&title)?;
            self.perform(step).await.with_context(|| format!("step {title}"))?;
            let settle = step.settle.as_deref().map(duration).transpose()?.unwrap_or(SETTLE);
            self.settle(settle).await.with_context(|| format!("step {title}"))?;
            self.finish_request().await.with_context(|| format!("step {title}"))?;
            self.check(index + 1, &title, step);
        }
        self.start_step("stop")?;
        self.stop().await?;
        self.world.recorder.finish(self.world.clock.now_ms());
        Ok(())
    }

    fn start_step(&self, title: &str) -> Result<()> {
        self.world.clock.move_to(self.world.clock.next_step())?;
        self.world.recorder.start_step(title, self.world.clock.now_ms());
        Ok(())
    }

    /// Starts the bot and waits until it asks for updates.
    async fn start(&mut self) -> Result<()> {
        self.world.expect_new_poll();
        self.world.clock.clear_deadlines()?;
        self.bot.start()?;
        let deadline = Instant::now() + START_LIMIT;
        while !self.bot.find_processes().await? {
            ensure!(self.bot.is_running(), "the bot container did not start");
            ensure!(Instant::now() < deadline, "the bot container did not start in {START_LIMIT:?}");
            tokio::time::sleep(LOOK).await;
        }
        while !self.world.was_polled() {
            ensure!(self.wait_until_idle().await?, "the bot stopped while it started");
            ensure!(Instant::now() < deadline, "the bot did not ask for updates in {START_LIMIT:?}");
            if !self.world.was_polled() {
                self.pass_time(None)?;
            }
        }
        Ok(())
    }

    /// Ends the bot in an orderly way. It may use timers for that, so the clock has to move.
    async fn stop(&mut self) -> Result<()> {
        self.bot.stop().await?;
        let limit = self.world.clock.passed() + STOP_LIMIT;
        while self.wait_until_idle().await? {
            ensure!(self.world.clock.passed() < limit, "the bot still runs {STOP_LIMIT:?} after SIGTERM");
            self.pass_time(Some(limit))?;
        }
        self.bot.wait_for_exit().await
    }

    /// Waits until the bot has no open request and does no work. Returns false when it is gone.
    async fn wait_until_idle(&mut self) -> Result<bool> {
        let stuck = Instant::now() + STUCK;
        let mut worked = Instant::now();
        let mut used = self.bot.processor_time();
        let mut idle_looks = 0;
        loop {
            tokio::time::sleep(LOOK).await;
            if !self.bot.is_running() {
                return Ok(false);
            }
            let now = self.bot.processor_time();
            let rested = now.zip(used).is_some_and(|(now, used)| now.saturating_sub(used) <= IDLE_WORK);
            used = now;
            // A wait that is over, but whose thread did not notice it yet.
            let is_late = self.world.clock.next_deadline()?.is_some_and(|end| end <= self.world.clock.passed());
            idle_looks += 1;
            if !rested || is_late {
                worked = Instant::now();
                idle_looks = 0;
            }
            // The bot asks for updates again at once, unless it stopped asking for a reason.
            let quiet = if self.world.is_polled() { QUIET } else { QUIET_UNPOLLED };
            if idle_looks >= IDLE_LOOKS && worked.elapsed() >= quiet && self.world.recorder.is_quiet(quiet) {
                return Ok(true);
            }
            ensure!(
                Instant::now() < stuck,
                "the bot is busy for too long: open requests {}, working threads {:?}, next timer {:?} at {:?}",
                self.world.recorder.open_requests(),
                self.bot.working_threads(),
                self.world.clock.next_deadline()?,
                self.world.clock.passed(),
            );
        }
    }

    /// Moves the clock to the end of the next timer of the idle bot, but not over the limit.
    fn pass_time(&self, limit: Option<Duration>) -> Result<()> {
        let next = self.world.clock.next_deadline()?;
        if let Some(time) = next.into_iter().chain(limit).min() {
            self.world.clock.move_to(time)?;
        }
        self.world.wake();
        Ok(())
    }

    /// Lets the bot work until it did nothing but wait for this long.
    async fn settle(&mut self, wanted: Duration) -> Result<()> {
        let clock = &self.world.clone().clock;
        let mut busy = self.world.recorder.busy();
        let begun = clock.passed();
        let mut last_work = begun;
        self.world.wake();
        while self.wait_until_idle().await? {
            let now = self.world.recorder.busy();
            if now != busy {
                busy = now;
                last_work = clock.passed();
            }
            if lock(&self.world.chain).notify() {
                self.world.recorder.touch();
                continue;
            }
            let end = clock.next_step();
            if end >= last_work + wanted && clock.next_deadline()?.is_none_or(|next| next > end) {
                break;
            }
            ensure!(clock.passed() < begun + SETTLE_LIMIT, "the bot is still busy after {SETTLE_LIMIT:?}");
            self.pass_time(Some(end))?;
        }
        Ok(())
    }

    /// Records what the bot answered to the HTTP request of this step.
    async fn finish_request(&mut self) -> Result<()> {
        if let Some(request) = self.request.take() {
            let answer = tokio::time::timeout(STUCK, request).await.context("the bot did not answer")???;
            self.world.recorder.add(Event::Answer(answer));
        }
        Ok(())
    }

    fn check(&mut self, index: usize, title: &str, step: &Step) {
        let entries: Vec<Event> = self
            .world
            .recorder
            .entries()
            .into_iter()
            .filter(|entry| entry.step == index)
            .map(|entry| entry.event)
            .collect();
        let mut shown = String::new();
        let mut transactions = 0;
        for event in &entries {
            match event {
                Event::Telegram { params, .. } => collect_text(params, &mut shown),
                Event::Answer(value) => collect_text(value, &mut shown),
                Event::Transaction(entry) => {
                    let via = entry.get("via").and_then(Value::as_str).unwrap_or_default();
                    transactions += usize::from(matches!(via, "rpc" | "jupiter" | "evm"));
                }
                Event::Service { .. } | Event::Press(_) => {}
            }
        }
        for text in step.expect.iter().filter(|text| !shown.contains(text.as_str())) {
            self.problems.push(format!("step {title}: expected {text:?}"));
        }
        for fault in self.world.faults.unused() {
            self.problems.push(format!("step {title}: no request for the fault: {fault}"));
        }
        self.world.faults.clear_unused();
        if step.transactions.is_some_and(|wanted| wanted != transactions) {
            self.problems
                .push(format!("step {title}: expected {:?} transactions, saw {transactions}", step.transactions));
        }
    }

    async fn perform(&mut self, step: &Step) -> Result<()> {
        if step.clear_faults {
            self.world.faults.clear();
        }
        if let Some(fault) = &step.fault {
            self.world.faults.add(fault.clone())?;
        }
        if let Some(chain) = &step.chain {
            self.chain(chain).await?;
        }
        if let Some(step) = &step.evm {
            self.evm(step)?;
        }
        if let Some(market) = &step.market {
            self.market(market)?;
        }
        if let Some(lightning) = &step.lightning {
            self.lightning(lightning)?;
        }
        if let Some(time) = &step.advance {
            self.advance(duration(time)?)?;
        }
        if let Some(restart) = step.restart {
            self.restart(restart).await?;
        }
        if let Some(text) = &step.raw_update {
            lock(&self.world.telegram).push_raw(json_text(text)?);
            self.world.wake();
        }
        if step.is_personal() {
            self.person(step)?;
        }
        for step in &step.together {
            self.person(step)?;
        }
        if step.is_personal() || !step.together.is_empty() {
            self.world.wake();
        }
        if let Some(http) = &step.http {
            self.send(http)?;
        }
        Ok(())
    }

    fn advance(&self, time: Duration) -> Result<()> {
        self.world.clock.move_to(self.world.clock.passed() + time)?;
        self.world.wake();
        Ok(())
    }

    async fn restart(&mut self, kind: Restart) -> Result<()> {
        match kind {
            Restart::Clean | Restart::Stop => self.stop().await?,
            Restart::Crash | Restart::Kill => self.bot.crash().await?,
            Restart::Start => {}
        }
        if matches!(kind, Restart::Clean | Restart::Crash | Restart::Start) {
            // A fault can have killed the bot already. Its container has to be gone first.
            self.bot.crash().await?;
            if let Some(image) = &self.options.after_restart {
                self.bot.image.clone_from(image);
            }
            self.start().await?;
        }
        Ok(())
    }

    /// Puts the update of a person in the queue of the bot.
    fn person(&self, step: &Step) -> Result<()> {
        let label = step.press.as_deref().map(|label| self.fill(label)).transpose()?;
        let mut telegram = lock(&self.world.telegram);
        let key = step.from.as_deref().context("nobody does this")?;
        let user: User = telegram.cast().user(key)?.clone();
        let chat = match &step.chat {
            Some(chat) => telegram.cast().chat(chat)?,
            None => user.id,
        };
        let now = self.world.clock.now_secs();
        let update = if let Some(label) = &label {
            let (message, data) = match label.strip_prefix("raw:") {
                Some(data) => {
                    let text = step.to.as_deref().unwrap_or_default();
                    (telegram.newest_with_text(chat, text).context("no message for the button")?, data.to_owned())
                }
                None => telegram.button(chat, label)?,
            };
            let callback = telegram.callback(&user, chat, message, &data)?;
            self.world.recorder.add(Event::Press(data));
            telegram.push_update("callback_query", callback)
        } else {
            let target = if let Some(text) = &step.to {
                Some(telegram.newest_with_text(chat, text).with_context(|| format!("no message with {text:?}"))?)
            } else if step.reply.is_some() {
                Some(telegram.newest_question(chat).context("the bot asked nothing")?)
            } else {
                None
            };
            let text = step.reply.as_deref().or(step.say.as_deref()).unwrap_or_default();
            let text = self.fill(text)?;
            let file = step.media.as_ref().map(|kind| (kind.as_str(), format!("made-up-{kind}")));
            let media = file.as_ref().map(|(kind, id)| (*kind, id.as_str()));
            let mut message = telegram.user_message(&user, chat, &text, media, target, now)?;
            if let Some(extra) = &step.fields {
                let request = telegram.newest_group_request(chat).unwrap_or_default();
                let extra = json_text(&extra.replace("{request}", &request.to_string()))?;
                let fields = message.as_object_mut().context("message is not an object")?;
                fields.extend(extra.as_object().context("fields must be an object")?.clone());
                fields.retain(|name, value| name != "text" || value != "");
            }
            telegram.push_update("message", message)
        };
        for _ in 1..step.deliveries.unwrap_or(1) {
            telegram.push_again(update.clone());
        }
        Ok(())
    }

    /// Replaces `{ana}`, `{id:ana}`, `{mint:USDC}`, `{game}`, `{tx}`, `{evm:ana}` and `{evm:game}`
    /// with real values.
    fn fill(&self, text: &str) -> Result<String> {
        if !text.contains('{') {
            return Ok(text.to_owned());
        }
        let mut out = text.to_owned();
        let chain = lock(&self.world.chain);
        if let Some(game) = chain.games.last() {
            out = out.replace("{game}", &game.to_base58());
        }
        if let Some((signature, _)) = chain.ledger.transactions.last() {
            out = out.replace("{tx}", signature);
        }
        drop(chain);
        let evm = self.world.evm.as_ref().map(lock);
        if let Some(game) = evm.as_ref().and_then(|evm| evm.newest_game()) {
            out = out.replace("{evm:game}", &game.to_string());
        }
        drop(evm);
        for (ticker, listing) in &lock(&self.world.market).listings {
            out = out.replace(&format!("{{mint:{ticker}}}"), &listing.mint.to_base58());
        }
        let users = crate::world::cast(self.scenario).users;
        for (key, user) in &users {
            out = out.replace(&format!("{{id:{key}}}"), &user.id.to_string());
            let marker = format!("{{evm:{key}}}");
            if out.contains(&marker) {
                out = out.replace(&marker, &evm::wallet_of(user.id)?.to_string());
            }
            let marker = format!("{{{key}}}");
            if out.contains(&marker) {
                out = out.replace(&marker, &address_of(&wallet_key(user.id)?).to_base58());
            }
        }
        // Wallets outside the bot.
        out = out.replace("{evm:outside}", &evm::made_up_address("outside wallet").to_string());
        Ok(out.replace("{outside}", &address_of(&made_up_key("outside wallet")).to_base58()))
    }

    fn wallet(&self, key: &str) -> Result<ed25519_dalek::SigningKey> {
        let id = lock(&self.world.telegram).cast().user(key)?.id;
        wallet_key(id)
    }

    fn game(&self, name: &str) -> Result<Address> {
        let chain = lock(&self.world.chain);
        let game = if name == "newest" {
            chain.games.last()
        } else {
            chain.games.get(name.parse::<usize>().context("game number")?.saturating_sub(1))
        };
        game.copied().context("no such game")
    }

    async fn chain(&mut self, step: &ChainStep) -> Result<()> {
        let world = &self.world.clone();
        if step.drop_sockets {
            lock(&world.chain).drop_sockets();
        }
        if let Some(fate) = step.next {
            lock(&world.chain).plan(fate);
        }
        if let Some(blocks) = step.skip_blocks {
            lock(&world.chain).ledger.skip_blocks(blocks);
        }
        if step.land_waiting {
            solana::land_waiting(world)?;
        }
        if let Some(policy) = &step.policy {
            let listing = lock(&world.market).listings.get(&policy.token).context("unknown token")?.clone();
            let mut oracle = lock(&world.oracle);
            let mut current = oracle.policy(&listing.mint).context("the token has no policy")?.clone();
            current.enabled = policy.playable.unwrap_or(current.enabled);
            if let Some(minimum) = &policy.minimum {
                current.minimum = units(minimum, listing.decimals)?;
            }
            lock(&world.chain).ledger.put_game_token(&listing.mint, current.minimum, current.enabled)?;
            oracle.set_policy(current);
        }
        if let Some(deposit) = &step.deposit {
            let payer = made_up_key("exchange treasury");
            let from = address_of(&payer);
            let to = address_of(&self.wallet(&deposit.to)?);
            let instructions = if let Some(sol) = &deposit.sol {
                vec![transfer_sol_instruction(&from, &to, units(sol, 9)?)]
            } else {
                let ticker = deposit.token.as_deref().context("a deposit needs sol or token")?;
                let listing = lock(&world.market).listings.get(ticker).context("unknown token")?.clone();
                let amount =
                    units(deposit.amount.as_deref().context("a token deposit needs an amount")?, listing.decimals)?;
                self.token_deposit(&from, &to, &listing.mint, listing.decimals, amount)?
            };
            solana::outside(world, &payer, &[], &instructions, "outside")?;
        }
        if let Some(outside) = &step.outside {
            self.outside(outside)?;
        }
        if let Some(game) = &step.operator_close {
            oracle::operator_close(world, &self.game(game)?)?;
        }
        if let Some(game) = &step.complete {
            let settled = oracle::settle(world, &self.game(game)?)?.context("the game cannot be settled now")?;
            if !step.silent {
                let body = json!({
                    "gameAddress": settled.game.to_base58(), "winnerAddress": settled.winner.to_base58(),
                    "winnerTxSignature": settled.signature, "totalPot": settled.pot,
                });
                let mut headers = IndexMap::new();
                headers.insert("Authorization".into(), format!("Bearer {}", oracle::TOKEN));
                let step = HttpStep {
                    method: "POST".into(),
                    path: "/internal/completed".into(),
                    body: Some(body.to_string()),
                    headers,
                };
                self.send(&step)?;
            }
        }
        Ok(())
    }

    fn evm(&self, step: &EvmStep) -> Result<()> {
        let mut evm = lock(self.world.evm.as_ref().context("the scenario has no EVM chain")?);
        evm.move_to(self.world.clock.now_secs());
        if let Some(fate) = step.next {
            evm.fates.push(match fate {
                Fate::Drop => evm::Fate::Drop,
                Fate::Fail => evm::Fate::Fail,
                Fate::Wait => evm::Fate::Wait,
            });
        }
        if step.land_waiting {
            evm.release();
        }
        if let Some(owner) = &step.replace {
            let id = lock(&self.world.telegram).cast().user(owner)?.id;
            evm.replace(evm::wallet_of(id)?);
        }
        if let Some(late) = step.results_are_late {
            evm.results_are_late = late;
        }
        if step.complete {
            let game = evm.newest_game().context("no game on the EVM chain")?;
            evm.complete(&game).map_err(|revert| anyhow!("the game cannot be completed: {}", revert.0))?;
        }
        Ok(())
    }

    fn token_deposit(
        &self,
        from: &Address,
        to: &Address,
        mint: &Address,
        decimals: u8,
        amount: u64,
    ) -> Result<Vec<Instruction>> {
        let mut chain = lock(&self.world.chain);
        let program = chain.ledger.accounts.get(mint).context("unknown mint")?.owner;
        let source = chain.ledger.put_tokens(from, mint, u64::MAX / 4)?;
        let target = find_associated_token_address(to, mint, &program);
        let mut data = vec![12];
        data.extend_from_slice(&amount.to_le_bytes());
        data.push(decimals);
        Ok(vec![
            create_associated_token_account_idempotent_instruction(from, &target, to, mint, &program),
            Instruction {
                program_id: program,
                accounts: vec![
                    AccountMeta::writable(source),
                    AccountMeta::readonly(*mint),
                    AccountMeta::writable(target),
                    AccountMeta::readonly_signer(*from),
                ],
                data,
            },
        ])
    }

    fn outside(&self, step: &crate::scenario::Outside) -> Result<()> {
        let key = self.wallet(&step.user)?;
        let player = address_of(&key);
        let address = self.game(&step.game)?;
        let game = oracle::load_game(&self.world, &address).context("the game is closed")?;
        let version = lock(&self.world.chain).ledger.version;
        let token_mint = game.token_mint;
        let token_account = ata(&player, &token_mint);
        let instruction = match step.action {
            OutsideAction::Join => {
                let accounts = JoinGameAccounts {
                    game: address,
                    player,
                    oracle_operator: None,
                    token_mint,
                    player_token_account: token_account,
                };
                join_game_instruction(version, &accounts, &PROGRAM_ID)
            }
            OutsideAction::Refund => {
                let accounts = RefundPlayerAccounts {
                    game: address,
                    player,
                    authority: player,
                    token_mint,
                    player_token_account: token_account,
                };
                refund_player_instruction(version, &accounts, &PROGRAM_ID)
            }
            OutsideAction::Close => {
                let accounts = CloseGameAccounts {
                    game: address,
                    creator: player,
                    token_mint,
                    creator_token_account: token_account,
                };
                close_game_instruction(version, &accounts, &PROGRAM_ID)
            }
        };
        solana::outside(&self.world, &key, &[], &[instruction], "outside").map(drop)
    }

    fn market(&self, step: &MarketStep) -> Result<()> {
        let mut market = lock(&self.world.market);
        for (ticker, price) in &step.prices {
            market.listings.get_mut(ticker).context("unknown token")?.price = Some(*price).filter(|price| *price > 0.0);
        }
        if let Some(buy) = &step.buy {
            let mint = market.listings.get(&buy.token).context("unknown token")?.mint;
            let trader = match &buy.trader {
                Some(key) => address_of(&self.wallet(key)?),
                None => address_of(&made_up_key("stranger")),
            };
            market.buy(mint, trader, buy.sol, buy.amount, self.world.clock.now_secs());
        }
        Ok(())
    }

    fn lightning(&self, step: &LightningStep) -> Result<()> {
        if step.pay {
            fixedfloat::pay(&self.world)?;
        }
        match &step.status {
            Some(status) => fixedfloat::set_status(&self.world, status),
            None => Ok(()),
        }
    }

    /// Sends a request to the internal server of the bot. The end of the step takes the answer.
    fn send(&mut self, step: &HttpStep) -> Result<()> {
        let body = step.body.as_deref().map(|body| self.fill(body)).transpose()?.unwrap_or_default();
        let mut request = format!(
            "{} {} HTTP/1.1\r\nHost: bot\r\nConnection: close\r\nContent-Length: {}\r\n",
            step.method,
            step.path,
            body.len()
        );
        if !body.is_empty() && !step.headers.keys().any(|name| name.eq_ignore_ascii_case("content-type")) {
            request += "Content-Type: application/json\r\n";
        }
        let share_key = self.scenario.env.get("WRAPPED_SHARE_KEY").map(String::as_str).unwrap_or_default();
        let signature = hmac_sha256(share_key, body.as_bytes());
        for (name, value) in &step.headers {
            request += &format!("{name}: {}\r\n", value.replace("{hmac}", &signature));
        }
        let bytes = (request + "\r\n" + &body).into_bytes();
        self.request = Some(tokio::spawn(send_http(self.ports.internal, bytes)));
        Ok(())
    }
}

async fn send_http(port: u16, request: Vec<u8>) -> Result<Value> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
    stream.write_all(&request).await?;
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).await?;
    let answer = String::from_utf8_lossy(&answer).into_owned();
    let Some((head, body)) = answer.split_once("\r\n\r\n") else { bail!("the bot sent no HTTP answer") };
    let status = head.split(' ').nth(1).and_then(|status| status.parse::<u16>().ok()).unwrap_or(0);
    let body = if head.to_lowercase().contains("transfer-encoding: chunked") { unchunk(body) } else { body.to_owned() };
    Ok(json!({ "status": status, "body": serde_json::from_str(&body).unwrap_or_else(|_| json!(body)) }))
}

fn unchunk(mut body: &str) -> String {
    let mut out = String::new();
    while let Some((size, rest)) = body.split_once("\r\n") {
        let size = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
        if size == 0 {
            break;
        }
        out.push_str(rest.get(..size).unwrap_or_default());
        body = rest.get(size + 2..).unwrap_or_default();
    }
    out
}

/// Every text in a value, one per line.
fn collect_text(value: &Value, out: &mut String) {
    match value {
        Value::String(text) => {
            // Scenarios say what a person reads. The version with markup is for special checks.
            for shown in [Some(text.clone()), visible_text(text).ok()].into_iter().flatten() {
                out.push_str(&shown);
                out.push('\n');
            }
        }
        Value::Array(list) => list.iter().for_each(|item| collect_text(item, out)),
        Value::Object(map) => map.values().for_each(|item| collect_text(item, out)),
        Value::Number(number) => {
            out.push_str(&number.to_string());
            out.push('\n');
        }
        _ => {}
    }
}

/// Files that scenarios are in, sorted by name.
pub fn scenario_files(directory: &Path) -> Result<Vec<PathBuf>> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(directory)
        .with_context(|| format!("read {}", directory.display()))?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.extension().is_some_and(|extension| extension == "toml"))
        .collect();
    files.sort();
    Ok(files)
}
