//! An in-memory Solana chain. It runs the programs the bot uses, and nothing else.

pub mod describe;
pub mod ledger;
pub mod message;
pub mod programs;
pub mod rpc;
pub mod timba;
pub mod token;

#[cfg(test)]
mod tests;
