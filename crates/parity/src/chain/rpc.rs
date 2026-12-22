//! JSON-RPC reads of the fake chain, in the shape of a Solana node.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};
use timba_protocol::address::SYSTEM_PROGRAM_ID;
use timba_protocol::{Address, Instruction};

use super::ledger::{transaction_fee, Execution, Holding, Landed, Ledger, TransactionError};
use super::message::ParsedTransaction;
use super::programs::{rent, Account};
use super::token::{decode_mint, decode_token_account, is_token_program, TOKEN_2022_PROGRAM_ID};

/// The genesis hash of mainnet: production runs there, so the bot has to see it here too.
const MAINNET_GENESIS_HASH: &str = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const SLOTS_PER_EPOCH: u64 = 432_000;
const PRIORITY_FEE: u64 = 20_000;

#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), data: None }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new(-32602, format!("Invalid params: {}", message.into()))
    }

    pub fn to_json(&self) -> Value {
        let mut out = json!({ "code": self.code, "message": self.message });
        if let (Some(data), Some(fields)) = (&self.data, out.as_object_mut()) {
            fields.insert("data".into(), data.clone());
        }
        out
    }
}

type Answer = Result<Value, RpcError>;

struct Params<'a>(&'a [Value]);

impl Params<'_> {
    fn text(&self, index: usize) -> Result<&str, RpcError> {
        self.0.get(index).and_then(Value::as_str).ok_or_else(|| RpcError::invalid("expected a string"))
    }

    fn number(&self, index: usize) -> Result<u64, RpcError> {
        self.0.get(index).and_then(Value::as_u64).ok_or_else(|| RpcError::invalid("expected a number"))
    }

    fn address(&self, index: usize) -> Result<Address, RpcError> {
        Address::parse(self.text(index)?).map_err(|_| RpcError::invalid("WrongSize"))
    }

    fn option(&self, index: usize, name: &str) -> Option<&Value> {
        self.0.get(index).and_then(|options| options.get(name)).filter(|value| !value.is_null())
    }

    fn encoding(&self, index: usize, default: &'static str) -> &str {
        self.option(index, "encoding").and_then(Value::as_str).unwrap_or(default)
    }
}

fn ui_amount(amount: u64, decimals: u8) -> Value {
    let scale = 10f64.powi(i32::from(decimals));
    let digits = format!("{amount:0>width$}", width = usize::from(decimals) + 1);
    let (whole, fraction) = digits.split_at(digits.len() - usize::from(decimals));
    let fraction = fraction.trim_end_matches('0');
    let text = if fraction.is_empty() { whole.to_owned() } else { format!("{whole}.{fraction}") };
    json!({ "amount": amount.to_string(), "decimals": decimals, "uiAmount": amount as f64 / scale, "uiAmountString": text })
}

fn parsed_account(ledger: &Ledger, account: &Account) -> Option<Value> {
    if !is_token_program(&account.owner) {
        return None;
    }
    let program = if account.owner == TOKEN_2022_PROGRAM_ID { "spl-token-2022" } else { "spl-token" };
    let parsed = if let Some(token) = decode_token_account(&account.data) {
        let decimals = decode_mint(&ledger.accounts.get(&token.mint)?.data)?.decimals;
        let mut info = json!({
            "isNative": token.native_reserve.is_some(),
            "mint": token.mint.to_base58(),
            "owner": token.owner.to_base58(),
            "state": "initialized",
            "tokenAmount": ui_amount(token.amount, decimals),
        });
        if let (Some(reserve), Some(fields)) = (token.native_reserve, info.as_object_mut()) {
            fields.insert("rentExemptReserve".into(), ui_amount(reserve, 9));
        }
        json!({ "type": "account", "info": info })
    } else {
        let mint = decode_mint(&account.data)?;
        json!({ "type": "mint", "info": {
            "decimals": mint.decimals,
            "freezeAuthority": null,
            "isInitialized": true,
            "mintAuthority": null,
            "supply": mint.supply.to_string(),
        }})
    };
    Some(json!({ "program": program, "parsed": parsed, "space": account.data.len() }))
}

