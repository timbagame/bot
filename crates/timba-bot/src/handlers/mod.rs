//! What the bot does for each command, button and reply. The router calls these functions; see
//! [`crate::router`] for when.
//!
//! Each module keeps its own `State` in [`crate::App`]. Other modules call its functions and never
//! read its state.

pub mod evm;
pub mod games;
pub mod help;
pub mod services;
pub mod swaps;
pub mod tips;
pub mod wallet;

mod members;
mod own_list;
