//! The text of the report.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;

use super::capital::Deposits;
use super::ledger::Claimable;
use crate::format::{escape_html, localized, name_html, to_fixed};
use crate::store::history::{BackfillProgress, FinanceCategory, FinanceEvent, FinanceKind, Sponsor};

/// What the bot costs in 30 days, in dollars. `timba.cc` costs $8 for a year.
const MONTHLY: [(&str, f64); 2] = [("DigitalOcean VPS", 7.0), ("timba.cc domain", 8.0 / 12.0)];
/// Of each list. More would not fit in a message.
const MAX_TOKENS: usize = 10;

/// A token that the bot could look up.
#[derive(Debug, Clone)]
pub struct Known {
    pub ticker: String,
    pub decimals: u8,
    pub usd: Option<f64>,
}

pub struct Report {
    pub days: u16,
    pub events: Vec<FinanceEvent>,
    pub sponsors: Vec<Sponsor>,
    pub claimable: Option<Claimable>,
    pub deposits: Deposits,
    pub progress: BackfillProgress,
    /// Whether the events include the newest fees.
    pub is_current: bool,
    /// By mint.
    pub tokens: HashMap<String, Known>,
    pub sol_usd: Option<f64>,
}

/// Base units by mint.
type Totals = IndexMap<String, u128>;

struct Line {
    text: String,
    usd: Option<f64>,
}

fn dollars(amount: f64) -> String {
    format!("{}${}", if amount < 0.0 { "−" } else { "" }, to_fixed(amount.abs(), 2))
}

fn total<'a>(amounts: impl Iterator<Item = (&'a str, u64)>) -> Totals {
    let mut totals = Totals::new();
    for (mint, amount) in amounts {
        *totals.entry(mint.into()).or_default() += u128::from(amount);
    }
    totals.retain(|_, amount| *amount > 0);
    totals
}

/// Whole tokens, for the text only.
fn units(amount: u128, decimals: u8) -> f64 {
    amount as f64 / 10_f64.powi(decimals.into())
}

impl Report {
    fn of(&self, category: FinanceCategory, kind: FinanceKind) -> impl Iterator<Item = &FinanceEvent> {
        self.events.iter().filter(move |event| event.category == category && event.kind == kind)
    }

    fn totals(&self, category: FinanceCategory, kind: FinanceKind) -> Totals {
        total(self.of(category, kind).map(|event| (event.mint.as_str(), event.amount_raw)))
    }

    fn waiting(&self, fees: fn(&Claimable) -> &Vec<(String, u64)>) -> Totals {
        total(self.claimable.iter().flat_map(fees).map(|(mint, amount)| (mint.as_str(), *amount)))
    }

    /// The tokens in the report.
    pub fn mints(&self) -> HashSet<String> {
        let waiting = self.claimable.iter().flat_map(|fees| fees.games.iter().chain(&fees.swaps));
        self.events.iter().map(|event| &event.mint).chain(waiting.map(|(mint, _)| mint)).cloned().collect()
    }

    fn lines(&self, totals: &Totals) -> Vec<Line> {
        let line = |(mint, amount): (&String, &u128)| {
            let Some(token) = self.tokens.get(mint) else {
                return Line { text: format!("{amount} units of {} (unpriced)", escape_html(mint)), usd: None };
            };
            let units = units(*amount, token.decimals);
            let usd = token.usd.map(|price| units * price);
            let value = usd.map_or(" (unpriced)".into(), |usd| format!(" ≈ {}", dollars(usd)));
            Line { text: format!("{} {}{value}", localized(units, 0, 6), name_html(&token.ticker)), usd }
        };
        totals.iter().map(line).collect()
    }