fn account_json(ledger: &Ledger, account: &Account, encoding: &str, slice: Option<&Value>) -> Value {
    let raw = || {
        let number = |name| slice.and_then(|slice| slice.get(name)).and_then(Value::as_u64).map(|n| n as usize);
        let start = number("offset").unwrap_or(0).min(account.data.len());
        let end = start.saturating_add(number("length").unwrap_or(usize::MAX)).min(account.data.len());
        let bytes = account.data.get(start..end).unwrap_or_default();
        if encoding == "base58" {
            json!([bs58::encode(bytes).into_string(), "base58"])
        } else {
            json!([STANDARD.encode(bytes), "base64"])
        }
    };
    let data = if encoding == "jsonParsed" { parsed_account(ledger, account).unwrap_or_else(raw) } else { raw() };
    json!({
        "data": data,
        "executable": account.executable,
        "lamports": account.lamports,
        "owner": account.owner.to_base58(),
        "rentEpoch": u64::MAX,
        "space": account.data.len(),
    })
}

pub fn status_json(error: Option<&TransactionError>) -> Value {
    match error {
        None => json!({ "Ok": null }),
        Some(error) => json!({ "Err": error.to_json() }),
    }
}

fn token_balances(
    accounts: &[timba_protocol::AccountMeta],
    holdings: &std::collections::BTreeMap<Address, Holding>,
) -> Value {
    accounts
        .iter()
        .enumerate()
        .filter_map(|(index, meta)| {
            let token = holdings.get(&meta.address)?.token.as_ref()?;
            Some(json!({
                "accountIndex": index,
                "mint": token.mint.to_base58(),
                "owner": token.owner.to_base58(),
                "programId": token.program.to_base58(),
                "uiTokenAmount": ui_amount(token.amount, token.decimals),
            }))
        })
        .collect()
}

fn meta_json(landed: &Landed) -> Value {
    let run = &landed.execution;
    let lamports = |holdings: &std::collections::BTreeMap<Address, Holding>| -> Value {
        run.accounts.iter().map(|meta| holdings.get(&meta.address).map_or(0, |holding| holding.lamports)).collect()
    };
    let loaded = |writable: bool| -> Value {
        run.accounts
            .iter()
            .skip(landed.transaction.static_keys.len())
            .filter(|meta| meta.writable == writable)
            .map(|meta| meta.address.to_base58())
            .collect()
    };
    json!({
        "err": run.error.as_ref().map(TransactionError::to_json),
        "status": status_json(run.error.as_ref()),
        "fee": run.fee,
        "computeUnitsConsumed": run.units,
        "innerInstructions": [],
        "logMessages": run.logs,
        "preBalances": lamports(&run.before),
        "postBalances": lamports(&run.after),
        "preTokenBalances": token_balances(&run.accounts, &run.before),
        "postTokenBalances": token_balances(&run.accounts, &run.after),
        "loadedAddresses": { "writable": loaded(true), "readonly": loaded(false) },
        "rewards": [],
    })
}

fn parsed_instruction(ledger: &Ledger, instruction: &Instruction) -> Value {
    let address = |index: usize| instruction.accounts.get(index).map(|meta| meta.address.to_base58());
    let number = |start: usize| {
        instruction.data.get(start..start + 8).and_then(|bytes| bytes.try_into().ok()).map(u64::from_le_bytes)
    };
    let program = instruction.program_id;
    let parsed = if program == SYSTEM_PROGRAM_ID && instruction.data.starts_with(&[2, 0, 0, 0]) {
        Some(("system", "transfer", json!({ "source": address(0), "destination": address(1), "lamports": number(4) })))
    } else if is_token_program(&program) {
        let name = if program == TOKEN_2022_PROGRAM_ID { "spl-token-2022" } else { "spl-token" };
        match instruction.data.first() {
            Some(3) => Some((
                name,
                "transfer",
                json!({
                    "source": address(0), "destination": address(1), "authority": address(2),
                    "amount": number(1).map(|amount| amount.to_string()),
                }),
            )),
            Some(12) => {
                let decimals = instruction
                    .accounts
                    .get(1)
                    .and_then(|meta| decode_mint(&ledger.accounts.get(&meta.address)?.data))
                    .map_or(0, |mint| mint.decimals);
                Some((
                    name,
                    "transferChecked",
                    json!({
                        "source": address(0), "mint": address(1), "destination": address(2), "authority": address(3),
                        "tokenAmount": number(1).map(|amount| ui_amount(amount, decimals)),
                    }),
                ))
            }
            _ => None,
        }
    } else {
        None
    };
    match parsed {
        Some((name, kind, info)) => json!({
            "program": name, "programId": program.to_base58(), "parsed": { "type": kind, "info": info }, "stackHeight": null,
        }),
        None => json!({
            "programId": program.to_base58(),
            "accounts": instruction.accounts.iter().map(|meta| meta.address.to_base58()).collect::<Vec<_>>(),
            "data": bs58::encode(&instruction.data).into_string(),
            "stackHeight": null,
        }),
    }
}

