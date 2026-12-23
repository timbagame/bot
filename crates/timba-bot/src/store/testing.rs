//! Replays the calls in `fixtures/stores`, which were recorded from the TypeScript bot. The stores
//! must give the same answers and leave the same rows.

use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Map, Value};

use super::chats::{ChatToken, Chats};
use super::evm::{Action, Evm, GameMessage as EvmMessage, Network};
use super::faucets::{Faucets, NewFaucet};
use super::games::{
    ChallengedPlayer, Claim, CompletionFinance, CreationState, CreationUpdate, DeliveryReservation, Game, GameMessage,
    Games, NewCreation, NewGame, PendingCreation, PlayerStats, Replacement,
};
use super::history::{
    BackfillType, FinanceCategory, FinanceEvent, FinanceKind, FinanceSource, History, NewSwap, Sponsor,
};
use super::hold_marks::HoldMarks;
use super::lightning::{Deposit, DepositState, Journal, NewDeposit, Order};
use super::payments::Tip;
use super::tokens::Tokens;
use super::{
    chats, evm, faucets, games, history, hold_marks, lightning, readable, tokens, Keep, Layout, Result, Rows,
    StoreError,
};
use crate::verify_state;
use crate::wallet::Prepared;

/// Tables that the TypeScript stores do not have.
const NEW_TABLES: [&str; 5] =
    ["creating_messages", "faucet_commands", "faucet_transactions", "late_game_messages", "moved_chats"];

/// Hides the columns that the recorded games do not have. No recorded call fills them.
const WITHOUT_NEW_COLUMNS: &str = "
BEGIN;
DROP INDEX idx_wrapped_tips_chat_recorded_at;
ALTER TABLE wrapped_tips DROP COLUMN chat_id;
ALTER TABLE wrapped_tips DROP COLUMN sender_name;
ALTER TABLE wrapped_tips DROP COLUMN recipient_name;
ALTER TABLE wrapped_tips DROP COLUMN amount;
ALTER TABLE wrapped_tips DROP COLUMN token_ticker;
ALTER TABLE wrapped_tips DROP COLUMN token_decimals;
ALTER TABLE wrapped_tips DROP COLUMN usd;
";

/// The arguments of a call.
struct Args<'a>(&'a Value);

impl<'a> Args<'a> {
    fn value(&self, index: usize) -> &'a Value {
        self.0.get(index).unwrap_or(&Value::Null)
    }

    fn text(&self, index: usize) -> &'a str {
        self.value(index).as_str().unwrap()
    }

    fn opt_text(&self, index: usize) -> Option<&'a str> {
        self.value(index).as_str()
    }

    fn int(&self, index: usize) -> i64 {
        self.opt_int(index).unwrap()
    }

    fn opt_int(&self, index: usize) -> Option<i64> {
        self.value(index).as_i64()
    }

    fn to<T: DeserializeOwned>(&self, index: usize) -> T {
        serde_json::from_value(self.value(index).clone()).unwrap()
    }

    /// The fields of an object argument.
    fn field(&self, index: usize, name: &str) -> &'a Value {
        self.value(index).get(name).unwrap_or(&Value::Null)
    }
}

/// A JavaScript number as an amount. Its text shows fewer digits than the number has.
fn amount(value: &Value) -> Option<u64> {
    value.as_f64().map(|number| number as u64)
}

/// `true` when our answer has the values of the TypeScript answer. TypeScript rows also have
/// columns that nothing reads.
fn same(ours: &Value, theirs: &Value) -> bool {
    let number = |value: &Value| value.as_f64().or(value.as_bool().map(|flag| f64::from(u8::from(flag))));
    match (ours, theirs) {
        (Value::Object(ours), Value::Object(theirs)) => {
            ours.iter().all(|(key, value)| same(value, theirs.get(key).unwrap_or(&Value::Null)))
        }
        (Value::Array(ours), Value::Array(theirs)) => {
            ours.len() == theirs.len() && ours.iter().zip(theirs).all(|(ours, theirs)| same(ours, theirs))
        }
        (Value::Number(_) | Value::Bool(_), Value::Number(_) | Value::Bool(_)) => number(ours) == number(theirs),
        // IDs are numbers in some Rust types.
        (Value::Number(number), Value::String(text)) => number.to_string() == *text,
        _ => ours == theirs,
    }
}

fn answer(result: Result<impl Serialize>) -> Result<Value> {
    result.map(|value| serde_json::to_value(value).unwrap())
}

fn addresses(games: Result<Vec<Game>>) -> Result<Value> {
    answer(games.map(|games| games.into_iter().map(|game| game.game_address).collect::<Vec<_>>()))
}

fn creations(rows: impl IntoIterator<Item = PendingCreation>) -> Value {
    rows.into_iter().map(|row| row.game_address).collect::<Vec<_>>().into()
}

/// The answer of the TypeScript statistics methods. Only the method for one player has the won
/// and lost amounts.
fn stats(player: &PlayerStats, single: bool) -> Value {
    let net = player.net();
    let all = |amounts: &std::collections::BTreeMap<String, i128>| -> Map<String, Value> {
        net.keys().map(|token| (token.clone(), json!(amounts.get(token).copied().unwrap_or(0) as i64))).collect()
    };
    let mut answer = json!({
        "telegramId": player.telegram_id, "totalGames": player.total_games, "gamesWon": player.games_won,
        "gamesCreated": player.games_created, "gamesJoined": player.games_joined,
        "totalVolume": player.total_volume as u64, "winRate": player.win_rate(), "netAmountByToken": all(&net),
    });
    if single {
        answer["wonAmountByToken"] = all(&player.won).into();
        answer["lostAmountByToken"] = all(&player.lost).into();
    }
    answer
}

