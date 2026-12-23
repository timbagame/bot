//! The positions menu: what the tokens of a wallet cost, from the swaps of the bot, and what
//! they are worth now.
//!
//! The average entry is a price to show. No payment depends on it.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::time::Duration;

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;

use super::balances::{load, HeldToken};
use super::marks::is_money;
use crate::app::App;
use crate::format::{amount, amount_number, compare, copyable, escape_html, rate, signed_percent, symbol, to_fixed};
use crate::format::{trim_zeros, usd};
use crate::keyboards::{self, Keyboard};
use crate::prices::Quote;
use crate::store::history::Swap;
use crate::telegram::{Ctx, Outgoing};
use crate::tokens::registry::{USDC_MINT, USDT_MINT};

const PAGE_SIZE: usize = 3;
/// For this long, turning a page does not ask for the prices again.
const PRICE_LIFE: Duration = Duration::from_secs(20);
const EMPTY: &str =
    "📊 Positions\n\nNo tracked positions yet.\nBuy a token with Swap to start seeing PNL from your average entry.";

/// What was paid, in whole units of each currency.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Cost {
    sol: f64,
    usdc: f64,
    usdt: f64,
}

impl Cost {
    /// `None` when the mint is a token and not money.
    fn paid(mint: &Address, raw: u64) -> Option<Self> {
        let none = Self::default();
        match *mint {
            WRAPPED_SOL_MINT => Some(Self { sol: amount_number(raw, 9), ..none }),
            USDC_MINT => Some(Self { usdc: amount_number(raw, 6), ..none }),
            USDT_MINT => Some(Self { usdt: amount_number(raw, 6), ..none }),
            _ => None,
        }
    }

    fn add(&mut self, other: Self) {
        self.sol += other.sol;
        self.usdc += other.usdc;
        self.usdt += other.usdt;
    }

    fn part(self, ratio: f64) -> Self {
        Self { sol: self.sol * ratio, usdc: self.usdc * ratio, usdt: self.usdt * ratio }
    }

    /// `None` when a part was paid in SOL and nobody knows what SOL costs.
    fn in_usd(&self, sol_price: Option<f64>) -> Option<f64> {
        let sol = if self.sol > 0.0 { self.sol * sol_price? } else { 0.0 };
        Some(self.usdc + self.usdt + sol)
    }

    fn text(&self) -> String {
        let parts = [(self.sol, "SOL"), (self.usdc, "USDC"), (self.usdt, "USDT")];
        let text = |(paid, name)| (paid > 0.0).then(|| format!("{} {name}", trim_zeros(&to_fixed(paid, 4))));
        parts.into_iter().filter_map(text).collect::<Vec<_>>().join(" + ")
    }
}

/// What a wallet bought of one token and did not sell yet.
#[derive(Debug, Default)]
struct Lot {
    ticker: String,
    /// In base units.
    amount: u64,
    cost: Cost,
    /// Only swaps from money.
    buys: u32,
}

impl Lot {
    /// Sells at the average cost, and returns the cost of the sold part. Tokens that did not come
    /// from a swap cost nothing.
    fn sell(&mut self, sold: u64) -> Cost {
        let left = self.amount.saturating_sub(sold);
        let kept = if left == 0 { 0.0 } else { left as f64 / self.amount as f64 };
        let cost = self.cost.part(1.0 - kept);
        (self.amount, self.cost) = (left, self.cost.part(kept));
        cost
    }
}

/// The lots of a wallet after these swaps, from old to new. A swap from one token to another
/// moves the cost with it.
fn lots(swaps: &[Swap]) -> HashMap<Address, Lot> {
    let mut lots: HashMap<Address, Lot> = HashMap::new();
    for swap in swaps {
        let mints = (Address::parse(&swap.input_mint), Address::parse(&swap.output_mint));
        let (Ok(input), Ok(output)) = mints else { continue };
        let bought = swap.amount_out.unwrap_or(0);
        if input == output || swap.amount_in == 0 || bought == 0 {
            continue;
        }
        let paid = Cost::paid(&input, swap.amount_in);
        let cost = paid.or_else(|| Some(lots.get_mut(&input)?.sell(swap.amount_in))).unwrap_or_default();
        if is_money(&output) {
            continue;
        }
        let lot = lots.entry(output).or_default();
        lot.ticker.clone_from(&swap.output_ticker);
        // The supply of a mint is a u64, so a wallet never holds more.
        lot.amount = lot.amount.saturating_add(bought);
        lot.cost.add(cost);
        lot.buys += u32::from(paid.is_some());
    }
    lots
}