fn transaction_json(ledger: &Ledger, landed: &Landed, encoding: &str) -> Value {
    let transaction = &landed.transaction;
    match encoding {
        "base64" => return json!([STANDARD.encode(&transaction.bytes), "base64"]),
        "base58" => return json!([bs58::encode(&transaction.bytes).into_string(), "base58"]),
        _ => {}
    }
    let parsed = encoding == "jsonParsed";
    let metas = &landed.execution.accounts;
    let keys: Value = if parsed {
        metas
            .iter()
            .enumerate()
            .map(|(index, meta)| {
                let source = if index < transaction.static_keys.len() { "transaction" } else { "lookupTable" };
                json!({ "pubkey": meta.address.to_base58(), "signer": meta.signer, "source": source, "writable": meta.writable })
            })
            .collect()
    } else {
        transaction.static_keys.iter().map(Address::to_base58).collect()
    };
    let instructions: Value = landed
        .execution
        .instructions
        .iter()
        .map(|instruction| {
            if parsed {
                return parsed_instruction(ledger, instruction);
            }
            let index = |address: &Address| metas.iter().position(|meta| meta.address == *address);
            json!({
                "programIdIndex": index(&instruction.program_id),
                "accounts": instruction.accounts.iter().map(|meta| index(&meta.address)).collect::<Vec<_>>(),
                "data": bs58::encode(&instruction.data).into_string(),
                "stackHeight": null,
            })
        })
        .collect();
    let mut message = Map::new();
    message.insert("accountKeys".into(), keys);
    if !parsed {
        let count = |signer: bool, writable: bool| {
            metas
                .iter()
                .take(transaction.static_keys.len())
                .filter(|m| m.signer == signer && m.writable == writable)
                .count()
        };
        message.insert(
            "header".into(),
            json!({
                "numRequiredSignatures": transaction.signers().len(),
                "numReadonlySignedAccounts": count(true, false),
                "numReadonlyUnsignedAccounts": count(false, false),
            }),
        );
    }
    message.insert("recentBlockhash".into(), json!(bs58::encode(transaction.blockhash).into_string()));
    message.insert("instructions".into(), instructions);
    if transaction.versioned {
        let lookups: Value = transaction
            .lookups
            .iter()
            .map(|lookup| {
                json!({
                    "accountKey": lookup.table.to_base58(),
                    "writableIndexes": lookup.writable,
                    "readonlyIndexes": lookup.readonly,
                })
            })
            .collect();
        message.insert("addressTableLookups".into(), lookups);
    }
    let signatures: Vec<String> =
        transaction.signatures.iter().map(|signature| bs58::encode(signature).into_string()).collect();
    json!({ "signatures": signatures, "message": message })
}

/// The error of `sendTransaction` when the simulation before sending fails.
pub fn preflight_error(execution: &Execution, error: &TransactionError) -> RpcError {
    RpcError {
        code: -32002,
        message: format!("Transaction simulation failed: {}", error.text()),
        data: Some(json!({
            "accounts": null,
            "err": error.to_json(),
            "logs": execution.logs,
            "returnData": null,
            "unitsConsumed": execution.units,
        })),
    }
}