/// A tip as older versions stored it.
fn tip(from: &str, to: &str) -> Tip {
    Tip { from: from.parse().unwrap(), to: to.parse().unwrap(), notice: String::new(), details: None }
}

fn states(value: &Value) -> Vec<CreationState> {
    serde_json::from_value(value.clone()).unwrap()
}

fn games(games: &Games, now: i64, method: &str, args: &Args) -> Result<Value> {
    match method {
        "saveGame" => answer(games.save_game(&NewGame {
            game_address: args.text(0),
            creator_telegram_id: args.text(1),
            amount: amount(args.value(2)).unwrap(),
            game_type: args.text(3),
            token_mint: args.opt_text(4),
            token_ticker: args.opt_text(5),
            max_players: args.to(6),
            min_players: args.to(7),
            chat_id: args.opt_int(8),
            timeout_seconds: args.opt_int(9),
            expires_at: args.opt_int(10),
            created_at: args.opt_int(11).unwrap_or(now),
        })),
        "getGame" => answer(games.game(args.text(0))),
        "gameExists" => answer(games.game_exists(args.text(0))),
        "getAllGames" => addresses(games.all_games()),
        "getActiveGames" => addresses(games.active_games(args.text(0))),
        "getActiveGamesByChat" => addresses(games.active_games_by_chat(args.int(0))),
        "countActiveGamesByCreator" => answer(games.count_active_games_by_creator(args.text(0))),
        "countRecentGamesByCreator" => answer(games.count_recent_games_by_creator(args.text(0), args.int(1))),
        "getRecentGames" => addresses(games.recent_games(args.text(0), args.to(1))),
        "getGamesExpiringBefore" => addresses(
            games.games_expiring_before(args.int(0), args.to(1), &args.to::<Vec<String>>(2))?.into_iter().collect(),
        ),
        "completeGame" => answer(games.complete_game(args.text(0), args.text(1), args.int(2), amount(args.value(3)))),
        "recordGameCompletionFinance" => answer(games.record_completion_finance(
            args.text(0),
            &CompletionFinance {
                fee_amount_raw: args.field(1, "feeAmountRaw").as_str(),
                signature: args.field(1, "signature").as_str(),
                network_fee_lamports: args.field(1, "networkFeeLamports").as_u64(),
            },
        )),
        "setGameChainTiming" => answer(games.set_game_chain_timing(args.text(0), args.int(1), args.int(2))),
        "setGameOriginChat" => answer(games.set_game_origin_chat(args.text(0), args.int(1))),
        "updateGameLastSlotWithTimestamp" => answer(games.update_last_slot(args.text(0), args.text(1), args.int(2))),
        "getGameLastSlotWithTimestamp" => {
            let (last_slot, timestamp) = games.last_slot(args.text(0))?;
            Ok(json!({ "lastSlot": last_slot, "timestamp": timestamp }))
        }
        "getGameParticipantAddresses" => answer(games.participant_addresses(args.text(0))),
        "saveGameParticipantAddresses" => {
            answer(games.save_participant_addresses(args.text(0), &args.to::<Vec<String>>(1)))
        }
        "recordGameParticipantJoined" => {
            answer(games.record_joined(args.text(0), args.text(1), args.to(2), args.to(3)))
        }
        "recordGameParticipantUnjoined" => {
            answer(games.record_unjoined(args.text(0), args.text(1), args.to(2), args.to(3), args.opt_text(4)))
        }
        "saveGameChallenge" => {
            answer(games.save_challenge(args.text(0), &args.to::<Vec<ChallengedPlayer>>(1), args.int(2)))
        }
        "getGameChallenge" => answer(games.challenge(args.text(0))),
        "saveGameMessage" => {
            let message = GameMessage { message_id: args.to(1), chat_id: args.int(2) };
            answer(games.save_message(args.text(0), message, now))
        }
        "getGameMessages" => answer(games.messages(args.text(0))),
        "reserveGameMessageDelivery" => Ok(match games.reserve_delivery(args.text(0), args.int(1), args.int(2))? {
            DeliveryReservation::Acquired => json!({ "acquired": true }),
            DeliveryReservation::AlreadySent(id) => json!({ "acquired": false, "reason": "sent", "messageId": id }),
            DeliveryReservation::InFlight => json!({ "acquired": false, "reason": "in-flight" }),
        }),
        "completeGameMessageDelivery" => {
            let message = GameMessage { chat_id: args.int(1), message_id: args.to(2) };
            answer(games.complete_delivery(args.text(0), message, args.int(3)))
        }
        "releaseGameMessageDelivery" => answer(games.release_delivery(args.text(0), args.int(1))),
        "migrateChatId" => answer(games.move_chat(args.int(0), args.int(1), now)),

        "savePendingGameCreation" => {
            let field = |name| args.field(0, name);
            let text = |name| field(name).as_str().unwrap();
            let int = |name| field(name).as_i64().unwrap();
            answer(games.prepare_creation(
                &NewCreation {
                    game_address: text("gameAddress"),
                    creator_telegram_id: text("creatorTelegramId"),
                    creator_display_name: field("creatorDisplayName").as_str(),
                    amount: amount(field("amount")).unwrap(),
                    game_type: text("gameType"),
                    token_mint: text("tokenMint"),
                    token_ticker: text("tokenTicker"),
                    max_players: int("maxPlayers") as u32,
                    min_players: int("minPlayers") as u32,
                    chat_id: int("chatId"),
                    timeout_seconds: int("timeoutSeconds"),
                    expires_at: int("expiresAt"),
                    is_private: field("isPrivate").as_bool().unwrap(),
                    transaction_signature: text("transactionSignature"),
                    transaction_blockhash: text("transactionBlockhash"),
                    last_valid_block_height: int("lastValidBlockHeight") as u64,
                    signed_transaction_base64: text("signedTransactionBase64"),
                    reply_to_message_id: field("replyToMessageId").as_i64().map(|id| id as i32),
                    creation_message_id: None,
                },
                now,
            ))
        }
        "hasGameCreationRequest" => answer(games.has_creation_request(args.text(0), args.int(1), args.to(2))),
        "getPendingGameCreation" => answer(games.creation(args.text(0))),
        "getPendingGameCreations" => {
            Ok(creations(games.due_creations(args.int(0), args.to(1))?.into_iter().collect::<Result<Vec<_>>>()?))
        }
        "getPendingGameCreationAuditRecords" => Ok(creations(games.all_creations()?)),
        "claimPendingGameCreationSubmission" => {
            let claim = games.claim_submission(args.text(0), args.text(1), args.int(2), args.opt_text(4), args.int(3));
            let refused =
                |reason: &str, state: CreationState| json!({ "acquired": false, "reason": reason, "state": state });
            Ok(match claim? {
                Claim::Acquired => json!({ "acquired": true }),
                Claim::NotFound => json!({ "acquired": false, "reason": "not-found" }),
                Claim::Terminal(state) => refused("terminal", state),
                Claim::Replaced(state) => refused("replaced", state),
                Claim::InFlight(state, until) => {
                    json!({ "acquired": false, "reason": "in-flight", "state": state, "leaseExpiresAt": until })
                }
            })
        }
        "finishPendingGameCreationSubmission" => answer(games.finish_submission(
            args.text(0),
            args.text(1),
            args.to(2),
            args.field(3, "error").as_str(),
            now,
        )),
        "failPreparedGameCreationIfCurrent" => {
            answer(games.fail_prepared_creation(args.text(0), args.text(1), args.int(2)))
        }
        "setPendingGameCreationStateIfCurrent" => answer(games.update_creation(
            args.text(0),
            &CreationUpdate {
                from: &states(args.value(1)),
                to: args.to(2),
                error: args.field(3, "error").as_str(),
                lease_id: args.field(3, "submissionLeaseId").as_str(),
                release_lease: args.field(3, "clearSubmissionLease").as_bool().unwrap(),
                expected_signature: args.field(3, "expectedSignature").as_str(),
            },
            now,
        )),
        "clearPendingGameCreationIfState" => answer(games.clear_creation_in(args.text(0), &states(args.value(1)))),
        "clearPendingGameCreation" => answer(games.clear_creation(args.text(0))),
        "resolvePendingGameCreation" => {
            answer(games.resolve_creation(args.text(0), args.to(1), args.text(2), args.text(3), args.int(4)))
        }
        "scheduleGameCreationRecovery" => answer(games.schedule_recovery(
            args.text(0),
            args.text(1),
            args.text(2),
            args.int(3),
            args.opt_int(4),
            args.int(5),
        )),
        "resumeGameCreationRecovery" => answer(games.resume_recovery(args.int(0))),
        "saveCreationRecoveryCheckpoint" => {
            answer(games.save_recovery_checkpoint(args.text(0), args.text(1), args.text(2)))
        }
        "replaceExpiredGameCreation" => answer(games.replace_creation(
            args.text(0),
            args.text(1),
            &Replacement {
                signature: args.field(2, "signature").as_str().unwrap(),
                blockhash: args.field(2, "blockhash").as_str().unwrap(),
                last_valid_block_height: args.field(2, "lastValidBlockHeight").as_u64().unwrap(),
                signed_transaction_base64: args.field(2, "wire").as_str().unwrap(),
            },
            args.int(3),
        )),
        "setPendingCreationMessage" => answer(games.set_creation_message(args.text(0), args.to(1))),
        "setPendingGameCreationChainTiming" => {
            answer(games.set_creation_chain_timing(args.text(0), args.int(1), args.int(2), args.int(3)))
        }

        "saveGameParticipant" => {
            let (confirmed, signature) =
                (args.field(3, "status") == "confirmed", args.field(3, "joinSignature").as_str());
            answer(games.save_participant(args.text(0), args.text(1), args.text(2), signature, confirmed, now))
        }
        "getGameParticipants" => answer(games.participants(args.text(0))),
        "getGameParticipantsPreview" => answer(games.first_participants(args.text(0), args.to(1))),
        "getGameParticipantsCount" => answer(games.count_participants(args.text(0))),
        "isGameParticipant" => answer(games.is_participant(args.text(0), args.text(1))),
        "getPendingParticipants" => answer(games.pending_participants(args.text(0))),
        "removeGameParticipant" => answer(games.remove_participant(args.text(0), args.text(1))),
        "savePlayerMapping" => answer(games.save_player(args.text(0), args.text(1), args.opt_text(2))),
        "getAllPlayerMappings" => answer(games.players()),
        "getPlayerTelegramId" => answer(games.player_telegram_id(args.text(0))),
        "getPlayerPublicKey" => answer(games.player_public_key(args.text(0))),
        "getPlayerDisplayName" => answer(games.player_display_name(args.text(0))),
        "saveUsernameMapping" => answer(games.save_username(args.text(0), args.text(1), args.opt_text(2), now)),
        "findTelegramIdByUsername" => answer(games.telegram_id_by_username(args.text(0))),
        "deleteUsernameMapping" => answer(games.delete_username(args.text(0), args.text(1))),
        "deleteUsernameMappingsForTelegramId" => answer(games.delete_usernames_of(args.text(0))),
        "saveMembershipCacheBatch" => {
            let member = |entry: &Value| {
                (entry["telegramId"].as_str().unwrap().to_string(), entry["isMember"].as_bool().unwrap())
            };
            let members: Vec<_> = args.value(1).as_array().unwrap().iter().map(member).collect();
            answer(games.save_memberships(args.int(0), &members, now))
        }
        "getCachedMemberships" => answer(games.memberships(args.int(0), &args.to::<Vec<String>>(1), now - args.int(2))),
        "reserveWrappedAnnouncement" => answer(games.reserve_wrapped_announcement(args.int(0))),
        "recordWrappedTip" => answer(games.record_tip(args.text(0), &tip(args.text(1), args.text(2)), now)),
        "getWrappedPlayerContext" => {
            let context = games.wrapped_context(args.text(0), args.int(1), args.int(2))?;
            answer(Ok(context.map(|context| {
                json!({
                    "wallet": context.wallet,
                    "tips": { "sent": context.tips_sent, "received": context.tips_received },
                })
            })))
        }

        "getPlayerGlobalStats" => answer(Ok(games.player_stats(args.text(0))?.map(|player| stats(&player, true)))),
        "getLeaderboardStats" => {
            Ok(games.chat_leaderboard(args.int(0))?.iter().map(|player| stats(player, false)).collect())
        }
        "getGlobalLeaderboardStats" => Ok(games.leaderboard()?.iter().map(|player| stats(player, false)).collect()),
        _ => panic!("no Rust call for {method}"),
    }
}