    /// The lamports that the operator paid for the transactions of these events, in dollars.
    fn network_usd<'a>(&self, events: impl Iterator<Item = &'a FinanceEvent>) -> f64 {
        let paid: HashMap<&str, u64> =
            events.filter_map(|event| Some((event.signature.as_str(), event.network_fee_lamports?))).collect();
        self.sol(paid.into_values().map(u128::from).sum()).unwrap_or(0.0)
    }

    /// The value of lamports in dollars.
    fn sol(&self, lamports: u128) -> Option<f64> {
        self.sol_usd.map(|price| units(lamports, 9) * price)
    }

    /// What the bot paid for swaps of users and did not get back.
    fn sponsored_usd(&self) -> f64 {
        let sum = |part: fn(&Sponsor) -> Option<u64>| self.sponsors.iter().filter_map(part).map(u128::from).sum();
        let (cost, reimbursement): (u128, u128) = (sum(|swap| swap.cost), sum(|swap| swap.reimbursement));
        self.sol(cost.saturating_sub(reimbursement)).unwrap_or(0.0)
    }

    fn coverage(&self) -> String {
        let BackfillProgress { total_sources, completed_sources, processed_transactions, last_error } = &self.progress;
        if *total_sources == 0 {
            return "partial; historical backfill has not started".into();
        }
        let is_complete = completed_sources == total_sources && last_error.is_none();
        if is_complete && self.is_current && self.claimable.is_some() {
            return "complete on-chain history".into();
        }
        let error = if last_error.is_some() { "; retrying after an RPC error" } else { "" };
        format!(
            "partial; backfill {completed_sources}/{total_sources} sources, {processed_transactions} transactions indexed{error}"
        )
    }

    pub fn html(&self) -> String {
        use FinanceCategory::{GameFee, SwapFee};
        use FinanceKind::{Claimed, Earned};
        let lines = |category, kind| self.lines(&self.totals(category, kind));
        let (games, swaps) = (lines(GameFee, Earned), lines(SwapFee, Earned));
        let status = [
            ("Game fees claimable", self.lines(&self.waiting(|fees| &fees.games))),
            ("Swap fees claimable", self.lines(&self.waiting(|fees| &fees.swaps))),
            ("Game fees claimed in this period", lines(GameFee, Claimed)),
            ("Swap fees claimed in this period", lines(SwapFee, Claimed)),
        ];
        let value = |lines: &[Line]| lines.iter().filter_map(|line| line.usd).sum::<f64>();
        let (game_usd, swap_usd) = (value(&games), value(&swaps));
        let revenue = game_usd + swap_usd;
        let completions = self.network_usd(self.of(GameFee, Earned));
        let claims = self.network_usd(self.events.iter().filter(|event| event.kind == Claimed));
        let sponsored = self.sponsored_usd();
        let is_estimated = self.sponsors.iter().any(|swap| swap.estimated);
        let estimated = |is_estimated| if is_estimated { " <i>estimated</i>" } else { "" };
        let monthly = MONTHLY.map(|(name, amount)| (name, amount * f64::from(self.days) / 30.0));
        let expenses = completions + sponsored + claims + monthly.iter().map(|(_, amount)| amount).sum::<f64>();
        let payers: HashSet<&str> = self.of(SwapFee, Earned).map(|event| event.signature.as_str()).collect();

        let mut text = vec![
            format!("📊 <b>Timba Finance: Last {} days</b>", self.days),
            String::new(),
            "<b>Revenue</b>".into(),
            format!("Game fees earned: {}", dollars(game_usd)),
            format!("Swap fees earned: {}", dollars(swap_usd)),
            format!("<b>Total: {}</b>", dollars(revenue)),
            String::new(),
            "<b>Expenses</b>".into(),
            format!("Game completion transactions: {}", dollars(completions)),
            format!("Sponsored swap transactions: {}{}", dollars(sponsored), estimated(is_estimated)),
            format!("Fee collection transactions: {}", dollars(claims)),
        ];
        text.extend(monthly.map(|(name, amount)| format!("{name}: {}", dollars(amount))));
        text.extend([
            format!("<b>Total: {}</b>", dollars(expenses)),
            String::new(),
            format!("<b>Result: {}</b>", dollars(revenue - expenses)),
            String::new(),
            "<b>Activity</b>".into(),
            format!("{} completed games", self.of(GameFee, Earned).count()),
            format!("{} fee-generating swaps", payers.len()),
            String::new(),
            "<b>Fee status</b>".into(),
        ]);
        let mut lists: Vec<(&str, Vec<Line>)> = status.into();
        lists.extend([("Game revenue by token", games), ("Swap revenue by token", swaps)]);
        let has_unpriced = lists.iter().any(|(_, lines)| lines.iter().any(|line| line.usd.is_none()));
        for (index, (label, lines)) in lists.into_iter().enumerate() {
            if index == 4 {
                let lamports = self.deposits.lamports.into();
                let value = self.sol(lamports).map_or(String::new(), |usd| format!(" ≈ {}", dollars(usd)));
                let sol = localized(units(lamports, 9), 0, 6);
                let mark = estimated(self.deposits.estimated);
                text.extend([String::new(), "<b>Capital (not profit)</b>".into()]);
                text.push(format!("Contract deposits: {sol} SOL{value}{mark}"));
            }
            text.extend(list(label, lines));
        }
        text.extend([String::new(), format!("<i>Data coverage: {}.</i>", self.coverage())]);
        if has_unpriced {
            text.push("<i>Unpriced tokens are excluded from USD totals.</i>".into());
        }
        text.push("<i>Token values use current market prices.</i>".into());
        text.join("\n")
    }
}

/// A list with its title. When it is long, only the most valuable tokens.
fn list(label: &str, mut lines: Vec<Line>) -> Vec<String> {
    if lines.is_empty() {
        return Vec::new();
    }
    let hidden = lines.len().saturating_sub(MAX_TOKENS);
    if hidden > 0 {
        lines.sort_by(|one, other| other.usd.partial_cmp(&one.usd).unwrap_or(Ordering::Equal));
    }
    let mut text = vec![String::new(), format!("<b>{label}</b>")];
    text.extend(lines.into_iter().take(MAX_TOKENS).map(|line| line.text));
    if hidden > 0 {
        text.push(format!("and {hidden} more tokens"));
    }
    text
}
