//! Jupiter's swap API. The transactions run on the fake chain against endless liquidity.

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use timba_protocol::address::{find_associated_token_address, TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};
use timba_protocol::plans::{
    create_associated_token_account_idempotent_instruction, create_sync_native_instruction, transfer_sol_instruction,
};
use timba_protocol::transaction::{LegacyMessage, Transaction};
use timba_protocol::{AccountMeta, Address, Instruction};

use super::{solana, Reply};
use crate::chain::message::ParsedTransaction;
use crate::chain::programs::{EXCHANGE_PROGRAM_ID, EXCHANGE_SWAP};
use crate::sync::lock;
use crate::world::World;

/// What Jupiter takes when no referral fee is asked for.
const DEFAULT_FEE_BPS: u64 = 10;
const SLIPPAGE_BPS: u16 = 50;

struct Quote {
    input: Address,
    output: Address,
    amount_in: u64,
    amount_out: u64,
    fee_bps: u64,
    fee_mint: Address,
    usd: f64,
}

type Query = IndexMap<String, String>;

fn address(query: &Query, name: &str) -> Result<Option<Address>> {
    query.get(name).map(|text| Address::parse(text).with_context(|| format!("bad {name}"))).transpose()
}

fn quote(world: &World, query: &Query, fee_name: &str) -> Result<Quote> {
    let input = address(query, "inputMint")?.context("missing inputMint")?;
    let output = address(query, "outputMint")?.context("missing outputMint")?;
    let amount_in: u64 = query.get("amount").context("missing amount")?.parse().context("bad amount")?;
    let fee_bps = query.get(fee_name).map_or(Ok(DEFAULT_FEE_BPS), |text| text.parse()).context("bad fee")?;
    let market = lock(&world.market);
    let side = |mint: &Address| {
        let listing = market.by_mint(mint).filter(|listing| listing.listed)?;
        Some((listing.price?, 10f64.powi(i32::from(listing.decimals))))
    };
    let (Some((price_in, scale_in)), Some((price_out, scale_out))) = (side(&input), side(&output)) else {
        bail!("Failed to get quotes");
    };
    let usd = amount_in as f64 / scale_in * price_in;
    let amount_out = (usd / price_out * scale_out * (10_000 - fee_bps.min(10_000)) as f64 / 10_000.0) as u64;
    if amount_out == 0 {
        bail!("Failed to get quotes");
    }
    Ok(Quote { input, output, amount_in, amount_out, fee_bps, fee_mint: input, usd })
}

struct Legs {
    setup: Vec<Instruction>,
    swap: Instruction,
    cleanup: Option<Instruction>,
}

fn legs(world: &World, quote: &Quote, taker: &Address, payer: &Address) -> Result<Legs> {
    let program = |mint: &Address| {
        lock(&world.chain).ledger.accounts.get(mint).map(|account| account.owner).context("unknown mint")
    };
    let account = |mint: &Address| Ok::<_, anyhow::Error>(find_associated_token_address(taker, mint, &program(mint)?));
    let (from, to) = (account(&quote.input)?, account(&quote.output)?);
    let mut setup = Vec::new();
    if quote.input == WRAPPED_SOL_MINT {
        setup.push(create_associated_token_account_idempotent_instruction(
            payer,
            &from,
            taker,
            &quote.input,
            &TOKEN_PROGRAM_ID,
        ));
        setup.push(transfer_sol_instruction(taker, &from, quote.amount_in));
        setup.push(create_sync_native_instruction(&from));
    }
    setup.push(create_associated_token_account_idempotent_instruction(
        payer,
        &to,
        taker,
        &quote.output,
        &program(&quote.output)?,
    ));
    let mut data = EXCHANGE_SWAP.to_vec();
    data.extend_from_slice(&quote.amount_in.to_le_bytes());
    data.extend_from_slice(&quote.amount_out.to_le_bytes());
    data.extend_from_slice(&SLIPPAGE_BPS.to_le_bytes());
    // Two fees and an empty route.
    data.extend_from_slice(&[0; 8]);
    let mut accounts =
        vec![AccountMeta::readonly_signer(*taker), AccountMeta::writable(from), AccountMeta::writable(to)];
    // The program itself in the last place means that nobody else gets the output.
    let others = [quote.input, quote.output, program(&quote.input)?, program(&quote.output)?, EXCHANGE_PROGRAM_ID];
    accounts.extend(others.map(AccountMeta::readonly));
    let swap = Instruction { program_id: EXCHANGE_PROGRAM_ID, accounts, data };
    // Wrapped SOL goes back to plain SOL on both sides.
    let wrapped =
        if quote.input == WRAPPED_SOL_MINT { Some(from) } else { (quote.output == WRAPPED_SOL_MINT).then_some(to) };
    let cleanup = wrapped.map(|account| Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::writable(account),
            AccountMeta::writable(*taker),
            AccountMeta::readonly_signer(*taker),
        ],
        data: vec![9],
    });
    Ok(Legs { setup, swap, cleanup })
}

fn quote_json(quote: &Quote) -> Map<String, Value> {
    let least = quote.amount_out * (10_000 - u64::from(SLIPPAGE_BPS)) / 10_000;
    let mut out = Map::new();
    let route = json!([{
        "swapInfo": {
            "ammKey": EXCHANGE_PROGRAM_ID.to_base58(), "label": "Parity Pool",
            "inputMint": quote.input.to_base58(), "outputMint": quote.output.to_base58(),
            "inAmount": quote.amount_in.to_string(), "outAmount": quote.amount_out.to_string(),
        },
        "percent": 100, "bps": 10_000,
    }]);
    for (name, value) in [
        ("inputMint", json!(quote.input.to_base58())),
        ("outputMint", json!(quote.output.to_base58())),
        ("inAmount", json!(quote.amount_in.to_string())),
        ("outAmount", json!(quote.amount_out.to_string())),
        ("otherAmountThreshold", json!(least.to_string())),
        ("swapMode", json!("ExactIn")),
        ("slippageBps", json!(SLIPPAGE_BPS)),
        ("routePlan", route),
    ] {
        out.insert(name.into(), value);
    }
    out
}