fn faucets(faucets: &Faucets, method: &str, args: &Args) -> Result<Value> {
    let (id, user) = (args.opt_int(0).unwrap_or(0), args.value(1).as_u64().unwrap_or(0));
    let claims = |claims: Vec<super::faucets::Claim>| -> Value {
        claims.iter().map(|claim| json!({ "faucet_id": claim.faucet_id, "telegram_id": claim.telegram_id })).collect()
    };
    match method {
        "createFaucet" => {
            let field = |name| args.field(0, name);
            let text = |name| field(name).as_str().unwrap();
            answer(faucets.create(&NewFaucet {
                creator_id: field("creatorId").as_u64().unwrap(),
                chat_id: field("chatId").as_i64().unwrap(),
                command: None,
                creator_display_name: text("creatorDisplayName"),
                token_mint: text("tokenMint"),
                token_ticker: text("tokenTicker"),
                decimals: field("decimals").as_u64().unwrap() as u8,
                is_sol: field("isSol").as_bool().unwrap(),
                amount_per_claim: field("amountPerClaim").as_u64().unwrap(),
                max_claims: field("maxClaims").as_u64().unwrap() as u32,
                display_amount: text("displayAmount"),
                created_at: field("createdAt").as_i64().unwrap(),
                expires_at: field("expiresAt").as_i64().unwrap(),
            }))
        }
        "setMessageId" => answer(faucets.set_message(id, args.to(1))),
        "getFaucet" => answer(faucets.faucet(id)),
        "getClaim" => answer(Ok(faucets.claim(id, user)?.map(|claim| {
            json!({
                "faucet_id": claim.faucet_id, "telegram_id": claim.telegram_id, "status": claim.status,
                "transaction_signature": claim.transaction_signature,
                "notification_attempts": claim.notification_attempts,
            })
        }))),
        "getProgress" => answer(faucets.progress(id)),
        "getReservedAmount" => {
            let reserved = faucets.reserved_amount(id as u64, args.text(1), args.to(2), args.int(3))?;
            Ok(json!(reserved as f64))
        }
        "expireDue" => answer(faucets.expire_due(id)),
        "reserveClaim" => Ok(match faucets.reserve_claim(id, user, args.opt_text(3), args.int(2))? {
            Ok(faucet) => json!({ "ok": true, "faucet": faucet }),
            Err(reason) => json!({ "ok": false, "reason": reason }),
        }),
        "recordClaimSignature" => {
            let transaction = Prepared {
                signature: args.text(2).into(),
                wire: String::new(),
                blockhash: String::new(),
                last_valid_block_height: 0,
            };
            answer(faucets.record_transaction(id, user, None, &transaction, args.int(3)))
        }
        "getSubmittedClaims" => Ok(claims(faucets.submitted_claims()?.into_iter().collect::<Result<Vec<_>>>()?)),
        "releaseStaleProcessing" => {
            let key = |key: &String| {
                let (faucet, user) = key.split_once(':').unwrap();
                (faucet.parse().unwrap(), user.parse().unwrap())
            };
            let running = args.to::<Vec<String>>(2).iter().map(key).collect();
            answer(faucets.release_interrupted(id, &running, args.int(1)))
        }
        "completeClaim" => {
            let settled = faucets.claim(id, user)?.is_none_or(|claim| {
                matches!(claim.status, super::faucets::ClaimStatus::Paid | super::faucets::ClaimStatus::Failed)
            });
            assert_eq!(faucets.complete_claim(id, user, args.text(2), args.int(3))?, !settled);
            Ok(Value::Null)
        }
        "getPendingNotifications" => {
            let pending = faucets.pending_notifications(id)?;
            assert!(pending.iter().all(|claim| claim.needs_notification));
            Ok(claims(pending))
        }
        "markNotificationSent" => answer(faucets.mark_notified(id, user)),
        "recordNotificationFailure" => {
            answer(faucets.record_notification_failure(id, user, args.text(2), args.opt_int(3)))
        }
        "failClaim" => answer(faucets.fail_claim(id, user, args.text(2), args.int(3))),
        "markFaucetEmpty" => answer(faucets.mark_empty(id)),
        "migrateChatId" => answer(faucets.move_chat(id, args.int(1))),
        "cancelFaucet" => Ok(match faucets.cancel(id, user)? {
            Ok(()) => json!({ "ok": true }),
            Err(reason) => json!({ "ok": false, "reason": reason }),
        }),
        _ => panic!("no Rust call for {method}"),
    }
}

