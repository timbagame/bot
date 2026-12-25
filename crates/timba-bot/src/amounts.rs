//! Amounts that users type or choose, as integers in base units.

use timba_protocol::amounts::parse_token_amount;
use timba_runtime::env::js_trim;

use crate::format::amount;

/// Why an amount is refused. The text is for the user.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AmountError {
    #[error("Amount cannot be empty")]
    Empty,
    #[error("Invalid amount format")]
    Format,
    #[error("This token supports {0} decimal places")]
    TooPrecise(u8),
    #[error("Amount must be greater than zero")]
    Zero,
    #[error("Amount is too large")]
    TooLarge,
    #[error("Invalid percentage format")]
    Percentage,
    /// Prompts and error cards have their own help text for this one.
    #[error("Percentage results in zero amount")]
    ZeroPercentage,
    #[error("No {0} balance found")]
    NoTokens(String),
    #[error("Insufficient token balance")]
    NotEnoughTokens,
    /// The text comes from [`Keep`], because it names what the SOL is for.
    #[error("{0}")]
    NotEnoughSol(String),
}

/// An amount above zero such as `1.5`, in base units.
pub fn parse(text: &str, decimals: u8) -> Result<u64, AmountError> {
    let units = parse_token_amount(text, decimals.into()).map_err(|error| match error.code {
        "precision" => AmountError::TooPrecise(decimals),
        "range" => AmountError::TooLarge,
        _ => AmountError::Format,
    })?;
    match units.try_into() {
        Ok(0) => Err(AmountError::Zero),
        Ok(units) => Ok(units),
        Err(_) => Err(AmountError::TooLarge),
    }
}

/// What a payment in SOL must leave in the wallet, and the texts for a balance that cannot.
pub struct Keep<'a> {
    /// Lamports for fees.
    pub fees: u64,
    /// Lamports that "max" leaves on top of the fees.
    pub reserve: u64,
    /// For a percentage or "max" when the fees take the whole balance.
    pub nothing_left: &'a str,
    /// For a typed amount above the balance.
    pub too_much: &'a str,
}

