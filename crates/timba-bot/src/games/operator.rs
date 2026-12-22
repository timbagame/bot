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

#[cfg(test)]
mod tests {
    use timba_protocol::contracts::GameType;

    use super::super::testing::{table, Fate, Table, BUFFER, ONE, SOL};
    use super::super::{create, recover, CreateError};
    use super::*;
    use crate::store::games::Claim;

    /// A creation without a result.
    async fn unclear(table: &Table) -> String {
        table.user(7, SOL, 90 * ONE);
        table.chain().fates.push_back(Fate::Lost);
        match create(&table.test.app, table.wish(GameType::Coinflip)).await {
            Err(CreateError::Pending { game, .. }) => game.to_base58(),
            result => panic!("{result:?}"),
        }
    }

    fn decision(game: &str, state: &str) -> Resolution {
        let (game_address, state) = (game.into(), state.into());
        Resolution { game_address, state, confirm: true, reason: "not on the chain".into(), actor: "alice".into() }
    }

    fn values(list: &str) -> Vec<Value> {
        serde_json::Deserializer::from_str(list).into_iter().collect::<Result<_, _>>().unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn an_operator_sees_the_evidence_and_not_the_transaction() {
        let table = table();
        let app = &table.test.app;
        assert_eq!(list(app, None).unwrap(), "No game creation intents found.");
        assert_eq!(list(app, Some("game")).unwrap(), "No game creation intent found for game.");
        let games = [unclear(&table).await, unclear(&table).await];
        let mut listed: Vec<Value> = values(&list(app, None).unwrap());
        listed.sort_by_key(|row| games.iter().position(|game| row["gameAddress"] == **game));
        assert_eq!(listed.len(), 2);
        let one = list(app, Some(&games[0])).unwrap();
        assert_eq!(values(&one), listed[..1]);

        let row = app.stores.games.creation(&games[0]).unwrap().unwrap();
        let wire = row.signed_transaction_base64.unwrap();
        assert!(!one.contains(&wire));
        let digest = hex::encode(Sha256::digest(BASE64_STANDARD.decode(wire).unwrap()));
        for (name, value) in [
            ("creatorTelegramId", json!("7")),
            ("state", json!("unknown")),
            ("transactionSignature", json!(row.transaction_signature)),
            ("lastValidBlockHeight", json!(row.last_valid_block_height)),
            ("signedTransactionPresent", json!(true)),
            ("signedTransactionWireSha256", json!(digest)),
            ("resolvedBy", Value::Null),
        ] {
            assert_eq!(listed[0][name], value, "{name}");
        }
        assert_eq!(listed[0].as_object().unwrap().len(), 27);
        print_creations(app, Some(&games[0])).unwrap();
        table.sql("DROP TABLE pending_game_creations");
        assert!(print_creations(app, None).is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn a_decision_needs_the_state_that_the_operator_saw() {
        let table = table();
        let app = &table.test.app;
        let game = unclear(&table).await;
        let refused = |state: &str| resolve_creation(app, &decision(&game, state)).unwrap_err().to_string();
        assert_eq!(refused("lost"), "--state must be prepared, submitted, unknown, or confirmed");
        let text = format!("Refusing operator resolution for {game}: expected submitted, found unknown; inspect the current record and retry with the exact state");
        assert_eq!(refused("submitted"), text);

        // A recovery that works on the creation keeps it.
        let games = &app.stores.games;
        let claim = games.claim_submission(&game, "lease", now_ms() + 60_000, None, now_ms()).unwrap();
        assert_eq!(claim, Claim::Acquired);
        let text = format!("Pending game creation {game} changed before operator resolution; no state was changed");
        assert_eq!(refused("submitted"), text);
        assert!(games.finish_submission(&game, "lease", CreationState::Unknown, None, now_ms()).unwrap());

        resolve_creation(app, &decision(&game, "unknown")).unwrap();
        let row = games.creation(&game).unwrap().unwrap();
        assert_eq!(row.state, CreationState::Failed);
        assert_eq!((row.resolved_by.as_deref(), row.resolution_reason.as_deref()), {
            (Some("alice"), Some("not on the chain"))
        });
        let text = format!("Refusing operator resolution for {game}: current state is failed; confirmed and delivered intents require normal recovery");
        assert_eq!(refused("failed"), text);

        // The decision stays as a record, and the creator can play again.
        recover(app.clone()).await.unwrap();
        table.idle().await;
        assert!(games.creation(&game).unwrap().is_some());
        table.play(table.wish(GameType::Coinflip)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_confirmed_creation_with_evidence_belongs_to_the_recovery() {
        let table = table();
        let game = unclear(&table).await;
        let row = table.test.app.stores.games.creation(&game).unwrap().unwrap();
        let bare = PendingCreation {
            state: CreationState::Confirmed,
            signed_transaction_base64: None,
            transaction_blockhash: Some(String::new()),
            last_valid_block_height: None,
            on_chain_created_at: None,
            ..row
        };
        let checked = |row: PendingCreation| check(&row, CreationState::Confirmed).map_err(|error| error.to_string());
        assert_eq!(checked(bare.clone()), Ok(()));
        let refused = format!("Refusing operator resolution for {game}: confirmed intent has reusable evidence; normal recovery must finish it");
        for row in [
            PendingCreation { signed_transaction_base64: Some("wire".into()), ..bare.clone() },
            PendingCreation { transaction_blockhash: Some("hash".into()), ..bare.clone() },
            PendingCreation { last_valid_block_height: Some(1), ..bare.clone() },
            PendingCreation { on_chain_created_at: Some(1), ..bare.clone() },
        ] {
            assert_eq!(checked(row), Err(refused.clone()));
        }
        let without = PendingCreation { signed_transaction_base64: Some(String::new()), ..bare };
        let evidence: Value = serde_json::from_str(&evidence(&without).unwrap()).unwrap();
        assert_eq!((&evidence["signedTransactionPresent"], &evidence["signedTransactionWireSha256"]), {
            (&json!(false), &Value::Null)
        });
    }

    #[tokio::test(start_paused = true)]
    async fn an_operator_can_settle_forgotten_games() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        app.stores.games.complete_game(&game.to_base58(), "x", now_ms(), None).unwrap();
        table.wait(std::time::Duration::from_secs(600 + BUFFER)).await;
        close_orphans(app).await.unwrap();
        assert_eq!(table.chain().game(&game), None);
    }
}