fn chats(chats: &Chats, now: i64, method: &str, args: &Args) -> Result<Value> {
    let chat = args.opt_int(0).unwrap_or(0);
    /// Sets the fields that the patch has.
    macro_rules! patch {
        ($target:ident, $($field:ident),*) => {
            $(if let Some(value) = args.value(1).get(stringify!($field)) {
                $target.$field = serde_json::from_value(value.clone()).unwrap();
            })*
        };
    }
    match method {
        "setChatDefaultToken" => answer(chats.set_default_token(&ChatToken {
            chat_id: chat,
            token_mint: args.to(1),
            token_ticker: args.to(2),
            set_by_telegram_id: args.to(3),
            set_at: now,
        })),
        "getChatDefaultToken" => answer(chats.default_token(chat)),
        "removeChatDefaultToken" => answer(chats.remove_default_token(chat)),
        "upsertChatGameSettings" => answer(chats.update_game_settings(chat, now, |settings| {
            patch!(
                settings,
                coinflip_max_players,
                giveaway_max_players,
                timeout_seconds,
                coinflip_default_privacy,
                giveaway_default_privacy,
                coinflip_video_id,
                giveaway_video_id,
                coinflip_media_type,
                giveaway_media_type,
                join_notifications_external,
                join_notifications_per_minute,
                global_public_game_feed,
                set_by_telegram_id
            );
        })),
        "getChatGameSettings" => answer(chats.game_settings(chat)),
        "getGlobalPublicGameFeedChatIds" => answer(chats.public_feed_chats()),
        "upsertChatBuyAlerts" => answer(chats.update_buy_alerts(chat, now, |alerts| {
            patch!(
                alerts,
                enabled,
                token_mint,
                token_ticker,
                min_sol_lamports,
                media_file_id,
                media_type,
                set_by_telegram_id
            );
        })),
        "getChatBuyAlerts" => answer(chats.buy_alerts(chat)),
        "getEnabledChatBuyAlerts" => {
            let with_id = |(chat_id, alerts)| {
                let mut row = serde_json::to_value(alerts).unwrap();
                row["chat_id"] = json!(chat_id);
                row
            };
            Ok(chats.enabled_buy_alerts()?.into_iter().map(with_id).collect())
        }
        "migrateChatId" => answer(chats.migrate_chat(chat, args.int(1), Keep::Old)),
        _ => panic!("no Rust call for {method}"),
    }
}

