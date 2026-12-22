//! The fees on the chain: the history of the program and of the accounts with the fees of swaps.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use timba_protocol::contracts::{ContractVersion, PROGRAM_ID};
use timba_protocol::events::{decode_program_event, get_trusted_program_data, ProgramEvent};
use timba_protocol::Address;
use timba_runtime::solana::rpc::{
    OwnedTokenAccount, RpcError, SignatureInfo, SignaturesForAddressOptions, TransactionInfo,
};
use timba_runtime::solana::token::TokenProgram;
use timba_runtime::time::now_ms;
use timba_runtime::{info, warn, Shutdown};

use super::DAY_MS;
use crate::app::App;
use crate::config::REFERRAL_ACCOUNT;
use crate::store::history::{BackfillSource, BackfillType, FinanceCategory, FinanceEvent, FinanceKind, FinanceSource};

const FIRST_STEP: Duration = Duration::from_secs(10);
/// Between two parts of the old history.
const STEP: Duration = Duration::from_secs(15);
/// How often the bot looks for new fees once it knows the old ones.
const NEW_FEES: Duration = Duration::from_secs(60 * 60);
/// How long a report waits for the newest fees.
const CATCH_UP: Duration = Duration::from_secs(10);
const FIRST_PAUSE: Duration = Duration::from_secs(30);
const MAX_PAUSE: Duration = Duration::from_secs(15 * 60);
/// Between two transactions, so that players keep the RPC to themselves.
const BETWEEN_READS: Duration = Duration::from_millis(250);
const OLD_BATCH: u32 = 10;
/// The most that a node gives at once.
const NEW_BATCH: u32 = 1_000;
const HISTORY_DAYS: i64 = 90;

/// The fees that wait for the operator, by mint.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Claimable {
    pub games: Vec<(String, u64)>,
    pub swaps: Vec<(String, u64)>,
}

/// `None` when the RPC does not answer.
pub async fn claimable(app: &App) -> Option<Claimable> {
    let program = &app.games.program;
    let games = async {
        match program.version() {
            ContractVersion::V0_2_0 => program.game_tokens().await,
            _ => Ok(Vec::new()),
        }
    };
    match tokio::try_join!(games, fee_accounts(app)) {
        Ok((games, swaps)) => Some(Claimable {
            games: waiting(games.into_iter().map(|(_, token)| (token.token_mint, token.fee_amount))),
            swaps: waiting(swaps.into_iter().map(|account| (account.mint, account.amount))),
        }),
        Err(error) => {
            warn!("Unable to load current claimable finance balances: {error}");
            None
        }
    }
}

fn waiting(fees: impl Iterator<Item = (Address, u64)>) -> Vec<(String, u64)> {
    fees.filter(|(_, amount)| *amount > 0).map(|(mint, amount)| (mint.to_base58(), amount)).collect()
}

/// The token accounts that get the fees of swaps.
async fn fee_accounts(app: &App) -> Result<Vec<OwnedTokenAccount>, RpcError> {
    let rpc = app.wallet.rpc();
    let of = |program| rpc.get_token_accounts_by_owner(&REFERRAL_ACCOUNT, program);
    let (mut accounts, others) = tokio::try_join!(of(TokenProgram::Token), of(TokenProgram::Token2022))?;
    accounts.extend(others);
    Ok(accounts)
}

/// Fills the finance history with old transactions, and then with new ones, until the shutdown.
pub async fn fill_finance_history(app: Arc<App>, shutdown: Shutdown) -> anyhow::Result<()> {
    let ledger = Ledger::new(&app);
    // This only reads the chain, so the shutdown can stop it anywhere.
    tokio::select! {
        () = shutdown.wait() => {}
        () = ledger.follow() => {}
    }
    Ok(())
}

/// Reads the fees that came since the last look, for a report. `false` when some can be missing,
/// because an RPC failed or needed too long. Without the old history, the report already says so.
pub async fn catch_up(app: &App) -> bool {
    let ledger = Ledger::new(app);
    match tokio::time::timeout(CATCH_UP, ledger.catch_up()).await {
        Ok(Ok(())) => true,
        Ok(Err(error)) => {
            warn!("Could not read the newest fees for a report: {error:#}");
            false
        }
        Err(_) => false,
    }
}