struct Position<'a> {
    token: &'a HeldToken,
    lot: &'a Lot,
    /// Dollars for one token.
    price: Option<f64>,
    /// What one token cost on average, in dollars.
    entry: Option<f64>,
}

impl<'a> Position<'a> {
    fn new(token: &'a HeldToken, lot: &'a Lot, prices: &HashMap<Address, Quote>) -> Self {
        let price = |mint: &Address| prices.get(mint).map(|quote| quote.usd);
        let cost = lot.cost.in_usd(price(&WRAPPED_SOL_MINT));
        let entry = cost.map(|cost| cost / amount_number(lot.amount, token.decimals));
        Self { token, lot, price: price(&token.mint), entry }
    }

    /// Dollars for this much of the token.
    fn worth(&self, raw: u64) -> Option<f64> {
        Some(self.price? * amount_number(raw, self.token.decimals))
    }

    /// How the price changed since the entry, as a ratio and in dollars. Only for tokens that
    /// came from swaps and are still there.
    fn profit(&self) -> Option<(f64, f64)> {
        let (price, entry) = (self.price?, self.entry?);
        let counted = amount_number(self.token.amount.min(self.lot.amount), self.token.decimals);
        Some(((price - entry) / entry, (price - entry) * counted))
    }

    /// The most valuable first, then the one whose price changed most.
    fn order(&self, other: &Self) -> Ordering {
        let value = |position: &Self| position.worth(position.token.amount).unwrap_or(0.0);
        let change = |position: &Self| position.profit().map_or(0.0, |(ratio, _)| ratio.abs());
        let by_value = value(other).total_cmp(&value(self)).then(change(other).total_cmp(&change(self)));
        by_value.then_with(|| compare(self.ticker(), other.ticker()))
    }

    fn ticker(&self) -> &str {
        if self.token.ticker.is_empty() {
            &self.lot.ticker
        } else {
            &self.token.ticker
        }
    }

    fn card(&self) -> String {
        let mint = self.token.mint.to_base58();
        let name = escape_html(&symbol(self.ticker(), &mint));
        let price = |price: Option<f64>| price.map_or_else(|| "-".into(), |price| format!("${}", rate(price)));
        let worth = |raw| self.worth(raw).map(|worth| format!(" (${})", usd(worth))).unwrap_or_default();
        let mut text = format!(
            "📊 {name} <a href=\"https://dexscreener.com/solana/{mint}\">📈</a>\n\n{} (Tap to copy)\n\nMark: \
             {}\nAvg entry: {}\nBalance: {}{}",
            copyable(&mint),
            price(self.price),
            price(self.entry),
            copyable(&self.token.amount_text()),
            worth(self.token.amount),
        );
        let bought = self.lot.amount;
        // The profit does not count tokens that came from elsewhere. Below 1% nobody cares.
        if u128::from(bought) * 100 < u128::from(self.token.amount) * 99 {
            text.push_str(&format!("\non {}{}", amount(bought, self.token.decimals), worth(bought)));
        }
        let profit = self.profit().map_or_else(|| "-".into(), profit_text);
        let buys = match self.lot.buys {
            0 => String::new(),
            1 => ", 1 buy".into(),
            buys => format!(", {buys} buys"),
        };
        text.push_str(&format!("\n\nUnrealized: {profit}\nSpent: {}{buys}", self.lot.cost.text()));
        text
    }
}

fn profit_text((ratio, dollars): (f64, f64)) -> String {
    let (sign, mood) = match ratio {
        ratio if ratio > 0.0 => ("+", " 🟢"),
        ratio if ratio < 0.0 => ("-", " 🟥"),
        _ => ("+", ""),
    };
    format!("{} ({sign}${}){mood}", signed_percent(ratio), usd(dollars.abs()))
}

/// The prices for the positions of a user.
async fn prices(app: &App, user: u64, mints: &[Address]) -> HashMap<Address, Quote> {
    let kept = &app.states.wallet.position_prices;
    let mut prices = kept.get(&user).unwrap_or_default();
    // Below, one missing price keeps all the others for longer.
    prices.retain(|_, quote| quote.asked_at.elapsed() < PRICE_LIFE);
    let missing: Vec<Address> = mints.iter().filter(|mint| !prices.contains_key(mint)).copied().collect();
    if !missing.is_empty() {
        prices.extend(app.prices.shown(&missing).await);
        kept.put(user, prices.clone(), PRICE_LIFE);
    }
    prices
}