fn tokens(tokens: &Tokens, now: i64, method: &str, args: &Args) -> Result<Value> {
    match method {
        "addKnownToken" => answer(tokens.add(args.text(0), args.text(1), args.to(2), now)),
        "setTokenProgramId" => answer(tokens.set_program(args.text(0), args.opt_text(1))),
        // The recorded call returns one row.
        "getKnownTokenByTicker" => answer(tokens.by_ticker(args.text(0)).map(|same| same.into_iter().next())),
        "getKnownTokenByMint" => answer(tokens.by_mint(args.text(0))),
        "getAllKnownTokens" => answer(tokens.all()),
        "removeKnownToken" => answer(tokens.remove(args.text(0))),
        "getTokenCount" => answer(tokens.count()),
        _ => panic!("no Rust call for {method}"),
    }
}

fn hold_marks(marks: &HoldMarks, now: i64, method: &str, args: &Args) -> Result<Value> {
    let wallet = args.text(0);
    match method {
        "getPrice" => answer(marks.price(wallet, args.text(1))),
        "setPrice" => answer(marks.set_price(wallet, args.text(1), args.to(2), now)),
        "listMints" => answer(marks.mints(wallet)),
        "deleteMark" => answer(marks.delete(wallet, args.text(1))),
        _ => panic!("no Rust call for {method}"),
    }
}

/// An amount that TypeScript keeps as text.
fn digits(value: &Value) -> Option<u64> {
    value.as_str().map(|digits| digits.parse().unwrap())
}

