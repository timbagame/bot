//! Commands for operators.

use std::sync::Arc;

use base64::prelude::{Engine, BASE64_STANDARD};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use timba_protocol::contracts::PROGRAM_ID;
use timba_runtime::time::now_ms;

use super::expiry::settle_forgotten;
use crate::admin::Resolution;
use crate::app::App;
use crate::store::games::{CreationState, PendingCreation};

/// `close-orphaned-games`: settles the games on the chain that belong to users of this bot and
/// that the running bot does not look at.
pub async fn close_orphans(app: &Arc<App>) -> anyhow::Result<()> {
    println!("🧹 Starting orphaned game cleanup...\n");
    println!("📋 Program ID: {PROGRAM_ID}");
    let (closed, found) = settle_forgotten(app).await?;
    println!("\n✅ Orphaned game cleanup finished: closed {closed} of {found} games.");
    Ok(())
}

/// What an operator needs to check a creation. The signed transaction itself stays secret,
/// because anybody could send it.
fn evidence(row: &PendingCreation) -> anyhow::Result<String> {
    let wire = row.signed_transaction_base64.as_deref().filter(|wire| !wire.is_empty());
    let digest = wire.map(|wire| BASE64_STANDARD.decode(wire).map(|bytes| hex::encode(Sha256::digest(bytes))));
    let evidence: Value = json!({
        "gameAddress": row.game_address,
        "creatorTelegramId": row.creator_telegram_id,
        "amount": row.amount,
        "gameType": row.game_type,
        "tokenMint": row.token_mint,
        "tokenTicker": row.token_ticker,
        "maxPlayers": row.max_players,
        "minPlayers": row.min_players,
        "chatId": row.chat_id,
        "timeoutSeconds": row.timeout_seconds,
        "requestedExpiresAt": row.expires_at,
        "transactionSignature": row.transaction_signature,
        "state": row.state.as_str(),
        "transactionBlockhash": row.transaction_blockhash,
        "lastValidBlockHeight": row.last_valid_block_height,
        "onChainCreatedAt": row.on_chain_created_at,
        "signedTransactionPresent": wire.is_some(),
        "signedTransactionWireSha256": digest.transpose()?,
        "attempts": row.attempts,
        "lastError": row.last_error,
        "nextAttemptAt": row.next_attempt_at,
        "submissionLeaseExpiresAt": row.submission_lease_expires_at,
        "resolutionReason": row.resolution_reason,
        "resolvedBy": row.resolved_by,
        "resolvedAt": row.resolved_at,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    });
    Ok(serde_json::to_string_pretty(&evidence)?)
}

fn list(app: &App, game: Option<&str>) -> anyhow::Result<String> {
    let games = &app.stores.games;
    let rows = match game {
        Some(game) => games.creation(game)?.into_iter().collect(),
        None => games.all_creations()?,
    };
    if rows.is_empty() {
        return Ok(match game {
            Some(game) => format!("No game creation intent found for {game}."),
            None => "No game creation intents found.".into(),
        });
    }
    let rows: Vec<String> = rows.iter().map(evidence).collect::<Result<_, _>>()?;
    Ok(rows.join("\n"))
}

/// `list-pending-game-creations`: one game, or all of them.
pub fn print_creations(app: &App, game: Option<&str>) -> anyhow::Result<()> {
    println!("{}", list(app, game)?);
    Ok(())
}

/// Why recovery has to finish a creation, and not an operator.
fn check(row: &PendingCreation, expected: CreationState) -> anyhow::Result<()> {
    let game = &row.game_address;
    let state = row.state.as_str();
    if matches!(row.state, CreationState::Delivered | CreationState::Failed) {
        anyhow::bail!("Refusing operator resolution for {game}: current state is {state}; confirmed and delivered intents require normal recovery");
    }
    if row.state != expected {
        anyhow::bail!("Refusing operator resolution for {game}: expected {}, found {state}; inspect the current record and retry with the exact state", expected.as_str());
    }
    let is_set = |text: &Option<String>| text.as_deref().is_some_and(|text| !text.is_empty());
    let has_evidence = is_set(&row.signed_transaction_base64)
        || is_set(&row.transaction_blockhash)
        || row.last_valid_block_height.is_some()
        || row.on_chain_created_at.is_some();
    if row.state == CreationState::Confirmed && has_evidence {
        anyhow::bail!("Refusing operator resolution for {game}: confirmed intent has reusable evidence; normal recovery must finish it");
    }
    Ok(())
}

/// `resolve-pending-game-creation`: gives up a creation that an operator checked by hand.
pub fn resolve_creation(app: &App, resolution: &Resolution) -> anyhow::Result<()> {
    let (game, games) = (&resolution.game_address, &app.stores.games);
    let find = || games.creation(game)?.ok_or_else(|| anyhow::anyhow!("No game creation intent found for {game}"));
    let expected = CreationState::parse(&resolution.state)
        .ok_or_else(|| anyhow::anyhow!("--state must be prepared, submitted, unknown, or confirmed"))?;
    let row = find()?;
    println!("Current intent evidence:\n{}", evidence(&row)?);
    check(&row, expected)?;
    let Resolution { reason, actor, .. } = resolution;
    let is_resolved = games.resolve_creation(game, expected, reason, actor, now_ms())?;
    anyhow::ensure!(
        is_resolved,
        "Pending game creation {game} changed before operator resolution; no state was changed"
    );
    println!("Operator resolution recorded:\n{}", evidence(&find()?)?);
    println!("Creator lock released for {game}; the audit row was retained.");
    Ok(())
}
