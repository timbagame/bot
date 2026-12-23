//! Text for people: amounts, names and times.

mod amount;
mod number;
mod text;
mod time;

pub use amount::{
    amount, amount_number, compact, compact_amount, compact_usd, exact, rate, signed_percent, token_amount, trim_zeros,
    usd,
};
pub use number::{grouped, localized, number, to_fixed};
pub use text::{
    address_ticker, compare, copyable, escape_html, has_ticker_of_sol, name_html, own_ticker, short_mint, symbol,
    symbols, truncate,
};
pub use time::{date, duration, short_date};

#[cfg(test)]
mod tests;