fn history(history: &History, now: i64, method: &str, args: &Args) -> Result<Value> {
    let field = |name: &str| args.field(0, name);
    let text = |name: &str| field(name).as_str().unwrap();
    match method {
        "recordSwap" => {
            let estimated = field("sponsor_cost_estimated").as_bool();
            let sponsor = estimated.map(|estimated| Sponsor {
                cost: digits(field("sponsor_cost_lamports")),
                reimbursement: digits(field("sponsor_reimbursement_lamports")),
                estimated,
            });
            let swap = NewSwap {
                signature: text("signature"),
                wallet: text("wallet"),
                input_mint: text("input_mint"),
                output_mint: text("output_mint"),
                fee_mint: field("fee_mint").as_str(),
                input_ticker: text("input_ticker"),
                output_ticker: text("output_ticker"),
                amount_in: digits(field("amount_in")).unwrap(),
                amount_out: digits(field("amount_out")),
                referral_applied: field("referral_applied").as_bool().unwrap(),
                fee_amount: digits(field("fee_amount")),
                fee_bps: field("fee_bps").as_u64().map(|bps| bps.try_into().unwrap()),
                sponsor,
                network: text("network"),
            };
            answer(history.record_swap(&swap, now))
        }
        "getSwapsByWallet" => answer(history.swaps(args.text(0))),
        "getReferralFees" => answer(history.sponsored(args.int(0), args.int(1)).map(|swaps| {
            let fields = |sponsor: Sponsor| {
                let (cost, reimbursement) = (sponsor.cost, sponsor.reimbursement);
                json!({ "sponsorCostLamports": cost, "sponsorReimbursementLamports": reimbursement,
                    "sponsorCostEstimated": sponsor.estimated })
            };
            swaps.into_iter().map(fields).collect::<Vec<_>>()
        })),
        "recordFinanceEvent" => answer(history.record_event(&FinanceEvent {
            event_id: text("eventId").into(),
            source: FinanceSource::parse(text("source")).unwrap(),
            category: FinanceCategory::parse(text("category")).unwrap(),
            kind: FinanceKind::parse(text("kind")).unwrap(),
            signature: text("signature").into(),
            account: field("account").as_str().map(str::to_string),
            mint: text("mint").into(),
            amount_raw: digits(field("amountRaw")).unwrap(),
            network_fee_lamports: digits(field("networkFeeLamports")),
            timestamp: field("timestamp").as_i64().unwrap(),
            slot: field("slot").as_u64(),
        })),
        "getFinanceEvents" => answer(history.events(args.int(0), args.int(1))),
        "ensureFinanceBackfillSource" => {
            let kind = BackfillType::parse(text("sourceType")).unwrap();
            let start = field("startTimeMs").as_i64().unwrap();
            answer(history.add_backfill(text("sourceKey"), kind, text("address"), start, now))
        }
        "getNextFinanceBackfillSource" => answer(history.next_backfill()),
        "advanceFinanceBackfillSource" => {
            answer(history.advance_backfill(args.text(0), args.opt_text(1), args.to(2), args.to(3), now))
        }
        "recordFinanceBackfillError" => answer(history.record_backfill_error(args.text(0), args.text(1), now)),
        "getFinanceBackfillProgress" => answer(history.backfill_progress()),
        "getSwapTokenStats" => answer(history.token_uses()),
        _ => panic!("no Rust call for {method}"),
    }
}

fn lightning(journal: &Journal, file: &Path, now: i64, method: &str, args: &Args) -> Result<Value> {
    let owner = |index: usize| args.text(index).parse::<u64>().unwrap();
    let all = |deposits: Result<Rows<Deposit>>| answer(deposits.map(readable));
    match method {
        // Both versions choose a random ID. The generator gives it a name afterwards.
        "quote" => {
            let deposit = journal.quote(
                &NewDeposit {
                    owner: owner(1),
                    destination: args.text(2),
                    sats: args.text(3).parse().unwrap(),
                    quoted_sol: args.text(4),
                    pay_usd: args.opt_text(5),
                    receive_usd: args.opt_text(6),
                },
                now,
            )?;
            let sql = "UPDATE lightning_deposits SET id = ? WHERE id = ?";
            Connection::open(file).unwrap().execute(sql, [args.text(0), &deposit.id]).unwrap();
            answer(Ok(Deposit { id: args.text(0).into(), ..deposit }))
        }
        "get" => answer(journal.deposit(args.text(0))),
        "active" => answer(journal.active(owner(0), now)),
        "admit" => answer(journal.admit(args.text(0), owner(1), now)),
        "cancelQuote" => answer(journal.cancel_quote(args.text(0), owner(1))),
        "update" => {
            let state = DepositState::parse(args.text(1)).unwrap();
            let order: Option<Order> = args.to(2);
            answer(journal.update(args.text(0), state, order.as_ref(), args.int(3), args.to(4)))
        }
        "due" => all(journal.due(args.int(0))),
        "notifications" => {
            let rows = journal.notifications()?.into_iter().map(|row| row.map(|(deposit, _)| deposit));
            all(Ok(rows.collect()))
        }
        "markNotified" => {
            journal.deposit(args.text(0))?.map(|deposit| journal.mark_notified(&deposit)).transpose()?;
            Ok(Value::Null)
        }
        "detachMessage" => answer(journal.detach_message(owner(0), args.to(1))),
        "rememberMessage" => answer(journal.remember_message(args.text(0), args.to(1))),
        // TypeScript only closes unknown requests.
        "unresolved" => {
            let mut deposits = readable(journal.unresolved()?);
            deposits.retain(|deposit| deposit.state == DepositState::Unknown);
            answer(Ok(deposits))
        }
        "abandonUnknown" => {
            let (id, reason) = (args.text(0), args.text(1));
            let is_unknown = journal.deposit(id)?.is_some_and(|deposit| deposit.state == DepositState::Unknown);
            if !is_unknown && !reason.trim().is_empty() {
                return Err(StoreError::Refused("Only unknown requests can be resolved"));
            }
            answer(journal.abandon(id, reason, now))
        }
        _ => panic!("no Rust call for {method}"),
    }
}