fn order(world: &World, query: &Query) -> Result<Value> {
    let quote = quote(world, query, "referralFee")?;
    let mut out = quote_json(&quote);
    let fee = quote.amount_in * quote.fee_bps / 10_000;
    for (name, value) in [
        ("mode", json!("ultra")),
        ("priceImpactPct", json!("0.01")),
        ("priceImpact", json!(0.01)),
        ("feeMint", json!(quote.fee_mint.to_base58())),
        ("feeBps", json!(quote.fee_bps)),
        ("platformFee", json!({ "amount": fee.to_string(), "feeBps": quote.fee_bps })),
        ("inUsdValue", json!(quote.usd)),
        ("outUsdValue", json!(quote.usd)),
        ("router", json!("iris")),
        ("gasless", json!(query.contains_key("payer"))),
        ("signatureFeeLamports", json!(5_000)),
        ("prioritizationFeeLamports", json!(0)),
        ("rentFeeLamports", json!(0)),
        ("requestId", json!(world.next_id("swap-request"))),
        ("totalTime", json!(100)),
        ("transaction", Value::Null),
    ] {
        out.insert(name.into(), value);
    }
    let Some(taker) = address(query, "taker")? else { return Ok(Value::Object(out)) };
    let payer = address(query, "payer")?.unwrap_or(taker);
    let legs = legs(world, &quote, &taker, &payer)?;
    let instructions: Vec<Instruction> = legs.setup.into_iter().chain([legs.swap]).chain(legs.cleanup).collect();
    let now_ms = world.clock.now_ms();
    let (blockhash, _) = lock(&world.chain).ledger.latest_blockhash(now_ms);
    let message = LegacyMessage::compile(&payer, &Address(blockhash), &instructions)?;
    let transaction = Transaction::from_message(&message);
    let parsed = ParsedTransaction::parse(&transaction.encode())?;
    let (execution, _) = lock(&world.chain).ledger.execute(&parsed, now_ms)?;
    if execution.error.is_some() {
        // Jupiter still sends the quote, with the reason why there is no transaction.
        out.insert("errorCode".into(), json!(1));
        out.insert("errorMessage".into(), json!("Insufficient funds"));
    } else {
        out.insert("transaction".into(), json!(solana::encode(&transaction)));
    }
    Ok(Value::Object(out))
}

fn instruction_json(instruction: &Instruction) -> Value {
    let accounts: Vec<Value> = instruction
        .accounts
        .iter()
        .map(|meta| json!({ "pubkey": meta.address.to_base58(), "isSigner": meta.signer, "isWritable": meta.writable }))
        .collect();
    json!({
        "programId": instruction.program_id.to_base58(), "accounts": accounts, "data": STANDARD.encode(&instruction.data),
    })
}

fn build(world: &World, query: &Query) -> Result<Value> {
    let quote = quote(world, query, "platformFeeBps")?;
    let taker = address(query, "taker")?.context("missing taker")?;
    let payer = address(query, "payer")?.unwrap_or(taker);
    let legs = legs(world, &quote, &taker, &payer)?;
    let (blockhash, last_valid) = lock(&world.chain).ledger.latest_blockhash(world.clock.now_ms());
    let mut out = quote_json(&quote);
    for (name, value) in [
        ("computeBudgetInstructions", json!([])),
        ("setupInstructions", legs.setup.iter().map(instruction_json).collect()),
        ("swapInstruction", instruction_json(&legs.swap)),
        ("cleanupInstruction", legs.cleanup.as_ref().map(instruction_json).unwrap_or_default()),
        ("otherInstructions", json!([])),
        ("tipInstruction", Value::Null),
        ("addressesByLookupTableAddress", Value::Null),
        ("blockhashWithMetadata", json!({ "blockhash": blockhash, "lastValidBlockHeight": last_valid })),
    ] {
        out.insert(name.into(), value);
    }
    Ok(Value::Object(out))
}

fn execute(world: &World, body: &Value) -> Result<Value> {
    let text = body.get("signedTransaction").and_then(Value::as_str).context("missing signedTransaction")?;
    let transaction = ParsedTransaction::from_base64(text)?;
    let failed = |code: i64, text: &str| json!({ "status": "Failed", "error": text, "code": code, "signature": transaction.id(), "slot": "1" });
    let signature = match solana::submit(world, &transaction, false, "jupiter") {
        Ok(signature) => signature,
        Err(error) => return Ok(failed(-1000, &error.message)),
    };
    let chain = lock(&world.chain);
    let landed = chain.ledger.transactions.get(&signature);
    Ok(match landed.and_then(|landed| landed.execution.error.as_ref()) {
        Some(error) => failed(1, &error.text()),
        None => json!({ "status": "Success", "signature": signature, "code": 0, "slot": "1" }),
    })
}

pub fn answer(world: &World, method: &str, path: &str, query: &Query, body: &Value) -> Option<Reply> {
    let result = match (method, path) {
        ("GET", "/swap/v2/order") => order(world, query),
        ("GET", "/swap/v2/build") => build(world, query),
        ("POST", "/swap/v2/execute") => execute(world, body),
        _ => return None,
    };
    Some(match result {
        Ok(value) => Reply::json(200, value),
        Err(error) => Reply::json(400, json!({ "error": format!("{error:#}") })),
    })
}