/// Answers a read. `None` means that the method is not known here.
pub fn read(ledger: &mut Ledger, method: &str, params: &Value, now_ms: u64) -> Option<Answer> {
    let empty = Vec::new();
    let params = Params(params.as_array().unwrap_or(&empty));
    let context = json!({ "apiVersion": "3.1.0", "slot": ledger.slot });
    let with_context = |value: Value| json!({ "context": context, "value": value });
    let answer = match method {
        "getAccountInfo" => params.address(0).map(|address| {
            let encoding = params.encoding(1, "base58");
            let slice = params.option(1, "dataSlice");
            with_context(
                ledger.accounts.get(&address).map_or(Value::Null, |a| account_json(ledger, a, encoding, slice)),
            )
        }),
        "getMultipleAccounts" => multiple_accounts(ledger, &params).map(with_context),
        "getBalance" => params
            .address(0)
            .map(|address| with_context(json!(ledger.accounts.get(&address).map_or(0, |account| account.lamports)))),
        "getProgramAccounts" => program_accounts(ledger, &params).map(|list| {
            if params.option(1, "withContext") == Some(&Value::Bool(true)) {
                with_context(list)
            } else {
                list
            }
        }),
        "getTokenAccountsByOwner" => token_accounts_by_owner(ledger, &params).map(with_context),
        "getTokenAccountBalance" => params.address(0).and_then(|address| {
            let account = ledger.accounts.get(&address);
            let token = account.and_then(|account| decode_token_account(&account.data));
            let token = token.ok_or_else(|| RpcError::invalid("could not find account"))?;
            let mint = ledger.accounts.get(&token.mint).and_then(|account| decode_mint(&account.data));
            Ok(with_context(ui_amount(token.amount, mint.map_or(0, |mint| mint.decimals))))
        }),
        "getTokenSupply" => params.address(0).and_then(|address| {
            let mint = ledger.accounts.get(&address).and_then(|account| decode_mint(&account.data));
            let mint = mint.ok_or_else(|| RpcError::invalid("not a Token mint"))?;
            Ok(with_context(ui_amount(mint.supply, mint.decimals)))
        }),
        "getLatestBlockhash" => {
            let (hash, last_valid) = ledger.latest_blockhash(now_ms);
            Ok(with_context(
                json!({ "blockhash": bs58::encode(hash).into_string(), "lastValidBlockHeight": last_valid }),
            ))
        }
        "isBlockhashValid" => {
            params.address(0).map(|hash| with_context(json!(ledger.blockhash_is_valid(&hash.0, now_ms))))
        }
        "getSlot" => Ok(json!(ledger.slot)),
        "getBlockHeight" => Ok(json!(ledger.block_height(now_ms))),
        "getHealth" => Ok(json!("ok")),
        "getVersion" => Ok(json!({ "solana-core": "3.1.0", "feature-set": 1 })),
        "getGenesisHash" => Ok(json!(MAINNET_GENESIS_HASH)),
        "getEpochInfo" => Ok(json!({
            "absoluteSlot": ledger.slot,
            "blockHeight": ledger.block_height(now_ms),
            "epoch": ledger.slot / SLOTS_PER_EPOCH,
            "slotIndex": ledger.slot % SLOTS_PER_EPOCH,
            "slotsInEpoch": SLOTS_PER_EPOCH,
            "transactionCount": ledger.transactions.len(),
        })),
        "getBlockTime" => params.number(0).map(|slot| {
            let landed = ledger.transactions.values().find(|landed| landed.slot == slot);
            json!(landed.map_or(now_ms / 1000, |landed| landed.block_time))
        }),
        "getBlocks" => params.number(0).map(|start| {
            let end = params.number(1).unwrap_or(ledger.slot).min(ledger.slot);
            json!((start..=end).collect::<Vec<_>>())
        }),
        "getBlock" => block(ledger, &params, now_ms),
        "getMinimumBalanceForRentExemption" => params.number(0).map(|size| json!(rent(size as usize))),
        "getRecentPrioritizationFees" => {
            Ok((0..4).map(|age| json!({ "slot": ledger.slot - age, "prioritizationFee": PRIORITY_FEE })).collect())
        }
        "getPriorityFeeEstimate" => Ok(json!({ "priorityFeeEstimate": PRIORITY_FEE })),
        "getFeeForMessage" => params.text(0).and_then(|message| {
            let message = STANDARD.decode(message).map_err(|_| RpcError::invalid("invalid base64 encoding"))?;
            // The header byte with the number of signatures comes first, or second after the version byte.
            let count = message.iter().find(|byte| **byte < 0x80).copied().unwrap_or(1);
            let mut bytes = vec![count];
            bytes.resize(1 + usize::from(count) * 64, 0);
            bytes.extend_from_slice(&message);
            let transaction = ParsedTransaction::parse(&bytes).map_err(|error| RpcError::invalid(error.to_string()))?;
            let (execution, _) =
                ledger.execute(&transaction, now_ms).map_err(|error| RpcError::invalid(error.to_string()))?;
            Ok(with_context(json!(transaction_fee(transaction.signatures.len(), &execution.instructions))))
        }),
        "getTransaction" => params.text(0).map(|signature| {
            let encoding = params.encoding(1, "json");
            ledger.transactions.get(signature).map_or(Value::Null, |landed| {
                json!({
                    "slot": landed.slot,
                    "blockTime": landed.block_time,
                    "version": if landed.transaction.versioned { json!(0) } else { json!("legacy") },
                    "transaction": transaction_json(ledger, landed, encoding),
                    "meta": meta_json(landed),
                })
            })
        }),
        "getSignatureStatuses" => match params.0.first().and_then(Value::as_array) {
            None => Err(RpcError::invalid("expected a list")),
            Some(signatures) => Ok(with_context(
                signatures
                    .iter()
                    .map(|signature| {
                        let landed = signature.as_str().and_then(|signature| ledger.transactions.get(signature));
                        landed.map_or(Value::Null, |landed| {
                            let error = landed.execution.error.as_ref();
                            json!({
                                "slot": landed.slot,
                                "confirmations": null,
                                "err": error.map(TransactionError::to_json),
                                "status": status_json(error),
                                "confirmationStatus": "finalized",
                            })
                        })
                    })
                    .collect(),
            )),
        },
        "getSignaturesForAddress" => params.address(0).map(|address| {
            let limit = params.option(1, "limit").and_then(Value::as_u64).unwrap_or(1000) as usize;
            let before = params.option(1, "before").and_then(Value::as_str);
            let until = params.option(1, "until").and_then(Value::as_str);
            let list = ledger.transactions.iter().rev();
            list.skip_while(|(signature, _)| before.is_some_and(|before| before != *signature))
                .skip(usize::from(before.is_some()))
                .take_while(|(signature, _)| until != Some(signature.as_str()))
                .filter(|(_, landed)| landed.execution.accounts.iter().any(|meta| meta.address == address))
                .take(limit)
                .map(|(signature, landed)| {
                    json!({
                        "signature": signature,
                        "slot": landed.slot,
                        "err": landed.execution.error.as_ref().map(TransactionError::to_json),
                        "memo": null,
                        "blockTime": landed.block_time,
                        "confirmationStatus": "finalized",
                    })
                })
                .collect()
        }),
        "simulateTransaction" => simulate(ledger, &params, now_ms).map(with_context),
        _ => return None,
    };
    Some(answer)
}