fn evm(evm: &Evm, now: i64, method: &str, args: &Args) -> Result<Value> {
    let id = |index: usize| args.text(index).parse::<i64>().unwrap();
    let user = |index: usize| args.text(index).parse::<u64>().unwrap();
    let action = || {
        let mut action = args.value(0).clone();
        action["user"] = json!(action["user"].as_str().unwrap().parse::<u64>().unwrap());
        serde_json::from_value::<Action>(action).unwrap()
    };
    let message = || {
        let mut message = args.value(0).clone();
        message["creator"] = json!(message["creator"].as_str().unwrap().parse::<u64>().unwrap());
        serde_json::from_value::<EvmMessage>(message).unwrap()
    };
    match method {
        "commandNetwork" => answer(evm.command_network(args.text(0), id(1), args.opt_text(2).and_then(Network::parse))),
        "token" => answer(evm.token(id(0))),
        "setToken" => answer(evm.set_token(id(0), args.text(1))),
        "network" => answer(evm.network(id(0))),
        "setNetwork" => answer(evm.set_network(id(0), Network::parse(args.text(1)).unwrap())),
        "action" => answer(evm.action(args.text(0))),
        "pending" => answer(evm.pending().map(readable)),
        "add" => answer(evm.add(&action())),
        "update" => answer(evm.update(&action())),
        "finish" => answer(evm.finish(&action())),
        "invite" => answer(evm.invite(args.text(0), user(1), args.text(2))),
        "invitation" => {
            answer(evm.invitation(args.text(0), user(1)).map(|body| body.map(|body| json!({ "body": body }))))
        }
        "unnotified" => answer(evm.unnotified().map(readable)),
        "notified" => answer(evm.mark_notified(args.text(0))),
        "messages" => answer(evm.messages(now).map(readable)),
        "deferMessage" => answer(evm.defer_message(&message(), now + args.int(1))),
        "message" => answer(evm.save_message(&message())),
        _ => panic!("no Rust call for {method}"),
    }
}

/// What the generator calls `dump`.
fn dump(path: &Path) -> Value {
    let conn = Connection::open(path).unwrap();
    if path.ends_with("games.sqlite") {
        // The end of the connection undoes this.
        conn.execute_batch(WITHOUT_NEW_COLUMNS).unwrap();
    }
    let texts = |sql: &str, value: &str| -> Vec<String> {
        let mut statement = conn.prepare(sql).unwrap();
        let rows = statement.query_map([value], |row| row.get::<_, String>(0)).unwrap();
        rows.map(rusqlite::Result::unwrap).collect()
    };
    let mut result = Map::new();
    let tables = "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE ? ORDER BY name";
    for table in texts(tables, "sqlite_%").into_iter().filter(|table| !NEW_TABLES.contains(&table.as_str())) {
        let columns =
            "SELECT name || ' ' || type || ' ' || \"notnull\" || ' ' || COALESCE(dflt_value, 'null') || ' ' || pk
            FROM pragma_table_info(?) ORDER BY cid";
        let indexes = "SELECT l.name || ' ' || l.\"unique\" || ' ' || l.partial || ' ' || (
                SELECT group_concat(x.name || CASE WHEN x.desc THEN ' DESC' ELSE '' END, ',')
                FROM pragma_index_xinfo(l.name) x WHERE x.key)
            FROM pragma_index_list(?) l WHERE l.origin = 'c' ORDER BY l.name";
        let cells = "SELECT CASE WHEN type = 'DATETIME' THEN '''time''' WHEN name = 'payload' THEN '(payload IS NULL)'
                ELSE 'quote(\"' || name || '\")' END
            FROM pragma_table_info(?) ORDER BY cid";
        let row = texts(cells, &table).join(" || '|' || ");
        let mut rows = texts(&format!("SELECT {row} FROM \"{table}\" WHERE ? IS NOT NULL"), "");
        rows.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let columns = texts(columns, &table);
        result.insert(table.clone(), json!({ "columns": columns, "indexes": texts(indexes, &table), "rows": rows }));
    }
    result.into()
}

/// The first difference between two dumps.
fn difference(ours: &Value, theirs: &Value) -> Option<String> {
    let (ours, theirs) = (ours.as_object().unwrap(), theirs.as_object().unwrap());
    let names = |dump: &Map<String, Value>| dump.keys().cloned().collect::<Vec<_>>();
    if names(ours) != names(theirs) {
        return Some(format!("tables {:?} and {:?}", names(ours), names(theirs)));
    }
    for (table, content) in ours {
        for part in ["columns", "indexes", "rows"] {
            let (ours, theirs) = (content[part].as_array().unwrap(), theirs[table][part].as_array().unwrap());
            if let Some(item) = ours.iter().find(|item| !theirs.contains(item)) {
                return Some(format!("{table} {part}: only Rust has {item}, TypeScript has {theirs:#?}"));
            }
            if ours != theirs {
                return Some(format!("{table} {part}: Rust has {ours:#?}, TypeScript has {theirs:#?}"));
            }
        }
    }
    None
}

type Call = Box<dyn Fn(i64, &str, &Args) -> Result<Value>>;

