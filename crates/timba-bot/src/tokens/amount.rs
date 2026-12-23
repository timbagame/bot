//! The amount and token of a command: `/cf 10`, `/tip 5 BONK`, `/faucet $2 USDC`, `/cf 3 USD`.

use timba_runtime::env::js_trim;

use super::{Purpose, Token, TokenProblem, Tokens};
use crate::amounts::{self, AmountError};
use crate::format;
use crate::prices::Prices;
use crate::store::chats::ChatToken;
use crate::telegram::harmless;

/// No game or faucet has more than this. Amounts up to here are also exact as a floating point
/// number, which some rows of the databases hold.
pub const MAX_GAME_AMOUNT: u64 = (1 << 53) - 1;
/// Nobody can trade at a lower price in dollars.
const MIN_PRICE: f64 = 5e-16;
/// A longer number after the amount is an amount without its decimal point, or a mistake.
const MAX_DIGITS: usize = 18;

#[derive(Debug, Clone, PartialEq)]
pub struct Amount {
    /// In base units, above zero.
    pub units: u64,
    pub token: Token,
    /// The word after the amount names the token or the dollars, so the next argument follows it.
    pub token_named: bool,
    /// Dollars for one token, when the user gave the amount in dollars.
    pub usd_price: Option<f64>,
}

impl Amount {
    /// For example `1.5 TIMBA`. The ticker is not escaped.
    pub fn text(&self) -> String {
        format!("{} {}", format::amount(self.units, self.token.decimals), harmless(&self.token.ticker))
    }
}

/// Why a command has no amount.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AmountProblem {
    /// Not an amount above zero with the decimals of the token.
    Invalid,
    TooLarge,
    /// The dollars buy less than one base unit.
    TooFewDollars,
    NoPrice,
    Token(TokenProblem),
}

impl AmountProblem {
    /// HTML for the user. `usage` explains the command.
    pub fn html(&self, usage: &str) -> String {
        match self {
            Self::Invalid => usage.into(),
            Self::TooLarge => "Amount is too large; please use a smaller value.".into(),
            Self::TooFewDollars => {
                "❌ USD amount is too small for this token's minimum units. Please try a larger amount.".into()
            }
            Self::NoPrice => {
                "❌ USD pricing is unavailable for this token. Please specify the token amount instead.".into()
            }
            Self::Token(problem) => problem.html(),
        }
    }
}

impl TokenProblem {
    /// HTML for the user.
    pub fn html(&self) -> String {
        match self {
            Self::Unknown(name) => format!("❌ Unknown token {}", format::copyable(&harmless(name))),
            Self::Unsupported(name) => {
                let name = format::copyable(&harmless(name));
                format!("❌ {name} is not supported yet. Contact an admin if you'd like it added.")
            }
            Self::Ambiguous(ticker) => {
                let ticker = format::copyable(&harmless(ticker));
                format!("❌ Several tokens use the name {ticker}. Please use the token address instead.")
            }
        }
    }
}

impl From<AmountError> for AmountProblem {
    fn from(error: AmountError) -> Self {
        match error {
            AmountError::TooLarge => Self::TooLarge,
            _ => Self::Invalid,
        }
    }
}

/// `$5`, `5$` and `$5$` without the signs.
fn without_dollar(text: &str) -> Option<&str> {
    let after = text.strip_prefix('$');
    let before = after.unwrap_or(text).strip_suffix('$');
    before.or(after).map(js_trim)
}

fn is_number(text: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    match text.split_once('.') {
        Some((whole, fraction)) => digits(whole) && digits(fraction),
        None => digits(text),
    }
}

/// The base units that `micros` millionths of a dollar buy, rounded down. The price counts with
/// all digits of its decimal text, as a person reads it.
fn units_for(micros: u64, price: f64, decimals: u8) -> Result<u64, AmountProblem> {
    if price < MIN_PRICE {
        return Err(AmountProblem::NoPrice);
    }
    let text = format::number(price);
    let (digits, exponent) = text.split_once('e').unwrap_or((&text, "0"));
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    let price: u128 = format!("{whole}{fraction}").parse().map_err(|_| AmountProblem::NoPrice)?;
    let exponent = exponent.parse::<i32>().unwrap_or(0) - fraction.len() as i32;

    // units = micros * 10^shift / price, in steps of one digit, because the whole product
    // does not fit a u128.
    let shift = i32::from(decimals) - 6 - exponent;
    let price = price.saturating_mul(10u128.saturating_pow((-shift).max(0) as u32));
    let micros = u128::from(micros);
    let (mut units, mut rest) = (micros.checked_div(price).ok_or(AmountProblem::NoPrice)?, micros % price);
    for _ in 0..shift {
        rest *= 10;
        units =
            units.checked_mul(10).and_then(|units| units.checked_add(rest / price)).ok_or(AmountProblem::TooLarge)?;
        rest %= price;
    }
    match u64::try_from(units) {
        Ok(0) => Err(AmountProblem::TooFewDollars),
        Ok(units) => Ok(units),
        Err(_) => Err(AmountProblem::TooLarge),
    }
}

