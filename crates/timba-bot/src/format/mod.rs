//! Text for people, exactly as the TypeScript bot writes it.

mod amount;
mod number;
mod text;
mod time;

pub use amount::{amount, amount_number, compact, compact_amount, rate, signed_percent, token_amount, trim_zeros, usd};
pub use number::{grouped, localized, number, to_fixed};
pub use text::{compare, copyable, escape_html, short_mint, symbol, symbols, truncate};
pub use time::{date, duration, short_date};

#[cfg(test)]
mod tests;
