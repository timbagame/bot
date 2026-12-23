//! Tokens of the EVM chain and their exact amounts.

use alloy_primitives::{Address, U256};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use timba_protocol::evm::schema::{parse_uint, serialize_checksummed, EvmToken};
use timba_runtime::env::js_trim;

use crate::telegram::{harmless, without_joiners};

/// A number as decimal text in JSON, because a JSON number loses digits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Decimal(pub U256);

impl Serialize for Decimal {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Decimal {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        parse_uint(&text).map(Self).ok_or_else(|| serde::de::Error::custom("not a decimal number"))
    }
}

/// A token that the oracle takes for games.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Token {
    #[serde(serialize_with = "serialize_checksummed")]
    pub address: Address,
    pub symbol: String,
    pub decimals: u8,
    /// The smallest amount of a game, in base units.
    pub minimum_amount: Decimal,
}

impl TryFrom<EvmToken> for Token {
    type Error = anyhow::Error;

    fn try_from(token: EvmToken) -> anyhow::Result<Self> {
        let EvmToken { address, symbol, decimals, minimum_amount } = token;
        let minimum_amount = Decimal(minimum_amount.parse()?);
        Ok(Self { address, symbol, decimals, minimum_amount })
    }
}

impl Token {
    /// The name as a message can show it.
    pub fn ticker(&self) -> String {
        harmless(&self.symbol)
    }

    /// Whether this is the name of the token, in any case. People copy it from messages.
    pub fn has_name(&self, name: &str) -> bool {
        self.symbol.eq_ignore_ascii_case(&without_joiners(name))
    }

    /// An amount of base units with every digit it has.
    pub fn amount(&self, units: U256) -> String {
        format_units(units, self.decimals)
    }
}

/// The token with this symbol, in any case, or with this address.
pub fn find<'a>(tokens: &'a [Token], name: &str) -> Option<&'a Token> {
    tokens.iter().find(|token| token.has_name(name) || token.address.to_string().eq_ignore_ascii_case(name))
}

pub fn format_units(units: U256, decimals: u8) -> String {
    let decimals = usize::from(decimals);
    // At least one whole digit: 5 with 2 decimals is `005`, so `0.05`.
    let digits = format!("{:0>width$}", units.to_string(), width = decimals + 1);
    let (whole, fraction) = digits.split_at(digits.len() - decimals);
    match fraction.trim_end_matches('0') {
        "" => whole.into(),
        fraction => format!("{whole}.{fraction}"),
    }
}

/// `1.5`, `.5` or `5.` in base units. `None` for anything else, and for more decimals than the
/// token has.
pub fn parse_units(text: &str, decimals: u8) -> Option<U256> {
    let text = js_trim(text);
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    let is_number = |digits: &str| digits.bytes().all(|byte| byte.is_ascii_digit());
    let decimals = usize::from(decimals);
    if whole.len() + fraction.len() == 0 || !is_number(whole) || !is_number(fraction) || fraction.len() > decimals {
        return None;
    }
    U256::from_str_radix(&format!("{whole}{fraction:0<decimals$}"), 10).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::evm::testing::VALUES;
    use crate::testing::section;

    #[test]
    fn amounts_are_the_ones_of_the_typescript_bot() {
        let rows = section(VALUES, "amounts");
        assert!(rows.len() > 30);
        for row in rows {
            let (text, decimals) = (row[0].as_str().unwrap(), row[1].as_u64().unwrap() as u8);
            // An amount that no transaction can hold is no amount.
            let expected = row[2].as_str().and_then(|units| units.parse().ok());
            assert_eq!(parse_units(text, decimals), expected, "{text:?} with {decimals} decimals");
        }
        let rows = section(VALUES, "units");
        assert!(rows.len() > 30);
        for row in rows {
            let (units, decimals) = (row[0].as_str().unwrap().parse().unwrap(), row[1].as_u64().unwrap() as u8);
            assert_eq!(format_units(units, decimals), row[2].as_str().unwrap(), "{units} with {decimals} decimals");
        }
    }

    #[test]
    fn an_amount_has_only_digits() {
        assert_eq!(parse_units("1000.5", 1), Some(U256::from(10_005)));
        for wrong in ["1_000", "1_000.5", "1.0_5", "+1", "-1", "0x1", "1.2.3"] {
            assert_eq!(parse_units(wrong, 6), None, "{wrong}");
        }
    }

    #[test]
    fn a_number_in_json_is_decimal_text() {
        let read = |json: &str| serde_json::from_str::<Decimal>(json).ok();
        assert_eq!(read(r#""12""#), Some(Decimal(U256::from(12))));
        for wrong in ["12", r#""0x12""#, r#""-1""#, r#""1.5""#, r#""""#, r#""012""#] {
            assert_eq!(read(wrong), None, "{wrong}");
        }
        assert_eq!(serde_json::to_string(&Decimal(U256::MAX)).unwrap(), format!("\"{}\"", U256::MAX));
    }
}