struct Ledger<'a> {
    app: &'a App,
    /// How far back the history goes, in milliseconds.
    start: i64,
}

impl<'a> Ledger<'a> {
    fn new(app: &'a App) -> Self {
        Self { start: now_ms() - HISTORY_DAYS * DAY_MS, app }
    }

    async fn follow(&self) {
        let (mut pause, mut failures) = (FIRST_STEP, 0_u32);
        loop {
            tokio::time::sleep(pause).await;
            pause = match self.step().await {
                Ok(is_complete) => {
                    failures = 0;
                    if is_complete {
                        NEW_FEES
                    } else {
                        STEP
                    }
                }
                Err(error) => {
                    let pause = (FIRST_PAUSE * 2_u32.pow(failures.min(5))).min(MAX_PAUSE);
                    failures += 1;
                    warn!("Finance backfill paused for {}s: {error:#}", pause.as_secs());
                    pause
                }
            };
        }
    }

    async fn catch_up(&self) -> anyhow::Result<()> {
        let _reading = self.app.states.services.finance.reading.lock().await;
        let history = &self.app.stores.history;
        match history.next_backfill()? {
            Some(_) => Ok(()),
            None => self.read_all(history.backfills()?, false).await,
        }
    }

    /// Reads a part of the old history, or all that is new once the old history is complete. Tells
    /// whether nothing is left.
    async fn step(&self) -> anyhow::Result<bool> {
        let _reading = self.app.states.services.finance.reading.lock().await;
        let history = &self.app.stores.history;
        let program = PROGRAM_ID.to_base58();
        self.add("discovery:jupiter", BackfillType::Discovery, &REFERRAL_ACCOUNT.to_base58())?;
        self.add(&format!("program:{program}"), BackfillType::Program, &program)?;
        let (sources, is_old) = match history.next_backfill()? {
            Some(source) => (vec![source], true),
            None => (history.backfills()?, false),
        };
        self.read_all(sources, is_old).await?;
        let progress = history.backfill_progress()?;
        let (completed, total) = (progress.completed_sources, progress.total_sources);
        let transactions = progress.processed_transactions;
        info!("Finance backfill: {completed}/{total} sources complete, {transactions} transactions indexed");
        Ok(!is_old && completed == total)
    }

    async fn read_all(&self, sources: Vec<BackfillSource>, is_old: bool) -> anyhow::Result<()> {
        let mut result = Ok(());
        for source in sources {
            // The others go on without a source that fails.
            if let Err(error) = self.read(&source, is_old).await {
                let text = format!("{error:#}");
                self.app.stores.history.record_backfill_error(&source.source_key, &text, now_ms())?;
                result = Err(error);
            }
        }
        result
    }

    fn add(&self, key: &str, kind: BackfillType, address: &str) -> anyhow::Result<()> {
        Ok(self.app.stores.history.add_backfill(key, kind, address, self.start, now_ms())?)
    }

    async fn read(&self, source: &BackfillSource, is_old: bool) -> anyhow::Result<()> {
        match source.source_type {
            BackfillType::Discovery => {
                for account in fee_accounts(self.app).await? {
                    let address = account.address.to_base58();
                    self.add(&format!("jupiter:{address}"), BackfillType::Jupiter, &address)?;
                }
                self.advance(source, None, true, 0)
            }
            _ if is_old => self.read_older(source).await,
            _ => self.read_newer(source).await,
        }
    }

    fn advance(&self, source: &BackfillSource, last: Option<&str>, is_done: bool, read: u32) -> anyhow::Result<()> {
        Ok(self.app.stores.history.advance_backfill(&source.source_key, last, is_done, read, now_ms())?)
    }

