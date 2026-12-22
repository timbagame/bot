//! How much SOL to keep for fees, from the fees that the network charges now.

use std::time::Duration;

use timba_protocol::Address;
use timba_runtime::env::{js_trim, read_env};
use timba_runtime::solana::instructions::transfer_sol_instruction;
use timba_runtime::solana::message::MessageV0;
use timba_runtime::solana::rpc::RpcError;
use timba_runtime::warn;

use super::Wallet;

/// A fee estimate needs a payer, and this address is on no wallet.
const PLACEHOLDER: Address = Address::from_static("11111111111111111111111111111112");
const MICRO_LAMPORTS: f64 = 1_000_000.0;
/// Near the high end of recent fees, without the worst one.
const PERCENTILE: f64 = 0.9;
/// Keeps a short spike from filling the whole reserve.
const MAX_PRIORITY_LAMPORTS: u64 = 500_000;

/// Lamports to keep for each kind of work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FeeBudget {
    pub single_transaction: u64,
    /// For wrapping SOL before something else.
    pub wrap: u64,
    /// For the swap that buys the stake of a game.
    pub swap: u64,
    /// For joining a game and everything that follows from it.
    pub game: u64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Reserve {
    multiplier: f64,
    extra: f64,
    min: f64,
}

impl Reserve {
    fn over(&self, base: f64, more: f64) -> f64 {
        (base * self.multiplier + self.extra + more).ceil().max(self.min)
    }
}

/// How budgets follow from the network fee. The `FEE_*` environment variables change it.
#[derive(Debug, Clone, PartialEq)]
pub struct FeePolicy {
    cache_life: Duration,
    fallback_fee: f64,
    single: Reserve,
    wrap: Reserve,
    swap: Reserve,
    game: Reserve,
    compute_units: f64,
}

impl Default for FeePolicy {
    fn default() -> Self {
        Self::read(|_| None)
    }
}

impl FeePolicy {
    pub fn from_env() -> Self {
        Self::read(read_env)
    }

    fn read(env: impl Fn(&str) -> Option<String>) -> Self {
        let number = |name: &str, default: f64| {
            let Some(text) = env(name) else { return default };
            match js_trim(&text).parse::<f64>() {
                Ok(value) if value.is_finite() && value >= 0.0 => value,
                _ => {
                    warn!("[FeeBudget] {name} must be a number that is not negative, using {default}.");
                    default
                }
            }
        };
        let fallback_fee = number("FEE_FALLBACK_SINGLE_TX_LAMPORTS", 10_000.0);
        Self {
            cache_life: Duration::from_millis(number("FEE_CACHE_TTL_MS", 30_000.0).max(1.0) as u64),
            fallback_fee,
            single: Reserve {
                multiplier: number("FEE_SINGLE_TX_MULTIPLIER", 2.0),
                extra: number("FEE_SINGLE_TX_EXTRA_LAMPORTS", 20_000.0),
                min: fallback_fee,
            },
            wrap: Reserve {
                multiplier: number("FEE_WRAP_BUFFER_MULTIPLIER", 1.0),
                extra: number("FEE_WRAP_BUFFER_EXTRA_LAMPORTS", 25_000.0),
                min: number("FEE_WRAP_BUFFER_MIN_LAMPORTS", 25_000.0),
            },
            swap: Reserve {
                multiplier: number("FEE_JIT_BUFFER_MULTIPLIER", 1.5),
                extra: number("FEE_JIT_BUFFER_EXTRA_LAMPORTS", 120_000.0),
                min: number("FEE_JIT_BUFFER_MIN_LAMPORTS", 200_000.0),
            },
            game: Reserve {
                multiplier: number("FEE_GAME_BUFFER_MULTIPLIER", 3.0),
                extra: number("FEE_GAME_BUFFER_EXTRA_LAMPORTS", 220_000.0),
                min: number("FEE_GAME_BUFFER_MIN_LAMPORTS", 400_000.0),
            },
            compute_units: number("FEE_COMPUTE_UNIT_LIMIT", 200_000.0),
        }
    }

    /// The budget when the network charges `base_fee` plus `priority_fee` lamports. Without a
    /// base fee it uses the fallback.
    fn budget(&self, base_fee: Option<u64>, priority_fee: u64) -> FeeBudget {
        let base = base_fee.filter(|fee| *fee > 0).map_or(self.fallback_fee, |fee| fee as f64);
        let single = self.single.over(base, priority_fee as f64);
        let wrap = self.wrap.over(single, 0.0);
        FeeBudget {
            single_transaction: single as u64,
            wrap: wrap as u64,
            swap: self.swap.over(single, 0.0) as u64,
            game: self.game.over(single, wrap) as u64,
        }
    }

    /// The priority fee in lamports that would have been enough for most recent blocks.
    fn priority_fee(&self, mut samples: Vec<u64>) -> u64 {
        samples.retain(|price| *price > 0);
        samples.sort_unstable();
        let position = ((samples.len() as f64 * PERCENTILE).ceil() as usize).saturating_sub(1);
        // With more than two samples the highest one is left out.
        let position = if samples.len() > 2 { position.min(samples.len() - 2) } else { position };
        let Some(price) = samples.get(position) else { return 0 };
        ((*price as f64 / MICRO_LAMPORTS * self.compute_units).ceil() as u64).min(MAX_PRIORITY_LAMPORTS)
    }
}

impl Wallet {
    /// How much SOL to keep for fees, at most 30 seconds old. RPC failures give defaults.
    pub async fn fee_budget(&self) -> FeeBudget {
        if let Some(budget) = self.fees.get(&()) {
            return budget;
        }
        let policy = &self.settings.fees;
        let (base, samples) = tokio::join!(self.base_fee(), self.rpc.get_recent_prioritization_fees());
        let base = base.unwrap_or_else(|error| {
            warn!("Failed to estimate transaction fee: {error}");
            None
        });
        let samples = samples.unwrap_or_else(|error| {
            warn!("Failed to estimate priority fee: {error}");
            Vec::new()
        });
        let budget = policy.budget(base, policy.priority_fee(samples));
        self.fees.put((), budget, policy.cache_life);
        budget
    }

    /// The last budget, or the default one before the first. For texts and buttons that cannot
    /// wait for the RPC.
    pub fn last_fee_budget(&self) -> FeeBudget {
        self.fees.stale(&()).unwrap_or_else(|| self.settings.fees.budget(None, 0))
    }

    async fn base_fee(&self) -> Result<Option<u64>, RpcError> {
        let lifetime = self.rpc.get_latest_blockhash().await?;
        let transfer = transfer_sol_instruction(&PLACEHOLDER, &PLACEHOLDER, 1);
        let message = MessageV0::compile(&PLACEHOLDER, &lifetime.blockhash, &[transfer], &[]);
        let message = message.map_err(|error| RpcError::decode(error.to_string()))?;
        self.rpc.get_fee_for_message(&message.encode()).await
    }
}