fn multiple_accounts(ledger: &Ledger, params: &Params<'_>) -> Answer {
    let list = params.0.first().and_then(Value::as_array).ok_or_else(|| RpcError::invalid("expected a list"))?;
    if list.len() > 100 {
        return Err(RpcError::invalid(format!("Too many inputs provided; max 100, got {}", list.len())));
    }
    let encoding = params.encoding(1, "base64");
    let slice = params.option(1, "dataSlice");
    list.iter()
        .map(|entry| {
            let address = entry.as_str().and_then(|text| Address::parse(text).ok());
            let address = address.ok_or_else(|| RpcError::invalid("WrongSize"))?;
            Ok(ledger.accounts.get(&address).map_or(Value::Null, |a| account_json(ledger, a, encoding, slice)))
        })
        .collect()
}

fn matches_filter(account: &Account, filter: &Value) -> Result<bool, RpcError> {
    if let Some(size) = filter.get("dataSize").and_then(Value::as_u64) {
        return Ok(account.data.len() as u64 == size);
    }
    let memcmp = filter.get("memcmp").ok_or_else(|| RpcError::invalid("unknown filter"))?;
    let text = memcmp.get("bytes").and_then(Value::as_str).ok_or_else(|| RpcError::invalid("filter without bytes"))?;
    let bytes = if memcmp.get("encoding").and_then(Value::as_str) == Some("base64") {
        STANDARD.decode(text).ok()
    } else {
        bs58::decode(text).into_vec().ok()
    }
    .ok_or_else(|| RpcError::invalid("filter bytes"))?;
    let start = memcmp.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    Ok(account.data.get(start..start + bytes.len()) == Some(bytes.as_slice()))
}