/// The number in `$5`, `5$` and `5 USD`.
pub fn in_dollars(text: &str) -> Option<&str> {
    let text = js_trim(text);
    let unit = text.len().checked_sub(3).and_then(|at| text.split_at_checked(at));
    let named = unit.filter(|(_, unit)| unit.eq_ignore_ascii_case("USD")).map(|(number, _)| js_trim(number));
    named.or_else(|| without_dollar(text))
}

impl Token {
    /// The base units for a number of tokens or of dollars, with the price that made them.
    pub async fn units(
        &self,
        prices: &Prices,
        purpose: Purpose,
        number: &str,
        in_dollars: bool,
    ) -> Result<(u64, Option<f64>), AmountProblem> {
        let (units, usd_price) = if in_dollars {
            let micros = amounts::parse(number, 6)?;
            let quote = prices.quote(&self.mint).await.ok_or(AmountProblem::NoPrice)?;
            (units_for(micros, quote.usd, self.decimals)?, Some(quote.usd))
        } else {
            (amounts::parse(number, self.decimals)?, None)
        };
        if purpose == Purpose::Game && units > MAX_GAME_AMOUNT {
            return Err(AmountProblem::TooLarge);
        }
        Ok((units, usd_price))
    }
}

impl Tokens {
    /// The amount in `args[at]` and the token in the argument after it.
    pub async fn amount(
        &self,
        prices: &Prices,
        purpose: Purpose,
        chat: Option<&ChatToken>,
        args: &[&str],
        at: usize,
    ) -> Result<Amount, AmountProblem> {
        let typed = args.get(at).map_or("", |text| js_trim(text));
        let dollars = without_dollar(typed);
        let next = args.get(at + 1).map_or("", |text| js_trim(text));
        let next_is_number = is_number(next);
        if dollars.unwrap_or(typed).is_empty()
            || next_is_number && next.bytes().filter(u8::is_ascii_digit).count() > MAX_DIGITS
        {
            return Err(AmountProblem::Invalid);
        }
        let named_dollars = ["USD", "$", "US$"].contains(&next.to_uppercase().as_str());
        let named = Some(next).filter(|text| !text.is_empty() && !named_dollars && !next_is_number);
        let token = self.choose(purpose, chat, named).await.map_err(AmountProblem::Token)?;

        let is_usd = named_dollars || dollars.is_some();
        let (units, usd_price) = token.units(prices, purpose, dollars.unwrap_or(typed), is_usd).await?;
        Ok(Amount { units, token, token_named: named_dollars || named.is_some(), usd_price })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use serde_json::Value;
    use timba_protocol::Address;

    use super::super::testing::{chain, chat_token, tokens};
    use super::*;
    use crate::prices::testing::fixed;
    use crate::testing::section;

    const FIXTURE: &str = include_str!("../../fixtures/tokens/amounts.json");
    const PONKE: &str = "5z3EqYQo9HiCEs3R84RCDMu2n7anpDMxRhdK8PSWmrRC";

    fn text<'a>(row: &'a Value, name: &str) -> &'a str {
        row[name].as_str().unwrap_or_else(|| panic!("no {name} in {row}"))
    }

    #[tokio::test]
    async fn a_game_takes_amounts_up_to_the_largest_integer_of_javascript() {
        let world = tokens(chain(&serde_json::json!({})));
        let prices = fixed(&[]);
        let read = async |purpose, amount: &str| {
            let amount = world.tokens.amount(&prices, purpose, None, &["/cf", amount], 1).await;
            amount.map(|amount| amount.units)
        };
        assert_eq!(read(Purpose::Game, "9007199254.740991").await, Ok((1 << 53) - 1));
        assert_eq!(read(Purpose::Game, "9007199254.740992").await, Err(AmountProblem::TooLarge));
        assert_eq!(read(Purpose::Transfer, "9007199254.740992").await, Ok(1 << 53));
    }

    #[tokio::test]
    async fn commands_mean_the_same_as_in_typescript() {
        let chats = section(FIXTURE, "chats");
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let rows = section(FIXTURE, "amounts");
        let mints: HashSet<Address> = rows.iter().filter_map(|row| row["mint"].as_str()?.parse().ok()).collect();
        for row in &rows {
            let world = tokens(chain(&fixture["chain"]));
            world.tokens.store.add(PONKE, "PONKE", 0, 1).unwrap();
            let chat = row["chat"].as_u64().unwrap();
            let chat = &chats[usize::try_from(chat).unwrap()];
            let chat = (!chat.is_null()).then(|| chat_token(text(chat, "mint"), text(chat, "ticker")));
            let purpose = if row["context"] == "game" { Purpose::Game } else { Purpose::Transfer };
            let args: Vec<&str> = row["args"].as_array().unwrap().iter().map(|arg| arg.as_str().unwrap()).collect();
            let args: Vec<&str> = std::iter::once("/x").chain(args).collect();
            let priced = |mint: &Address| Some((*mint, row["price"].as_f64()?));
            let prices = fixed(&mints.iter().filter_map(priced).collect::<Vec<_>>());

            let read = world.tokens.amount(&prices, purpose, chat.as_ref(), &args, 1).await;
            let expected = row["error"].as_str();
            if purpose == Purpose::Transfer && expected.is_some_and(|error| error.starts_with("Amount is too large")) {
                // The recorded bot refused payments above the limit of a game.
                assert!(read.map_or(true, |amount| amount.units > MAX_GAME_AMOUNT), "{row}");
                continue;
            }
            match read {
                Err(problem) => assert_eq!(Some(problem.html("USAGE").as_str()), expected, "{row}"),
                Ok(amount) => {
                    assert_eq!(expected, None, "{row}");
                    assert_eq!(amount.units.to_string(), text(row, "units"), "{row}");
                    assert_eq!(amount.token.mint.to_base58(), text(row, "mint"), "{row}");
                    assert_eq!(amount.token.ticker, text(row, "ticker"), "{row}");
                    assert_eq!(u64::from(amount.token.decimals), row["decimals"].as_u64().unwrap(), "{row}");
                    assert_eq!(amount.token.native, row["native"].as_bool().unwrap(), "{row}");
                    assert_eq!(amount.token_named, row["named"].as_bool().unwrap(), "{row}");
                    assert_eq!(amount.text(), text(row, "text"), "{row}");
                    assert_eq!(amount.usd_price, row["usdPrice"].as_f64(), "{row}");
                }
            }
        }
    }

    #[test]
    fn a_reply_can_be_in_dollars() {
        for (text, number) in [("$5", "5"), (" $ 5.5 ", "5.5"), ("5$", "5"), ("5 USD", "5"), ("5usd", "5"), ("usd", "")]
        {
            assert_eq!(in_dollars(text), Some(number), "{text}");
        }
        for text in ["5", "", "5 USDC", "é€", "us", "5 EUR"] {
            assert_eq!(in_dollars(text), None, "{text}");
        }
    }

    #[tokio::test]
    async fn an_amount_of_a_known_token() {
        let token = Token { mint: Address([5; 32]), ticker: "X".into(), decimals: 2, native: false };
        let prices = fixed(&[(token.mint, 0.5)]);
        let units = async |number: &str, dollars| token.units(&prices, Purpose::Game, number, dollars).await;
        assert_eq!(units("1.25", false).await, Ok((125, None)));
        assert_eq!(units("1.25", true).await, Ok((250, Some(0.5))));
        assert_eq!(units("1.255", false).await, Err(AmountProblem::Invalid));
        let unpriced = token.units(&fixed(&[]), Purpose::Game, "1", true).await;
        assert_eq!(unpriced, Err(AmountProblem::NoPrice));
    }

    #[test]
    fn a_number_has_digits_on_both_sides_of_its_point() {
        for text in ["3", "0", "3.5", "007.250"] {
            assert!(is_number(text), "{text}");
        }
        for text in ["", ".", "3.", ".5", "3x", "3.x", "x.5", "1.2.3", "-1", "1e3", "٣"] {
            assert!(!is_number(text), "{text}");
        }
    }

    #[test]
    fn dollars_buy_whole_units_at_every_price() {
        let units = |micros, price, decimals| units_for(micros, price, decimals);
        assert_eq!(units(1_000_000, 1e21, 18), Err(AmountProblem::TooFewDollars));
        assert_eq!(units(u64::MAX, 1e21, 18), Ok(18_446_744_073));
        assert_eq!(units(3_000_000, 1.5e-9, 0), Ok(2_000_000_000));
        assert_eq!(units(1, 3.0, 6), Err(AmountProblem::TooFewDollars));
        assert_eq!(units(3, 3.0, 6), Ok(1));
        assert_eq!(units(u64::MAX, 1.0, 6), Ok(u64::MAX));
        assert_eq!(units(u64::MAX, 0.999, 6), Err(AmountProblem::TooLarge));
        assert_eq!(units(1_000_000, 5e-16, 0), Ok(2_000_000_000_000_000));
        assert_eq!(units(1_000_000, 4.99e-16, 0), Err(AmountProblem::NoPrice));
        assert_eq!(units(1_000_000, f64::MAX, 0), Err(AmountProblem::TooFewDollars));
        for nothing in [0.0, f64::NAN, f64::INFINITY] {
            assert_eq!(units(1_000_000, nothing, 6), Err(AmountProblem::NoPrice));
        }
    }

    #[test]
    fn a_shared_ticker_asks_for_the_address() {
        let problem = AmountProblem::Token(TokenProblem::Ambiguous("<WIF>".into()));
        let text = "❌ Several tokens use the name <code>&lt;WIF&gt;</code>. Please use the token address instead.";
        assert_eq!(problem.html("USAGE"), text);
    }
}
