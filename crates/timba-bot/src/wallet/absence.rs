//! Proof that an old game creation never landed.
//!
//! A missing signature or game account proves nothing: nodes prune their history, and games
//! get closed. This walks the finalized chain backwards from a block after the deadline to
//! the block whose hash the transaction used, and looks for the signature in each block. The
//! transaction could not land anywhere else. A second provider must agree on the first block.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use timba_runtime::solana::pool::rpc_provider;
use timba_runtime::solana::rpc::{RpcError, RpcErrorKind};

use super::Wallet;

const LIMIT: Duration = Duration::from_secs(45);
const REQUEST_LIMIT: Duration = Duration::from_secs(8);
const RETRY_AFTER_FAILURE: Duration = Duration::from_secs(5);
const CONTINUE_AFTER: Duration = Duration::from_secs(3);
/// Blocks per run, so that one proof does not use up the RPC quota.
const BLOCKS_PER_RUN: u64 = 20;
/// A blockhash is valid for 150 blocks. More blocks than this prove nothing.
const MAX_BLOCKS: u64 = 256;
/// With more blocks than this after the deadline, a search finds a closer one to start from.
const NEAR_BLOCKS: u64 = 64;
/// Nodes refuse longer ranges.
const MAX_SLOT_RANGE: u64 = 50_000;

/// A game creation whose blockhash is no longer valid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpiredCreation {
    pub signature: String,
    pub blockhash: String,
    pub last_valid_block_height: u64,
    pub game_address: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Absence {
    /// It never landed and it never will. A new creation cannot charge twice.
    Proven,
    /// It landed, or the RPCs cannot tell. Keep the creation reserved.
    NotProven,
    /// The proof needs another run. Save the checkpoint and give it to that run.
    Unfinished { checkpoint: Option<String>, retry_after: Duration },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Position {
    slot: u64,
    hash: String,
    height: u64,
}

/// The TypeScript bot stores the same JSON in the same column.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Checkpoint {
    key: String,
    genesis: String,
    anchor: Position,
    cursor: Position,
    checked_blocks: u64,
}

impl Checkpoint {
    fn is_usable(&self, key: &str, genesis: &str, creation: &ExpiredCreation) -> bool {
        self.key == key
            && self.genesis == genesis
            && self.checked_blocks < MAX_BLOCKS
            && self.cursor.slot <= self.anchor.slot
            && self.anchor.height > creation.last_valid_block_height
            && self.cursor.height.checked_add(self.checked_blocks) == Some(self.anchor.height)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Block {
    blockhash: String,
    previous_blockhash: String,
    parent_slot: u64,
    block_height: u64,
    signatures: Vec<String>,
}

impl Block {
    fn position(&self, slot: u64) -> Position {
        Position { slot, hash: self.blockhash.clone(), height: self.block_height }
    }

    fn is_at(&self, position: &Position) -> bool {
        self.blockhash == position.hash && self.block_height == position.height
    }
}

/// Why a run ended before it had the proof.
enum Stop {
    NotProven,
    Retry(Duration),
}

fn ensure(holds: bool) -> Result<(), Stop> {
    holds.then_some(()).ok_or(Stop::NotProven)
}

/// One RPC in the background lane, so that a proof never slows down a user.
struct Source<'a> {
    wallet: &'a Wallet,
    endpoint: &'a str,
}

impl Source<'_> {
    async fn call(&self, method: &str, params: Value) -> Result<Value, Stop> {
        let rpc = &self.wallet.rpc;
        let answer = rpc.background_request_on(self.endpoint, method, params, REQUEST_LIMIT).await;
        answer.map_err(|error: RpcError| {
            if error.is_rate_limit() {
                Stop::Retry(rpc.cooldown(self.endpoint).unwrap_or(RETRY_AFTER_FAILURE))
            } else if error.kind != RpcErrorKind::JsonRpc || error.is_retryable() {
                Stop::Retry(RETRY_AFTER_FAILURE)
            } else {
                Stop::NotProven
            }
        })
    }

    /// The block in a slot. A node without the block cannot take part in the proof.
    async fn block(&self, slot: u64) -> Result<Block, Stop> {
        let config = json!({
            "commitment": "finalized", "maxSupportedTransactionVersion": 0, "rewards": false,
            "transactionDetails": "signatures",
        });
        let block = self.call("getBlock", json!([slot, config])).await?;
        serde_json::from_value(block).map_err(|_| Stop::NotProven)
    }

    async fn genesis(&self) -> Result<String, Stop> {
        let hash = self.call("getGenesisHash", json!([])).await?;
        hash.as_str().map(str::to_string).ok_or(Stop::NotProven)
    }

    /// Checks at `slot` or later that the blockhash is no longer valid, and that neither the
    /// signature nor the game account exists.
    async fn agrees(&self, creation: &ExpiredCreation, slot: u64) -> Result<(), Stop> {
        let at_slot = |answer: &Value| answer["context"]["slot"].as_u64().is_some_and(|answered| answered >= slot);
        let config = json!({ "commitment": "finalized", "minContextSlot": slot });
        let validity = self.call("isBlockhashValid", json!([creation.blockhash, config])).await?;
        ensure(validity["value"] == json!(false) && at_slot(&validity))?;
        let history = json!([[creation.signature], { "searchTransactionHistory": true }]);
        let status = self.call("getSignatureStatuses", history).await?;
        ensure(status["value"] == json!([null]))?;
        let config = json!({ "commitment": "finalized", "encoding": "base64", "minContextSlot": slot });
        let account = self.call("getAccountInfo", json!([creation.game_address, config])).await?;
        ensure(account.get("value") == Some(&Value::Null) && at_slot(&account))
    }
}