/// Shows a page of positions, counted from 0, in place of the pressed menu.
pub(super) async fn show(ctx: &Ctx, page: u32, refresh: bool) -> anyhow::Result<()> {
    let (app, user) = (&ctx.app, ctx.require_user()?);
    if refresh {
        app.wallet.forget(&app.wallet.address(user)?);
        app.states.wallet.position_prices.remove(&user);
    }
    let balances = load(app, user).await?;
    let lots = lots(&app.stores.history.swaps(&balances.owner.to_base58())?);
    let costed = |token: &HeldToken| lots.get(&token.mint).filter(|lot| lot.cost != Cost::default());
    let held: Vec<(&HeldToken, &Lot)> =
        balances.tokens.iter().filter_map(|token| Some((token, costed(token)?))).collect();
    if held.is_empty() {
        let keyboard = Keyboard::new().text("🔁 Refresh", "wallet_pos_r_0").row();
        ctx.show(Outgoing::html(EMPTY).keyboard(keyboard.text("← Back to Wallet", "main_wallet").build())).await?;
        return Ok(());
    }

    let sol = held.iter().any(|(_, lot)| lot.cost.sol > 0.0).then_some(WRAPPED_SOL_MINT);
    let mints: Vec<Address> = sol.into_iter().chain(held.iter().map(|(token, _)| token.mint)).collect();
    let prices = prices(app, user, &mints).await;
    let mut positions: Vec<Position> = held.iter().map(|(token, lot)| Position::new(token, lot, &prices)).collect();
    positions.sort_by(Position::order);

    let count = u32::try_from(positions.len().div_ceil(PAGE_SIZE)).unwrap_or(u32::MAX);
    let page = page.min(count - 1);
    let first = usize::try_from(page).unwrap_or(usize::MAX).saturating_mul(PAGE_SIZE);
    let cards: Vec<String> = positions.iter().skip(first).take(PAGE_SIZE).map(Position::card).collect();
    let title = if count > 1 { format!("📊 Positions ({}/{count})\n\n", page + 1) } else { String::new() };
    let menu = Outgoing::html(title + &cards.join("\n\n")).keyboard(keyboards::positions(page, count));
    ctx.show(menu).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::Value;
    use timba_protocol::address::TOKEN_PROGRAM_ID;

    use super::*;
    use crate::handlers::wallet::testing::{card, fund, owner, press, price, unnamed, SOL, TIMBA};
    use crate::store::history::NewSwap;
    use crate::testing::{test_app, TestApp};

    const ANSWER: Duration = Duration::from_secs(20);

    fn swap(test: &TestApp, at: i64, (input, paid): (&str, u64), (output, got): (&str, Option<u64>), ticker: &str) {
        let swap = NewSwap {
            signature: &format!("swap {at}"),
            wallet: &owner(test).to_base58(),
            input_mint: input,
            output_mint: output,
            fee_mint: None,
            input_ticker: "",
            output_ticker: ticker,
            amount_in: paid,
            amount_out: got,
            referral_applied: false,
            fee_amount: None,
            fee_bps: None,
            sponsor: None,
            network: "mainnet",
        };
        test.app.stores.history.record_swap(&swap, at).unwrap();
    }

    /// Buys 10 TIMBA for 0.1 SOL.
    fn buy(test: &TestApp, at: i64) {
        let timba = TIMBA.to_base58();
        swap(test, at, (&WRAPPED_SOL_MINT.to_base58(), SOL / 10), (&timba, Some(10_000_000)), "TIMBA");
    }

    fn buttons(test: &TestApp) -> Vec<Vec<String>> {
        card(test).1.into_iter().map(|row| row.into_iter().map(|(_, data)| data).collect()).collect()
    }

    fn asked(test: &TestApp) -> usize {
        test.http.requests.lock().unwrap().iter().filter(|request| request.url.contains("/price/v3")).count()
    }

    #[tokio::test(start_paused = true)]
    async fn cards_are_the_same_as_in_the_typescript_bot() {
        let wallets: Vec<Value> = serde_json::from_str(include_str!("../../../fixtures/positions.json")).unwrap();
        let raw = |value: &Value| value.as_str().map(|raw| raw.parse::<u64>().unwrap());
        for wallet in &wallets {
            let test = test_app();
            for (at, row) in (0..).zip(wallet["swaps"].as_array().unwrap()) {
                let text = |key: &str| row[key].as_str().unwrap();
                let paid = (text("input_mint"), raw(&row["amount_in"]).unwrap());
                swap(&test, at, paid, (text("output_mint"), raw(&row["amount_out"])), text("output_ticker"));
            }
            for held in wallet["held"].as_array().unwrap() {
                let mint = Address::parse(held["mint"].as_str().unwrap()).unwrap();
                let decimals = u8::try_from(held["decimals"].as_u64().unwrap()).unwrap();
                test.chain.hold(&owner(&test), &TOKEN_PROGRAM_ID, &mint, raw(&held["raw"]).unwrap(), decimals);
            }
            let prices = wallet["prices"].as_object().unwrap().iter();
            let prices: Vec<(Address, f64)> =
                prices.map(|(mint, usd)| (Address::parse(mint).unwrap(), usd.as_f64().unwrap())).collect();
            price(&test, &prices);
            for (page, text) in wallet["pages"].as_array().unwrap().iter().enumerate() {
                press(&test, &format!("wallet_pos_{page}")).await;
                assert_eq!(card(&test).0, text.as_str().unwrap(), "{wallet}");
            }
        }
    }

    #[tokio::test]
    async fn a_wallet_without_swaps_has_no_positions() {
        let test = test_app();
        fund(&test, SOL, &[(TIMBA, 5), (USDC_MINT, 5)]);
        swap(&test, 1, (&WRAPPED_SOL_MINT.to_base58(), 5), (&USDC_MINT.to_base58(), Some(5)), "USDC");
        swap(&test, 2, ("SOL", 5), (&TIMBA.to_base58(), Some(5)), "TIMBA");
        assert_eq!(press(&test, "wallet_positions").await, "");
        assert_eq!(card(&test).0, EMPTY);
        assert_eq!(buttons(&test), [["wallet_pos_r_0"], ["main_wallet"]]);
        assert_eq!(asked(&test), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn turning_a_page_uses_the_same_prices() {
        let test = test_app();
        fund(&test, SOL, &[(TIMBA, 10_000_000)]);
        price(&test, &[(WRAPPED_SOL_MINT, 100.0), (TIMBA, 1.5)]);
        buy(&test, 1);
        press(&test, "wallet_positions").await;
        let shown = card(&test).0;
        assert!(shown.ends_with("\n\nUnrealized: +50% (+$5) 🟢\nSpent: 0.1 SOL, 1 buy"), "{shown}");
        assert_eq!(buttons(&test), [vec!["cmd_swap", "wallet_pos_r_0"], vec!["main_wallet"]]);

        price(&test, &[(WRAPPED_SOL_MINT, 100.0), (TIMBA, 1.0)]);
        tokio::time::advance(ANSWER - Duration::from_millis(1)).await;
        press(&test, "wallet_pos_7").await;
        assert_eq!((card(&test).0, asked(&test)), (shown, 1));
        press(&test, "wallet_pos_r_0").await;
        assert_eq!(asked(&test), 2);
        assert!(card(&test).0.contains("\nUnrealized: 0% (+$0)\n"));
        tokio::time::advance(ANSWER).await;
        press(&test, "wallet_pos_0").await;
        assert_eq!(asked(&test), 3);
        press(&test, "wallet_pos_r_0").await;
        assert_eq!(asked(&test), 3, "the price is only some seconds old");
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_without_a_price_does_not_keep_the_other_prices() {
        let test = test_app();
        let unknown = unnamed(8);
        fund(&test, SOL, &[(TIMBA, 10_000_000), (unknown, 50)]);
        buy(&test, 1);
        swap(&test, 2, (&WRAPPED_SOL_MINT.to_base58(), 50), (&unknown.to_base58(), Some(50)), "NEW");
        price(&test, &[(WRAPPED_SOL_MINT, 100.0), (TIMBA, 1.5)]);
        press(&test, "wallet_positions").await;
        price(&test, &[(WRAPPED_SOL_MINT, 100.0), (TIMBA, 1.0)]);
        tokio::time::advance(PRICE_LIFE - Duration::from_millis(1)).await;
        press(&test, "wallet_pos_0").await;
        assert!(card(&test).0.contains("\nUnrealized: +50% (+$5) 🟢\n"), "{}", card(&test).0);
        tokio::time::advance(Duration::from_millis(1)).await;
        press(&test, "wallet_pos_0").await;
        assert!(card(&test).0.contains("\nUnrealized: 0% (+$0)\n"), "{}", card(&test).0);
    }

    #[tokio::test]
    async fn a_refresh_reads_the_balances_again() {
        let test = test_app();
        fund(&test, SOL, &[(TIMBA, 10_000_000)]);
        buy(&test, 1);
        press(&test, "wallet_positions").await;
        assert!(card(&test).0.contains("\nMark: -\nAvg entry: -\nBalance: <code>10</code>\n\nUnrealized: -\n"));
        fund(&test, SOL, &[(TIMBA, 7_000_000)]);
        press(&test, "wallet_pos_0").await;
        assert!(card(&test).0.contains("<code>10</code>"));
        press(&test, "wallet_pos_r_0").await;
        assert!(card(&test).0.contains("<code>17</code>"));
    }

    #[tokio::test]
    async fn tokens_from_elsewhere_are_named_above_one_percent() {
        let test = test_app();
        fund(&test, SOL, &[(TIMBA, 10_000_000)]);
        swap(&test, 1, (&USDC_MINT.to_base58(), 5), (&TIMBA.to_base58(), Some(9_900_000)), "TIMBA");
        press(&test, "wallet_positions").await;
        assert!(card(&test).0.contains("\nBalance: <code>10</code>\n\nUnrealized: "));
        let url = test.http.requests.lock().unwrap().pop().unwrap().url;
        assert!(url.ends_with(&format!("ids={TIMBA}")), "nothing was paid in SOL: {url}");
        fund(&test, SOL, &[(TIMBA, 1)]);
        press(&test, "wallet_pos_r_0").await;
        assert!(card(&test).0.contains("\nBalance: <code>10.000001</code>\non 9.9\n\nUnrealized: "));
    }

    #[tokio::test]
    async fn the_name_of_an_unknown_token_comes_from_its_swap() {
        let test = test_app();
        let (named, unnamed) = (unnamed(8), unnamed(9));
        fund(&test, SOL, &[(named, 50), (unnamed, 50)]);
        let sol = WRAPPED_SOL_MINT.to_base58();
        swap(&test, 1, (&sol, 50), (&named.to_base58(), Some(50)), "<b>\nBAD");
        swap(&test, 2, (&sol, 50), (&unnamed.to_base58(), Some(50)), "");
        press(&test, "wallet_positions").await;
        let text = card(&test).0;
        assert!(text.contains("📊 &lt;b&gt;BAD <a "), "{text}");
        assert!(text.contains(&format!("📊 {} <a ", symbol("", &unnamed.to_base58()))), "{text}");
    }

    #[test]
    fn the_cost_follows_a_token_that_nobody_holds_anymore() {
        let row = |(input, paid): (Address, u64), (output, got): (Address, u64)| Swap {
            signature: String::new(),
            input_mint: input.to_base58(),
            output_mint: output.to_base58(),
            input_ticker: String::new(),
            output_ticker: String::new(),
            amount_in: paid,
            amount_out: Some(got),
            timestamp: 0,
        };
        let lots = lots(&[
            row((USDC_MINT, 8_000_000), (unnamed(1), 4)),
            row((unnamed(1), 3), (TIMBA, 10)),
            row((unnamed(1), 5), (TIMBA, 10)),
            row((unnamed(1), 5), (TIMBA, 10)),
            row((unnamed(2), 5), (unnamed(3), u64::MAX)),
            row((USDC_MINT, 1), (unnamed(3), 5)),
            row((unnamed(4), 5), (USDC_MINT, 5)),
        ]);
        let seen = |mint: Address| (lots[&mint].amount, lots[&mint].cost.usdc, lots[&mint].buys);
        assert_eq!(seen(unnamed(1)), (0, 0.0, 1));
        assert_eq!(seen(TIMBA), (30, 8.0, 0));
        assert_eq!(seen(unnamed(3)), (u64::MAX, 0.000001, 1));
        assert_eq!(lots.len(), 3);
    }
}
