//! The tokens that the bot trusts by itself. Their tickers always mean these mints.

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::Address;

pub const USDC_MINT: Address = Address::from_static("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
pub const USDT_MINT: Address = Address::from_static("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");

pub struct Listed {
    pub mint: Address,
    pub ticker: &'static str,
    pub decimals: u8,
    /// Games take it even when the contract has no list of tokens.
    pub games: bool,
}

const fn listed(ticker: &'static str, mint: &str, decimals: u8, games: bool) -> Listed {
    Listed { mint: Address::from_static(mint), ticker, decimals, games }
}

impl Listed {
    /// The default token of the bot can take these tickers, for example TIMBA on a test network.
    pub fn gives_way(&self) -> bool {
        matches!(self.ticker, "TIMBA" | "BONK")
    }
}

pub const LISTED: &[Listed] = &[
    listed("TIMBA", "F3A1baCgv4TF79TSjdMTvpMDtNv8DJvHZwNc9DG8pump", 6, true),
    Listed { mint: WRAPPED_SOL_MINT, ticker: "WSOL", decimals: 9, games: true },
    Listed { mint: USDC_MINT, ticker: "USDC", decimals: 6, games: true },
    Listed { mint: USDT_MINT, ticker: "USDT", decimals: 6, games: true },
    listed("MAGAIBA", "A6rSPi9JmJgVkW6BatsA6MjFYLseizPM2Fnt92coFjf4", 8, true),
    listed("WBTC", "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", 8, false),
    listed("ETH", "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", 8, false),
    listed("BONK", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", 5, false),
];

/// The program that runs the swaps of Jupiter.
pub const JUPITER_PROGRAM: Address = Address::from_static("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
/// The programs of the other routers that Jupiter asks, DFlow and OKX.
pub const ROUTER_PROGRAMS: [Address; 2] = [
    Address::from_static("DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH"),
    Address::from_static("proVF4pMXVaYqmy4NjniPh4pqKNfMmsihgd4wdkCX3u"),
];
/// The program that keeps the fees of the swaps until the bot claims them.
pub const REFERRAL_PROGRAM: Address = Address::from_static("REFER4ZgmyYx9c6He5XfaTMiGfdLwRnkV4RPp9t9iF3");
/// The account that Jupiter credits with the bot's part of the swap fees.
pub const REFERRAL_ACCOUNT: Address = Address::from_static("GPBNTRmo26MRoaLSvRXwhWaQZhYjwVWgEkgwRZVU6x9U");
/// The wrapped SOL account of [`REFERRAL_ACCOUNT`].
pub const REFERRAL_WSOL_ACCOUNT: Address = Address::from_static("3Zakc3mEdWa6v4Sd5ywDJgUrcz5VK7FrdnHnV4DT1hbQ");

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn every_ticker_means_one_mint() {
        assert_eq!(LISTED.iter().map(|listed| listed.ticker).collect::<HashSet<_>>().len(), LISTED.len());
        assert_eq!(LISTED.iter().map(|listed| listed.mint).collect::<HashSet<_>>().len(), LISTED.len());
        let bonk = listed("BONK", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", 5, false);
        let found = LISTED.iter().find(|listed| listed.ticker == bonk.ticker).unwrap();
        assert_eq!((found.mint, found.decimals, found.games), (bonk.mint, 5, false));
    }
}