/// The balance that pays. Choose by mint, because any token can have the ticker SOL.
pub enum Source<'a> {
    Sol { balance: u64, keep: Keep<'a> },
    Token { balance: u64, decimals: u8, ticker: &'a str },
}

/// Whether the user asked for everything.
pub fn is_max(text: &str) -> bool {
    js_trim(text).eq_ignore_ascii_case("max") // trial
}

/// The base units for `max`, a percentage such as `25%`, or an amount such as `1.5`.
/// They are above zero, and the balance covers them.
pub fn spend(text: &str, source: &Source) -> Result<u64, AmountError> {
    let text = js_trim(text);
    if text.is_empty() {
        return Err(AmountError::Empty);
    }
    let no_tokens = |ticker: &str| AmountError::NoTokens(ticker.into());
    let available = |source: &Source| match *source {
        Source::Token { balance: 0, ticker, .. } => Err(no_tokens(ticker)),
        Source::Token { balance, .. } => Ok(balance),
        Source::Sol { balance, ref keep } if balance <= keep.fees => {
            Err(AmountError::NotEnoughSol(keep.nothing_left.into()))
        }
        Source::Sol { balance, ref keep } => Ok(balance - keep.fees),
    };

    if is_max(text) {
        let available = available(source)?;
        let Source::Sol { keep, .. } = source else { return Ok(available) };
        return available.checked_sub(keep.reserve).filter(|units| *units > 0).ok_or_else(|| {
            let reserve = amount(keep.reserve, 9);
            AmountError::NotEnoughSol(format!(
                "Not enough SOL to keep {reserve} as a safety buffer when using max amount"
            ))
        });
    }
    if text.contains('%') {
        let percentage = Percentage::parse(text).ok_or(AmountError::Percentage)?;
        return Some(percentage.of(available(source)?)).filter(|units| *units > 0).ok_or(AmountError::ZeroPercentage);
    }
    match *source {
        Source::Token { balance, decimals, ticker } => match parse(text, decimals)? {
            _ if balance == 0 => Err(no_tokens(ticker)),
            units if units > balance => Err(AmountError::NotEnoughTokens),
            units => Ok(units),
        },
        Source::Sol { balance, ref keep } => match parse(text, 9)? {
            units if units.checked_add(keep.fees).is_none_or(|needed| needed > balance) => {
                Err(AmountError::NotEnoughSol(keep.too_much.into()))
            }
            units => Ok(units),
        },
    }
}

/// Names the SOL that a payment must leave for fees. Add it to a text of [`Keep`].
pub fn fee_hint(fees: u64) -> String {
    match fees {
        0 => String::new(),
        _ => format!(" (keep ~{} SOL for fees)", amount(fees, 9)),
    }
}

/// `digits / hundred` of a balance, above 0 and up to all of it.
struct Percentage {
    digits: u64,
    hundred: u128,
}

impl Percentage {
    fn parse(text: &str) -> Option<Self> {
        let number = js_trim(text.strip_suffix('%')?);
        let number = number.strip_prefix('+').unwrap_or(number);
        let (number, exponent) = match number.split_once(['e', 'E']) {
            Some((number, exponent)) => (number, exponent.parse::<i32>().ok()?),
            None => (number, 0),
        };
        let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
        let digits = format!("{whole}{fraction}");
        if !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        // A balance has at most 20 digits, so 19 digits of the percentage are enough.
        let digits = digits.trim_start_matches('0');
        let kept = &digits[..digits.len().min(19)];
        let places = (fraction.len() + kept.len()) as i64 - digits.len() as i64 - i64::from(exponent);
        // Zeros at the end, such as in `1e2%`, belong to the digits.
        let zeros = 10_u64.checked_pow(places.min(0).unsigned_abs().try_into().ok()?)?;
        let digits = kept.parse::<u64>().ok()?.checked_mul(zeros)?;
        // With this many places every share is less than one unit.
        let scale = places.max(0).try_into().ok().and_then(|places| 100_u128.checked_mul(10_u128.checked_pow(places)?));
        let hundred = scale.unwrap_or(u128::MAX);
        (u128::from(digits) <= hundred).then_some(Self { digits, hundred })
    }

    /// Rounded down, so it is at most the balance.
    fn of(&self, balance: u64) -> u64 {
        (u128::from(balance) * u128::from(self.digits) / self.hundred) as u64
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const TOKENS: Source = Source::Token { balance: 1_000_000, decimals: 6, ticker: "BONK" };

    fn tokens(balance: u64) -> Source<'static> {
        Source::Token { balance, decimals: 6, ticker: "BONK" }
    }

    fn sol(balance: u64) -> Source<'static> {
        let keep = Keep { fees: 1_000, reserve: 500, nothing_left: "no SOL for fees", too_much: "too much" };
        Source::Sol { balance, keep }
    }

    fn no_sol(text: &str) -> Result<u64, AmountError> {
        Err(AmountError::NotEnoughSol(text.into()))
    }

    #[test]
    fn amounts_are_exact_and_above_zero() {
        assert_eq!(parse(" 1.5 ", 6), Ok(1_500_000));
        assert_eq!(parse(".000000001", 9), Ok(1));
        assert_eq!(parse("18446744073709.551615", 6), Ok(u64::MAX));
        assert_eq!(parse("18446744073709.551616", 6), Err(AmountError::TooLarge));
        assert_eq!(parse(&"9".repeat(60), 6), Err(AmountError::TooLarge));
        assert_eq!(parse("0.00", 6), Err(AmountError::Zero));
        assert_eq!(parse("1.0000001", 6), Err(AmountError::TooPrecise(6)));
        for text in ["", ".", "-1", "1,5", "1e3", "max", "0x1"] {
            assert_eq!(parse(text, 6), Err(AmountError::Format), "{text:?}");
        }
    }

    #[test]
    fn max_spends_everything_that_may_leave() {
        assert!(is_max(" MaX\n") && !is_max("maximum") && !is_max("100%"));
        assert_eq!(spend("max", &tokens(7)), Ok(7));
        assert_eq!(spend(" Max ", &tokens(u64::MAX)), Ok(u64::MAX));
        assert_eq!(spend("max", &tokens(0)), Err(AmountError::NoTokens("BONK".into())));
        assert_eq!(spend("max", &sol(10_000)), Ok(8_500));
        assert_eq!(spend("max", &sol(1_501)), Ok(1));
        let reserve = "Not enough SOL to keep 0.0000005 as a safety buffer when using max amount";
        assert_eq!(spend("max", &sol(1_500)), no_sol(reserve));
        assert_eq!(spend("max", &sol(1_001)), no_sol(reserve));
        assert_eq!(spend("max", &sol(1_000)), no_sol("no SOL for fees"));
        assert_eq!(spend("max", &sol(0)), no_sol("no SOL for fees"));
    }

    #[test]
    fn percentages_are_exact() {
        for (text, share) in [
            ("29%", 290_000),
            ("+12.5 %", 125_000),
            ("100%", 1_000_000),
            ("100.000%", 1_000_000),
            ("0.0001%", 1),
            ("00.00015%", 1),
            (".5%", 5_000),
            ("5.%", 50_000),
            ("1e1%", 100_000),
            ("1E+2%", 1_000_000),
            ("0.001e5%", 1_000_000),
            ("250e-1%", 250_000),
            ("33.33333333333333333333333333333%", 333_333),
            ("10000000000000000000000e-20%", 1_000_000),
        ] {
            assert_eq!(spend(text, &TOKENS), Ok(share), "{text}");
        }
        assert_eq!(spend("29%", &tokens(100)), Ok(29), "0.29 as a float gives 28");
        assert_eq!(spend("100%", &tokens(u64::MAX)), Ok(u64::MAX));
        assert_eq!(spend("99.99999999999999999%", &tokens(u64::MAX)), Ok(18_446_744_073_709_551_613));
        assert_eq!(spend("50%", &sol(3_001)), Ok(1_000), "the fees do not count");
        assert_eq!(spend("50%", &sol(1_000)), no_sol("no SOL for fees"));
        assert_eq!(spend("50%", &tokens(0)), Err(AmountError::NoTokens("BONK".into())));
        for text in ["0.00009%", "1e-30%", "1e-36%", "1e-37%", "1e-2000000000%"] {
            assert_eq!(spend(text, &TOKENS), Err(AmountError::ZeroPercentage), "{text}");
        }
        assert_eq!(spend("50%", &sol(1_001)), Err(AmountError::ZeroPercentage));
        for text in [
            "%",
            ".%",
            "0%",
            "0.0%",
            "-5%",
            "+-5%",
            "101%",
            "100.0001%",
            "1e3%",
            "1e19%",
            "1e20%",
            "2e19%",
            "1e2000000000%",
            "1e9999999999%",
            "1e%",
            "e5%",
            "1e1.5%",
            "5%%",
            "%5",
            "5% of it",
            "max%",
            "0x5%",
            "1_0%",
            "5 0%",
        ] {
            assert_eq!(spend(text, &TOKENS), Err(AmountError::Percentage), "{text}");
        }
    }

    #[test]
    fn typed_amounts_need_the_balance_and_the_fees() {
        assert_eq!(spend(" 1 ", &TOKENS), Ok(1_000_000));
        assert_eq!(spend("1.000001", &TOKENS), Err(AmountError::NotEnoughTokens));
        assert_eq!(spend("1", &tokens(0)), Err(AmountError::NoTokens("BONK".into())));
        assert_eq!(spend("x", &tokens(0)), Err(AmountError::Format), "the format comes first");
        assert_eq!(spend(" ", &TOKENS), Err(AmountError::Empty));
        assert_eq!(spend("0.000009", &sol(10_000)), Ok(9_000));
        assert_eq!(spend("0.000009001", &sol(10_000)), no_sol("too much"));
        assert_eq!(spend("18446744073.709551615", &sol(u64::MAX)), no_sol("too much"));
        assert_eq!(spend("0.0000000001", &sol(10_000)), Err(AmountError::TooPrecise(9)));
    }

    #[test]
    fn texts_are_those_of_the_typescript_bot() {
        let texts = [
            (AmountError::Empty, "Amount cannot be empty"),
            (AmountError::Format, "Invalid amount format"),
            (AmountError::TooPrecise(6), "This token supports 6 decimal places"),
            (AmountError::Zero, "Amount must be greater than zero"),
            (AmountError::TooLarge, "Amount is too large"),
            (AmountError::Percentage, "Invalid percentage format"),
            (AmountError::ZeroPercentage, "Percentage results in zero amount"),
            (AmountError::NoTokens("BONK".into()), "No BONK balance found"),
            (AmountError::NotEnoughTokens, "Insufficient token balance"),
            (AmountError::NotEnoughSol("x".into()), "x"),
        ];
        for (error, text) in texts {
            assert_eq!(error.to_string(), text);
        }
        assert_eq!(fee_hint(10_000_000), " (keep ~0.01 SOL for fees)");
        assert_eq!(fee_hint(0), "");
    }

    proptest! {
        #[test]
        fn a_share_is_the_exact_one(balance: u64, digits in 1_u64..=100_000, exponent in -3_i32..=0) {
            let share = u128::from(balance) * u128::from(digits) / 10_u128.pow(2 + exponent.unsigned_abs());
            let expected = match (u128::from(digits) <= 100 * 10_u128.pow(exponent.unsigned_abs()), share, balance) {
                (false, ..) => Err(AmountError::Percentage),
                (_, _, 0) => Err(AmountError::NoTokens("BONK".into())),
                (_, 0, _) => Err(AmountError::ZeroPercentage),
                (_, share, _) => Ok(share as u64),
            };
            prop_assert_eq!(spend(&format!("{digits}e{exponent}%"), &tokens(balance)), expected);
        }

        #[test]
        fn nothing_spends_more_than_the_balance(text in "[0-9.e%max+-]{1,12}", balance: u64) {
            if let Ok(units) = spend(&text, &tokens(balance)) {
                prop_assert!(units > 0 && units <= balance);
            }
            if let Ok(units) = spend(&text, &sol(balance)) {
                prop_assert!(units > 0 && units <= balance - 1_000);
            }
        }
    }
}
