//! Proof that an old game creation never landed.
//!
//! A missing signature or game account proves nothing: nodes prune their history, and games
//! get closed. This walks the finalized chain backwards from a block after the deadline to
//! the block whose hash the transaction used, and looks for the signature in each block. The
//! transaction could not land anywhere else. A second provider must agree on the first block.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use timba_runtime::solana::pool::{rpc_provider, SearchEndpoints};
use timba_runtime::solana::rpc::{RpcError, RpcErrorKind, NEWEST_TRANSACTION_VERSION};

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
            "commitment": "finalized", "maxSupportedTransactionVersion": NEWEST_TRANSACTION_VERSION,
            "rewards": false, "transactionDetails": "signatures",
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
        slot = saved.cursor.slot;
        block = primary.block(slot).await?;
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
        let SearchEndpoints { own, others, .. } = self.rpc.search_endpoints().await;
        let Some(other) = others.iter().find(|other| rpc_provider(other) != rpc_provider(&own)) else {
            return Absence::NotProven;
        };
        let mut progress: Option<Checkpoint> = checkpoint.and_then(|text| serde_json::from_str(text).ok());
        let saved = progress.clone();
        let primary = Source { wallet: self, endpoint: &own };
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

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::super::testing::{FakeChain, OTHER_RPC, OWN_RPC};
    use super::*;
    use timba_runtime::solana::pool::MAINNET_GENESIS_HASH;

    /// Written by `fixtures/wallet/generate.ts` with the TypeScript proof.
    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../fixtures/wallet/absence-proofs.json")).unwrap()
    }

    fn creation() -> ExpiredCreation {
        ExpiredCreation {
            signature: "creation".into(),
            blockhash: "hash-1000".into(),
            last_valid_block_height: 1_150,
            game_address: "game".into(),
        }
    }

    /// The recorded chain with this name.
    fn recorded(name: &str) -> Value {
        let fixture = fixture();
        let found = fixture["proofs"].as_array().unwrap().iter().find(|proof| proof["name"] == name);
        found.unwrap()["chain"].clone()
    }

    fn answer(state: &Value, endpoint: &str, method: &str, params: &Value) -> Value {
        let head = &state["head"];
        let blocks = state["blocks"].as_array().unwrap();
        let with_slot = |value: Value| json!({ "context": { "slot": head }, "value": value });
        match method {
            "getGenesisHash" => json!(MAINNET_GENESIS_HASH),
            "getSlot" => head.clone(),
            "getBlocks" => {
                let range = params[0].as_u64().unwrap()..=params[1].as_u64().unwrap();
                blocks.iter().map(|block| block[0].clone()).filter(|s| range.contains(&s.as_u64().unwrap())).collect()
            }
            "getBlock" => {
                let Some(index) = blocks.iter().position(|block| block[0] == params[0]) else { return Value::Null };
                let block = &blocks[index];
                let forked = endpoint == OTHER_RPC && state["fork"] == block[0];
                json!({
                    "blockhash": if forked { json!("fork") } else { block[1].clone() },
                    "previousBlockhash": index.checked_sub(1).map_or(json!("before"), |before| blocks[before][1].clone()),
                    "parentSlot": block[2], "blockHeight": block[3], "signatures": [block[4]],
                })
            }
            "isBlockhashValid" => with_slot(state["validBlockhash"].clone()),
            "getSignatureStatuses" => {
                with_slot(json!([state["status"].as_bool().unwrap().then_some(json!({ "slot": 1, "err": null }))]))
            }
            "getAccountInfo" => {
                with_slot(json!(state["account"].as_bool().unwrap().then_some(json!({ "data": ["", "base64"] }))))
            }
            _ => panic!("no answer for {method}"),
        }
    }

    /// A wallet whose RPCs serve a recorded chain.
    fn serve(state: Value) -> (FakeChain, Wallet) {
        let chain = FakeChain::default();
        chain.rpc.on(move |endpoint, method, params| Some(Ok(answer(&state, endpoint, method, params))));
        let wallet = chain.wallet();
        (chain, wallet)
    }

    /// Runs until the proof ends, and returns every checkpoint.
    async fn run(wallet: &Wallet) -> (Absence, Vec<String>) {
        let mut checkpoints: Vec<String> = Vec::new();
        loop {
            match wallet.prove_absent(&creation(), checkpoints.last().map(String::as_str)).await {
                Absence::Unfinished { checkpoint, retry_after } => {
                    assert_eq!(retry_after, CONTINUE_AFTER);
                    assert!(checkpoints.len() < 20, "the proof never ends");
                    checkpoints.push(checkpoint.unwrap());
                    tokio::time::sleep(retry_after).await;
                }
                absence => return (absence, checkpoints),
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn proofs_are_the_ones_of_the_typescript_bot() {
        let fixture = fixture();
        for proof in fixture["proofs"].as_array().unwrap() {
            let (_, wallet) = serve(proof["chain"].clone());
            let (absence, checkpoints) = run(&wallet).await;
            let proven = if proof["proven"].as_bool().unwrap() { Absence::Proven } else { Absence::NotProven };
            assert_eq!(absence, proven, "{}", proof["name"]);
            // A creation can start in one bot and end in the other, so the text must be equal.
            assert_eq!(json!(checkpoints), proof["checkpoints"], "{}", proof["name"]);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_checkpoint_that_does_not_fit_starts_again() {
        let (_, wallet) = serve(recorded("dropped, just past the deadline"));
        let Absence::Unfinished { checkpoint, .. } = wallet.prove_absent(&creation(), None).await else { panic!() };
        let first: Checkpoint = serde_json::from_str(&checkpoint.clone().unwrap()).unwrap();
        assert_eq!(first.checked_blocks, 20);
        let checked = |checkpoint: Checkpoint| {
            let (wallet, text) = (&wallet, serde_json::to_string(&checkpoint).unwrap());
            async move {
                match wallet.prove_absent(&creation(), Some(&text)).await {
                    Absence::Unfinished { checkpoint, .. } => {
                        serde_json::from_str::<Checkpoint>(&checkpoint.unwrap()).unwrap().checked_blocks
                    }
                    Absence::Proven => panic!("proven"),
                    Absence::NotProven => 0,
                }
            }
        };
        assert_eq!(checked(first.clone()).await, 40, "it goes on");
        let change = |change: &dyn Fn(&mut Checkpoint)| {
            let mut changed = first.clone();
            change(&mut changed);
            changed
        };
        for changed in [
            change(&|c| c.key.push('x')),
            change(&|c| c.genesis = "other".into()),
            change(&|c| c.checked_blocks += 1),
            change(&|c| c.cursor.slot = c.anchor.slot + 1),
            change(&|c| (c.anchor.height, c.cursor.height) = (1_150, 1_130)),
            change(&|c| (c.checked_blocks, c.cursor.height) = (256, c.anchor.height - 256)),
            change(&|c| (c.checked_blocks, c.cursor.height) = (2, u64::MAX)),
        ] {
            assert_eq!(checked(changed.clone()).await, 20, "{changed:?}");
        }
        assert_eq!(wallet.prove_absent(&creation(), Some("not json")).await, {
            Absence::Unfinished { checkpoint, retry_after: CONTINUE_AFTER }
        });
        // It fits, but the chain has other blocks there.
        for changed in [
            change(&|c| c.anchor.hash = "other".into()),
            change(&|c| c.cursor.hash = "other".into()),
            change(&|c| (c.anchor.height, c.checked_blocks) = (c.anchor.height + 1, c.checked_blocks + 1)),
            change(&|c| (c.cursor.height, c.checked_blocks) = (c.cursor.height + 1, c.checked_blocks - 1)),
        ] {
            assert_eq!(checked(changed.clone()).await, 0, "{changed:?}");
        }
    }

    /// A chain without missed slots, where block `i` has slot 10,000 + `i`. The blockhash of the
    /// transaction is in none of the blocks.
    fn with_blocks(first_height: u64, count: u64) -> Value {
        let mut state = recorded("dropped, just past the deadline");
        let block = |i: u64| json!([10_000 + i, format!("h{i}"), 9_999 + i, first_height + i, "x"]);
        state["blocks"] = (0..count).map(block).collect();
        state["head"] = json!(10_000 + count - 1);
        state
    }

    #[tokio::test(start_paused = true)]
    async fn a_block_and_its_parent_have_different_slots() {
        let (chain, wallet) = serve(with_blocks(760, 400));
        let reads = AtomicU32::new(0);
        chain.rpc.on(move |endpoint, method, params| {
            if (endpoint, method, &params[0]) != (OWN_RPC, "getBlock", &json!(10_398)) {
                return None;
            }
            // Two blocks that follow each other, both in slot 10,398.
            let block = |hash: &str, before: &str, parent: u64, height: u64| {
                json!({ "blockhash": hash, "previousBlockhash": before, "parentSlot": parent, "blockHeight": height, "signatures": [] })
            };
            Some(Ok(match reads.fetch_add(1, Ordering::Relaxed) {
                0 => block("h398", "h397", 10_398, 1_158),
                _ => block("h397", "h396", 10_396, 1_157),
            }))
        });
        assert_eq!(wallet.prove_absent(&creation(), None).await, Absence::NotProven);
    }

    #[tokio::test(start_paused = true)]
    async fn a_parent_has_the_hash_that_its_child_names() {
        let (chain, wallet) = serve(with_blocks(760, 400));
        chain.rpc.on(move |endpoint, method, params| {
            let is_parent = (endpoint, method, &params[0]) == (OWN_RPC, "getBlock", &json!(10_398));
            // A block of a fork, at the right height.
            is_parent.then(|| {
                Ok(json!({ "blockhash": "fork", "previousBlockhash": "h397", "parentSlot": 10_397, "blockHeight": 1_158, "signatures": [] }))
            })
        });
        assert_eq!(wallet.prove_absent(&creation(), None).await, Absence::NotProven);
    }

    #[tokio::test(start_paused = true)]
    async fn gives_up_after_256_blocks() {
        let (_, wallet) = serve(with_blocks(1_000, 161));
        let (absence, checkpoints) = run(&wallet).await;
        assert_eq!((absence, checkpoints.len()), (Absence::NotProven, 8), "the node has no older blocks");

        let (_, wallet) = serve(with_blocks(760, 400));
        let (absence, checkpoints) = run(&wallet).await;
        assert_eq!((absence, checkpoints.len()), (Absence::NotProven, 12));
        for (block, absence) in [(144, Absence::Proven), (143, Absence::NotProven)] {
            let mut state = with_blocks(760, 400);
            state["blocks"][block][1] = json!("hash-1000");
            assert_eq!(run(&serve(state).1).await.0, absence, "block 399 is the first one, so {block} is the last one");
        }
        assert!(checkpoints[11].ends_with("\"checkedBlocks\":240}"));
        // A run that was cut short can end exactly at the last block.
        let mut late: Checkpoint = serde_json::from_str(&checkpoints[11]).unwrap();
        late.checked_blocks = 236;
        late.cursor = Position { slot: 10_163, hash: "h163".into(), height: 923 };
        let late = serde_json::to_string(&late).unwrap();
        assert_eq!(wallet.prove_absent(&creation(), Some(&late)).await, Absence::NotProven);
    }

    #[tokio::test(start_paused = true)]
    async fn a_node_that_does_not_answer_gets_another_run() {
        let checkpoint = {
            let (_, wallet) = serve(recorded("dropped, just past the deadline"));
            run(&wallet).await.1.remove(0)
        };
        for (error, retry_after) in [
            (RpcError::timed_out(), Some(RETRY_AFTER_FAILURE)),
            (RpcError::http(502, "Bad Gateway", None), Some(RETRY_AFTER_FAILURE)),
            (RpcError::decode("odd"), Some(RETRY_AFTER_FAILURE)),
            (RpcError::json_rpc(-32603, "upstream timed out"), Some(RETRY_AFTER_FAILURE)),
            (RpcError::http(429, "Too Many Requests", Some(60_000)), Some(Duration::from_secs(60))),
            // The node says that it does not have the block, and that will not change.
            (RpcError::json_rpc(-32009, "Slot was skipped"), None),
        ] {
            let (chain, wallet) = serve(recorded("dropped, just past the deadline"));
            wallet.rpc.search_endpoints().await;
            chain.rpc.push("getBlock", Err(error.clone()));
            let absence = wallet.prove_absent(&creation(), Some(&checkpoint)).await;
            let expected = retry_after.map_or(Absence::NotProven, |retry_after| Absence::Unfinished {
                checkpoint: Some(checkpoint.clone()),
                retry_after,
            });
            assert_eq!(absence, expected, "{error}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_run_has_a_time_limit() {
        let (chain, wallet) = serve(recorded("dropped, just past the deadline"));
        wallet.rpc.search_endpoints().await;
        chain.rpc.delay(OWN_RPC, Duration::from_secs(7));
        let started = tokio::time::Instant::now();
        let Absence::Unfinished { checkpoint, retry_after } = wallet.prove_absent(&creation(), None).await else {
            panic!("finished")
        };
        assert_eq!((started.elapsed(), retry_after), (LIMIT, RETRY_AFTER_FAILURE));
        assert_eq!(checkpoint, None, "it did not reach the first parent");
    }

    #[tokio::test(start_paused = true)]
    async fn needs_two_providers_on_one_chain() {
        let (_, wallet) = serve(recorded("dropped, just past the deadline"));
        assert!(matches!(wallet.prove_absent(&creation(), None).await, Absence::Unfinished { .. }));
        // The public RPC serves another cluster.
        let (chain, wallet) = serve(recorded("dropped, just past the deadline"));
        chain.rpc.on(|_, method, _| (method == "getGenesisHash").then(|| Ok(json!("devnet"))));
        assert_eq!(wallet.prove_absent(&creation(), None).await, Absence::NotProven);
        // Two RPCs of the bot serve different clusters.
        let state = recorded("dropped, just past the deadline");
        let chain = FakeChain::default();
        chain.rpc.on(move |endpoint, method, params| Some(Ok(answer(&state, endpoint, method, params))));
        chain.rpc.on(|endpoint, method, _| {
            (endpoint == "https://b.example" && method == "getGenesisHash").then(|| Ok(json!("devnet")))
        });
        let wallet = chain.wallet_on(&[OWN_RPC, "https://b.example"]);
        assert_eq!(wallet.prove_absent(&creation(), None).await, Absence::NotProven);
        assert!(chain.rpc.calls_for("getBlock").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn odd_answers_prove_nothing() {
        let state = recorded("dropped, long ago");
        let head = state["head"].as_u64().unwrap();
        // The slots of the chain and one more. The search itself never looks at the last one.
        let slots_and = |last: u64| {
            let slots = state["blocks"].as_array().unwrap().iter().map(|block| block[0].as_u64().unwrap());
            json!(slots.chain([last]).collect::<Vec<u64>>())
        };
        for (endpoint, method, result) in [
            (OWN_RPC, "getSlot", json!("x")),
            (OWN_RPC, "getBlock", json!({ "blockhash": "x" })),
            (OWN_RPC, "getBlocks", json!([])),
            (OWN_RPC, "getBlocks", json!("x")),
            (OWN_RPC, "getBlocks", slots_and(head)),
            (OWN_RPC, "getBlocks", slots_and(head + 1)),
            (OTHER_RPC, "getBlock", Value::Null),
            (OWN_RPC, "getGenesisHash", json!(5)),
            (OWN_RPC, "isBlockhashValid", json!({ "context": { "slot": 1 }, "value": false })),
            (OTHER_RPC, "isBlockhashValid", json!({ "context": { "slot": head }, "value": null })),
            (OTHER_RPC, "getSignatureStatuses", json!({ "value": [] })),
            (OTHER_RPC, "getSignatureStatuses", json!({ "value": [{ "slot": 5 }] })),
            (OTHER_RPC, "getAccountInfo", json!({ "context": { "slot": head } })),
            (OTHER_RPC, "getAccountInfo", json!({ "context": { "slot": 1 }, "value": null })),
        ] {
            let (chain, wallet) = serve(recorded("dropped, long ago"));
            wallet.rpc.search_endpoints().await;
            let answer = result.clone();
            chain.rpc.on(move |asked, called, _| (asked == endpoint && called == method).then(|| Ok(answer.clone())));
            assert_eq!(wallet.prove_absent(&creation(), None).await, Absence::NotProven, "{method} {result}");
        }
    }
}