    /// Reads the next transactions before the last one.
    async fn read_older(&self, source: &BackfillSource) -> anyhow::Result<()> {
        let mut last = source.before_signature.clone();
        let options =
            SignaturesForAddressOptions { before: last.clone(), limit: Some(OLD_BATCH), ..Default::default() };
        let page = self.app.wallet.rpc().get_signatures_for_address(&source.address.parse()?, &options).await?;
        let is_last_page = page.len() < OLD_BATCH as usize;
        for entry in page {
            if is_before(&entry, source.start_time_ms) {
                return self.advance(source, last.as_deref(), true, 0);
            }
            self.record(source, &entry).await?;
            self.advance(source, Some(&entry.signature), false, 1)?;
            last = Some(entry.signature);
        }
        if is_last_page {
            self.advance(source, last.as_deref(), true, 0)?;
        }
        Ok(())
    }

    /// Reads all transactions after the last one, the oldest first. So the next run can go on from
    /// wherever this one stops. The first run reads the whole history again, because new
    /// transactions came while [`Self::read_older`] was at work.
    async fn read_newer(&self, source: &BackfillSource) -> anyhow::Result<()> {
        let address = source.address.parse()?;
        let mut options = SignaturesForAddressOptions {
            until: source.before_signature.clone(),
            limit: Some(NEW_BATCH),
            ..Default::default()
        };
        let mut entries = Vec::new();
        loop {
            let page = self.app.wallet.rpc().get_signatures_for_address(&address, &options).await?;
            let is_old = |entry: &SignatureInfo| is_before(entry, source.start_time_ms);
            let is_last_page = page.len() < NEW_BATCH as usize || page.iter().any(is_old);
            entries.extend(page.into_iter().filter(|entry| !is_old(entry)));
            if is_last_page {
                break;
            }
            options.before = entries.last().map(|entry| entry.signature.clone());
        }
        for entry in entries.iter().rev() {
            self.record(source, entry).await?;
            self.advance(source, Some(&entry.signature), true, 1)?;
        }
        let last = entries.first().map(|entry| &entry.signature).or(source.before_signature.as_ref());
        self.advance(source, last.map(String::as_str), true, 0)
    }

    /// Stores the fees of one transaction.
    async fn record(&self, source: &BackfillSource, entry: &SignatureInfo) -> anyhow::Result<()> {
        if entry.err.is_some() {
            return Ok(());
        }
        tokio::time::sleep(BETWEEN_READS).await;
        let transaction = self.app.wallet.rpc().get_transaction(&entry.signature).await?;
        let transaction = transaction.ok_or_else(|| anyhow::anyhow!("{} is not available", entry.signature))?;
        let events = match source.source_type {
            BackfillType::Program => self.game_fees(entry, &transaction)?,
            _ => self.swap_fees(entry, &transaction, &source.address)?.into_iter().collect(),
        };
        for event in events {
            self.app.stores.history.record_event(&event)?;
        }
        Ok(())
    }

    /// What the operator paid for the transaction. Anyone else pays for themselves.
    fn network_fee(&self, transaction: &TransactionInfo) -> anyhow::Result<Option<u64>> {
        let operator = self.app.wallet.operator()?.address().to_base58();
        let is_payer = transaction.account_keys().first() == Some(&operator);
        Ok(transaction.fee.filter(|_| is_payer))
    }