/// Opens a store in a directory and returns the function that runs its calls.
fn open(name: &str, directory: &Path, now: i64) -> (PathBuf, Call) {
    let path = |file: &str| directory.join(file);
    match name {
        "games" | "creations" | "stats" => {
            let store = Games::open(&path("games.sqlite"), now).unwrap();
            (path("games.sqlite"), Box::new(move |now, method, args| games(&store, now, method, args)))
        }
        "faucets" => {
            let store = Faucets::open(&path("faucets.sqlite")).unwrap();
            (path("faucets.sqlite"), Box::new(move |_, method, args| faucets(&store, method, args)))
        }
        "chats" => {
            let store = Chats::open(&path("chat-settings.sqlite")).unwrap();
            (path("chat-settings.sqlite"), Box::new(move |now, method, args| chats(&store, now, method, args)))
        }
        "tokens" => {
            let store = Tokens::open(&path("tokens.sqlite")).unwrap();
            (path("tokens.sqlite"), Box::new(move |now, method, args| tokens(&store, now, method, args)))
        }
        "history" => {
            let store = History::open(&path("transaction-history.sqlite")).unwrap();
            (path("transaction-history.sqlite"), Box::new(move |now, method, args| history(&store, now, method, args)))
        }
        "hold-marks" => {
            let store = HoldMarks::open(&path("hold-marks.sqlite")).unwrap();
            (path("hold-marks.sqlite"), Box::new(move |now, method, args| hold_marks(&store, now, method, args)))
        }
        "lightning" => {
            let file = path("lightning.sqlite");
            let store = Journal::open(&file, "test-secret").unwrap();
            store.recover().unwrap();
            (file.clone(), Box::new(move |now, method, args| lightning(&store, &file, now, method, args)))
        }
        "evm" => {
            let store = Evm::open(&path("evm.sqlite"), "31337:proxy").unwrap();
            (path("evm.sqlite"), Box::new(move |now, method, args| evm(&store, now, method, args)))
        }
        _ => panic!("no Rust store for {name}"),
    }
}

/// The bot restarts after so many steps.
const TURN: usize = 25;

/// Questions about games that the Rust bot never asks.
const UNUSED: [&str; 3] = ["getAllActivePublicGames", "getCreatorInfo", "getCreatorTelegramId"];

/// Runs steps of a trace and compares each answer. Returns the path of the file.
fn play(name: &str, directory: &Path, steps: &[Value]) -> PathBuf {
    let (path, call) = open(name, directory, 0);
    for step in steps.iter().filter(|step| !UNUSED.contains(&step[1].as_str().unwrap())) {
        let (now, method, theirs) = (step[0].as_i64().unwrap(), step[1].as_str().unwrap(), &step[3]);
        let ours = match call(now, method, &Args(&step[2])) {
            Ok(value) => value,
            Err(StoreError::Refused(reason)) => json!({ "error": reason }),
            Err(error) => json!({ "error": error.to_string().split_once(": ").unwrap().1 }),
        };
        // A payment without a result is also reserved after the end of its faucet.
        let reserves_more = method == "getReservedAmount" && ours.as_f64() > theirs.as_f64();
        assert!(same(&ours, theirs) || reserves_more, "{name} {method} {}\nours   {ours}\ntheirs {theirs}", step[2]);
    }
    path
}

fn layout(name: &str) -> Layout {
    match name {
        "games" | "creations" | "stats" => games::layout(),
        "faucets" => faucets::layout(),
        "chats" => chats::layout(),
        "tokens" => tokens::layout(),
        "history" => history::layout(),
        "hold-marks" => hold_marks::layout(),
        "lightning" => lightning::layout(Some("test-secret")),
        _ => evm::layout(),
    }
}

fn replay(name: &str, recorded: &str) {
    let recorded: Value = serde_json::from_str(recorded).unwrap();
    for trace in recorded["traces"].as_array().unwrap() {
        let directory = tempfile::tempdir().unwrap();
        let steps = trace["steps"].as_array().unwrap();
        let mut path = PathBuf::new();
        for steps in steps.chunks(TURN) {
            path = play(name, directory.path(), steps);
        }
        assert_eq!(difference(&dump(&path), &trace["dump"]), None, "{name}");
        assert_eq!(verify_state::problems(&path, &layout(name)), [""; 0], "{name}");
    }
    for upgrade in recorded["upgrades"].as_array().unwrap() {
        let directory = tempfile::tempdir().unwrap();
        let path = open(name, directory.path(), 0).0;
        std::fs::remove_file(&path).unwrap();
        let old = Connection::open(&path).unwrap();
        for sql in upgrade["sql"].as_array().unwrap() {
            old.execute_batch(sql.as_str().unwrap()).unwrap();
        }
        drop(old);
        // Twice: the second start finds nothing to upgrade.
        for _ in 0..2 {
            drop(open(name, directory.path(), 1_760_000_000_000));
            assert_eq!(difference(&dump(&path), &upgrade["dump"]), None, "{name} from {}", upgrade["commit"]);
        }
    }
}

#[test]
fn games_match_typescript() {
    replay("games", include_str!("../../fixtures/stores/games.json"));
}

#[test]
fn creations_match_typescript() {
    replay("creations", include_str!("../../fixtures/stores/creations.json"));
}

#[test]
fn stats_match_typescript() {
    replay("stats", include_str!("../../fixtures/stores/stats.json"));
}

#[test]
fn faucets_match_typescript() {
    replay("faucets", include_str!("../../fixtures/stores/faucets.json"));
}

#[test]
fn chats_match_typescript() {
    replay("chats", include_str!("../../fixtures/stores/chats.json"));
}

#[test]
fn tokens_match_typescript() {
    replay("tokens", include_str!("../../fixtures/stores/tokens.json"));
}

#[test]
fn history_matches_typescript() {
    replay("history", include_str!("../../fixtures/stores/history.json"));
}

#[test]
fn hold_marks_match_typescript() {
    replay("hold-marks", include_str!("../../fixtures/stores/hold-marks.json"));
}

#[test]
fn lightning_matches_typescript() {
    replay("lightning", include_str!("../../fixtures/stores/lightning.json"));
}

#[test]
fn evm_matches_typescript() {
    replay("evm", include_str!("../../fixtures/stores/evm.json"));
}