fn program_accounts(ledger: &Ledger, params: &Params<'_>) -> Answer {
    let program = params.address(0)?;
    let filters = params.option(1, "filters").and_then(Value::as_array).cloned().unwrap_or_default();
    let encoding = params.encoding(1, "base64");
    let slice = params.option(1, "dataSlice");
    let mut out = Vec::new();
    for (address, account) in ledger.accounts.iter().filter(|(_, account)| account.owner == program) {
        let mut keep = true;
        for filter in &filters {
            keep = keep && matches_filter(account, filter)?;
        }
        if keep {
            out.push(
                json!({ "pubkey": address.to_base58(), "account": account_json(ledger, account, encoding, slice) }),
            );
        }
    }
    Ok(Value::Array(out))
}

fn token_accounts_by_owner(ledger: &Ledger, params: &Params<'_>) -> Answer {
    let owner = params.address(0)?;
    let wanted = |name| params.option(1, name).and_then(Value::as_str).and_then(|text| Address::parse(text).ok());
    let (mint, program) = (wanted("mint"), wanted("programId"));
    let encoding = params.encoding(2, "base64");
    Ok(ledger
        .accounts
        .iter()
        .filter(|(_, account)| is_token_program(&account.owner) && program.is_none_or(|program| program == account.owner))
        .filter(|(_, account)| {
            decode_token_account(&account.data)
                .is_some_and(|token| token.owner == owner && mint.is_none_or(|mint| mint == token.mint))
        })
        .map(|(address, account)| {
            json!({ "pubkey": address.to_base58(), "account": account_json(ledger, account, encoding, None) })
        })
        .collect())
}

fn block(ledger: &Ledger, params: &Params<'_>, now_ms: u64) -> Answer {
    let slot = params.number(0)?;
    if slot > ledger.slot {
        return Err(RpcError::new(-32004, format!("Block not available for slot {slot}")));
    }
    let landed: Vec<(&String, &Landed)> =
        ledger.transactions.iter().filter(|(_, landed)| landed.slot == slot).collect();
    let hash = |slot: u64| {
        use sha2::Digest;
        bs58::encode(sha2::Sha256::digest(format!("parity block {slot}"))).into_string()
    };
    let mut out = json!({
        "blockhash": hash(slot),
        "previousBlockhash": hash(slot.saturating_sub(1)),
        "parentSlot": slot.saturating_sub(1),
        "blockHeight": ledger.block_height(now_ms).saturating_sub(ledger.slot - slot),
        "blockTime": landed.first().map_or(now_ms / 1000, |(_, landed)| landed.block_time),
    });
    let fields = out.as_object_mut().ok_or_else(|| RpcError::new(-32603, "internal error"))?;
    if params.option(1, "transactionDetails").and_then(Value::as_str) == Some("signatures") {
        fields.insert("signatures".into(), landed.iter().map(|(signature, _)| json!(signature)).collect());
    } else {
        let encoding = params.encoding(1, "json");
        let list = landed.iter().map(|(_, landed)| {
            json!({ "transaction": transaction_json(ledger, landed, encoding), "meta": meta_json(landed) })
        });
        fields.insert("transactions".into(), list.collect());
    }
    Ok(out)
}

fn simulate(ledger: &Ledger, params: &Params<'_>, now_ms: u64) -> Answer {
    let transaction = ParsedTransaction::from_base64(params.text(0)?)
        .map_err(|error| RpcError::invalid(format!("failed to deserialize transaction: {error:#}")))?;
    let replace = params.option(1, "replaceRecentBlockhash") == Some(&Value::Bool(true));
    let (execution, accounts) =
        ledger.execute(&transaction, now_ms).map_err(|error| RpcError::invalid(error.to_string()))?;
    let error = if !replace && !ledger.blockhash_is_valid(&transaction.blockhash, now_ms) {
        Some(TransactionError::BlockhashNotFound)
    } else {
        execution.error.clone()
    };
    let wanted = params.option(1, "accounts").and_then(|accounts| accounts.get("addresses")).and_then(Value::as_array);
    let accounts = wanted.map(|list| {
        list.iter()
            .map(|entry| {
                let address = entry.as_str().and_then(|text| Address::parse(text).ok());
                let account = address.and_then(|address| accounts.get(&address));
                account.map_or(Value::Null, |account| account_json(ledger, account, "base64", None))
            })
            .collect::<Vec<_>>()
    });
    Ok(json!({
        "accounts": accounts,
        "err": error.as_ref().map(TransactionError::to_json),
        "innerInstructions": null,
        "loadedAccountsDataSize": 100_000,
        "logs": execution.logs,
        "returnData": null,
        "unitsConsumed": execution.units,
    }))
}