    fn game_fees(&self, entry: &SignatureInfo, transaction: &TransactionInfo) -> anyhow::Result<Vec<FinanceEvent>> {
        let network_fee_lamports = self.network_fee(transaction)?;
        let events: Vec<ProgramEvent> = get_trusted_program_data(&transaction.log_messages, &PROGRAM_ID.to_base58())
            .iter()
            .filter_map(|data| decode_program_event(data).ok()?)
            .collect();
        let mut created = HashMap::new();
        for event in &events {
            if let ProgramEvent::GameCreated(game) = event {
                created.insert(game.game_key, game.token_mint);
            }
        }
        let signature = &entry.signature;
        let mut fees = Vec::new();
        for event in &events {
            let fee = |event_id, kind, account, mint, amount_raw, timestamp| FinanceEvent {
                event_id,
                source: FinanceSource::Program,
                category: FinanceCategory::GameFee,
                kind,
                signature: signature.clone(),
                account,
                mint,
                amount_raw,
                network_fee_lamports,
                timestamp,
                slot: Some(entry.slot),
            };
            match event {
                ProgramEvent::GameCompleted(game) => {
                    let address = game.game_key.to_base58();
                    let mint = match created.get(&game.game_key) {
                        Some(mint) => Some(mint.to_base58()),
                        None => self.app.stores.games.game(&address)?.and_then(|game| game.token_mint),
                    };
                    let Some(mint) = mint.or_else(|| only_mint(transaction)) else {
                        warn!("Skipping the fee of game {address} in {signature}: its token is unknown");
                        continue;
                    };
                    let time = i64::try_from(game.timestamp).ok().filter(|time| *time > 0);
                    let time = time.map_or_else(|| time_of(entry, transaction), |time| time.saturating_mul(1_000));
                    let id = format!("program:{signature}:game:{address}");
                    fees.push(fee(id, FinanceKind::Earned, Some(address), mint, game.fee_amount, time));
                }
                ProgramEvent::TokenFeeWithdrawn(claim) if claim.amount > 0 => {
                    let mint = claim.token_mint.to_base58();
                    let id = format!("program:{signature}:claim:{mint}");
                    let time = time_of(entry, transaction);
                    fees.push(fee(id, FinanceKind::Claimed, None, mint, claim.amount, time));
                }
                _ => {}
            }
        }
        Ok(fees)
    }

    fn swap_fees(
        &self,
        entry: &SignatureInfo,
        transaction: &TransactionInfo,
        account: &str,
    ) -> anyhow::Result<Option<FinanceEvent>> {
        let Some((mint, before, after)) = balance_change(transaction, account) else { return Ok(None) };
        let (kind, network_fee_lamports) = match after.cmp(&before) {
            Ordering::Equal => return Ok(None),
            Ordering::Greater => (FinanceKind::Earned, None),
            Ordering::Less => (FinanceKind::Claimed, self.network_fee(transaction)?),
        };
        Ok(Some(FinanceEvent {
            event_id: format!("jupiter:{}:{account}:{}", entry.signature, kind.as_str()),
            source: FinanceSource::Jupiter,
            category: FinanceCategory::SwapFee,
            kind,
            signature: entry.signature.clone(),
            account: Some(account.into()),
            mint,
            amount_raw: after.abs_diff(before),
            network_fee_lamports,
            timestamp: time_of(entry, transaction),
            slot: Some(entry.slot),
        }))
    }
}

fn is_before(entry: &SignatureInfo, start: i64) -> bool {
    entry.block_time.is_some_and(|time| time.saturating_mul(1_000) < start)
}

fn time_of(entry: &SignatureInfo, transaction: &TransactionInfo) -> i64 {
    transaction.block_time.or(entry.block_time).map_or_else(now_ms, |time| time.saturating_mul(1_000))
}

fn balances<'a>(transaction: &'a TransactionInfo, side: &str) -> impl Iterator<Item = &'a Value> {
    transaction.raw["meta"][side].as_array().into_iter().flatten()
}

/// The mint of a transaction that moves only one token.
fn only_mint(transaction: &TransactionInfo) -> Option<String> {
    let mut mints = balances(transaction, "preTokenBalances").chain(balances(transaction, "postTokenBalances"));
    let mint = mints.next()?["mint"].as_str()?;
    mints.all(|balance| balance["mint"] == mint).then(|| mint.into())
}

/// The mint of a token account, and its balance before and after a transaction.
fn balance_change(transaction: &TransactionInfo, account: &str) -> Option<(String, u64, u64)> {
    let index = transaction.account_keys().iter().position(|key| key == account)?;
    let balance = |side: &str| {
        let balance = balances(transaction, side).find(|balance| balance["accountIndex"] == index)?;
        Some((balance["mint"].as_str()?, balance["uiTokenAmount"]["amount"].as_str()?.parse::<u64>().ok()?))
    };
    let (before, after) = (balance("preTokenBalances"), balance("postTokenBalances"));
    let (mint, _) = after.or(before)?;
    let amount = |balance: Option<(&str, u64)>| balance.map_or(0, |(_, amount)| amount);
    Some((mint.into(), amount(before), amount(after)))
}