/// The slot and block closest after the deadline that the search finds.
async fn find_anchor(source: &Source<'_>, last_valid_block_height: u64) -> Result<(u64, Block), Stop> {
    let slot = source.call("getSlot", json!([{ "commitment": "finalized" }])).await?;
    let slot = slot.as_u64().ok_or(Stop::NotProven)?;
    let newest = source.block(slot).await?;
    ensure(newest.block_height > last_valid_block_height)?;
    let distance = newest.block_height - last_valid_block_height;
    if distance <= NEAR_BLOCKS {
        return Ok((slot, newest));
    }
    let range = MAX_SLOT_RANGE.min(distance.saturating_add(MAX_BLOCKS).saturating_mul(2));
    let config = json!({ "commitment": "finalized" });
    let slots = source.call("getBlocks", json!([slot.saturating_sub(range), slot, config])).await?;
    let slots: Vec<u64> = serde_json::from_value(slots).map_err(|_| Stop::NotProven)?;
    let ordered = slots.iter().zip(slots.iter().skip(1)).all(|(before, after)| before < after);
    ensure(ordered && slots.last().is_some_and(|last| *last <= slot))?;
    let mut left = slots.as_slice();
    let mut found = None;
    while let Some(middle) = left.get(left.len() / 2).copied() {
        let block = source.block(middle).await?;
        let (before, after) = left.split_at(left.len() / 2);
        if block.block_height > last_valid_block_height {
            found = Some((middle, block));
            left = before;
        } else {
            left = after.get(1..).unwrap_or_default();
        }
    }
    found.ok_or(Stop::NotProven)
}

/// `Ok` when the transaction is absent. `checkpoint` holds the progress after every step.
async fn walk(
    creation: &ExpiredCreation,
    primary: &Source<'_>,
    witness: &Source<'_>,
    checkpoint: &mut Option<Checkpoint>,
) -> Result<(), Stop> {
    let genesis = primary.genesis().await?;
    ensure(genesis == witness.genesis().await?)?;
    let ExpiredCreation { signature, blockhash, last_valid_block_height, game_address } = creation;
    let key = format!("{game_address}:{signature}:{blockhash}:{last_valid_block_height}");
    let saved = checkpoint.take().filter(|saved| saved.is_usable(&key, &genesis, creation));

    let (anchor_slot, mut block) = match &saved {
        Some(saved) => {
            let block = primary.block(saved.anchor.slot).await?;
            ensure(block.is_at(&saved.anchor))?;
            (saved.anchor.slot, block)
        }
        None => find_anchor(primary, *last_valid_block_height).await?,
    };
    let anchor = block.position(anchor_slot);
    ensure(witness.block(anchor_slot).await?.is_at(&anchor))?;
    primary.agrees(creation, anchor_slot).await?;
    witness.agrees(creation, anchor_slot).await?;

    let (mut slot, mut checked) = (anchor_slot, 0);
    if let Some(saved) = saved {
        if saved.cursor.slot != slot {
            slot = saved.cursor.slot;
            block = primary.block(slot).await?;
        }
        ensure(block.is_at(&saved.cursor))?;
        checked = saved.checked_blocks;
        *checkpoint = Some(saved);
    }
    let pause_at = checked + BLOCKS_PER_RUN;
    while checked < MAX_BLOCKS {
        ensure(!block.signatures.contains(signature))?;
        if block.blockhash == *blockhash {
            return Ok(());
        }
        ensure(block.parent_slot < slot)?;
        let parent = primary.block(block.parent_slot).await?;
        let follows = block.block_height.checked_sub(1) == Some(parent.block_height);
        ensure(parent.blockhash == block.previous_blockhash && follows)?;
        slot = block.parent_slot;
        block = parent;
        checked += 1;
        *checkpoint = Some(Checkpoint {
            key: key.clone(),
            genesis: genesis.clone(),
            anchor: anchor.clone(),
            cursor: block.position(slot),
            checked_blocks: checked,
        });
        if checked == pause_at && checked < MAX_BLOCKS {
            return Err(Stop::Retry(CONTINUE_AFTER));
        }
    }
    Err(Stop::NotProven)
}

impl Wallet {
    /// Tries to prove that a game creation never landed. One run reads at most 20 blocks in
    /// 45 seconds, so a proof takes several. `checkpoint` is what the last run returned.
    pub async fn prove_absent(&self, creation: &ExpiredCreation, checkpoint: Option<&str>) -> Absence {
        let endpoints = self.rpc.search_endpoints().await.endpoints;
        let Some((own, others)) = endpoints.split_first() else { return Absence::NotProven };
        let Some(other) = others.iter().find(|other| rpc_provider(other) != rpc_provider(own)) else {
            return Absence::NotProven;
        };
        let mut progress: Option<Checkpoint> = checkpoint.and_then(|text| serde_json::from_str(text).ok());
        let saved = progress.clone();
        let primary = Source { wallet: self, endpoint: own };
        let witness = Source { wallet: self, endpoint: other };
        // Only reads, so the limit may drop them.
        let walk = walk(creation, &primary, &witness, &mut progress);
        let stop = match tokio::time::timeout(LIMIT, walk).await {
            Ok(Ok(())) => return Absence::Proven,
            Ok(Err(stop)) => stop,
            Err(_) => Stop::Retry(RETRY_AFTER_FAILURE),
        };
        match stop {
            Stop::NotProven => Absence::NotProven,
            Stop::Retry(retry_after) => {
                // A run that stopped before the first block keeps the old progress.
                let checkpoint = progress.or(saved).and_then(|progress| serde_json::to_string(&progress).ok());
                Absence::Unfinished { checkpoint, retry_after }
            }
        }
    }
}
