//! `/leaderboard` and `/globalboard`.

use std::collections::HashMap;

use futures::{stream, StreamExt};
use timba_runtime::time::now_ms;
use timba_runtime::warn;

use super::names::quiet_name;
use super::rates::Rates;
use crate::app::App;
use crate::leaderboard::{message, named, Named, Player, Scope};
use crate::store::games::PlayerStats;
use crate::telegram::{Ctx, Outgoing};

const SHOWN: usize = 5;
const CHECKED_AT_ONCE: usize = 8;
/// How long the bot trusts what Telegram said about a member.
const MEMBERSHIP_LIFE_MS: i64 = 30 * 60 * 1000;

/// `/leaderboard`
pub async fn leaderboard(ctx: &Ctx) -> anyhow::Result<()> {
    let Some(chat) = ctx.chat().filter(|_| ctx.is_group()) else {
        ctx.reply("❌ Leaderboard is only available in group chats.").await?;
        return Ok(());
    };
    let (app, games) = (&ctx.app, &ctx.app.stores.games);
    let ranked = rank(app, games.chat_leaderboard(chat.id)?).await;
    let ids: Vec<String> = ranked.iter().map(|player| player.telegram_id.clone()).collect();
    let mut members = games.memberships(chat.id, &ids, now_ms() - MEMBERSHIP_LIFE_MS)?;
    let named = loop {
        match named(&ranked, SHOWN, CHECKED_AT_ONCE, |player| members.get(&player.telegram_id).copied()) {
            Ok(named) => break named,
            Err(unknown) => members.extend(check_members(app, chat.id, &unknown).await),
        }
    };
    show(ctx, Scope::Chat(chat.title.as_deref().unwrap_or_default()), named).await
}

/// `/globalboard`
pub async fn globalboard(ctx: &Ctx) -> anyhow::Result<()> {
    let ranked = rank(&ctx.app, ctx.app.stores.games.leaderboard()?).await;
    // Everybody can appear, so nobody is unknown.
    let named = named(&ranked, SHOWN, SHOWN, |_| Some(true)).unwrap_or_default();
    show(ctx, Scope::Global, named).await
}

/// Everybody with a finished game, the highest profit first.
async fn rank(app: &App, stats: Vec<PlayerStats>) -> Vec<Player> {
    let profits: Vec<_> = stats.iter().map(PlayerStats::net).collect();
    let rates = Rates::read(app, profits.iter().flat_map(|profit| profit.keys())).await;
    let player = |(stats, profit): (PlayerStats, _)| Player {
        win_rate: stats.win_rate(),
        telegram_id: stats.telegram_id,
        games: stats.total_games,
        wins: stats.games_won,
        net_usd: rates.dollars(&profit),
    };
    let mut players: Vec<Player> = stats.into_iter().zip(profits).map(player).collect();
    players.sort_by(|left, right| right.net_usd.total_cmp(&left.net_usd));
    players
}

/// Asks Telegram who is in a chat, and remembers the clear answers.
async fn check_members(app: &App, chat_id: i64, players: &[&Player]) -> HashMap<String, bool> {
    let check = |player: &Player| {
        let id = player.telegram_id.clone();
        async move {
            // The statistics keep the address of a wallet without a Telegram account.
            let Ok(telegram_id) = id.parse() else { return (id, false, true) };
            match app.tg.is_chat_member(chat_id, telegram_id).await {
                Ok(is_member) => (id, is_member, true),
                Err(error) => {
                    warn!("Could not check a member of chat {chat_id}: {error}");
                    (id, false, error.code() == Some(400))
                }
            }
        }
    };
    let checks: Vec<_> = players.iter().map(|player| check(player)).collect();
    let answers: Vec<(String, bool, bool)> = stream::iter(checks).buffer_unordered(CHECKED_AT_ONCE).collect().await;
    let clear: Vec<(String, bool)> =
        answers.iter().filter(|answer| answer.2).map(|(id, is, _)| (id.clone(), *is)).collect();
    if let Err(error) = app.stores.games.save_memberships(chat_id, &clear, now_ms()) {
        warn!("Could not remember the members of chat {chat_id}: {error}");
    }
    answers.into_iter().map(|(id, is_member, _)| (id, is_member)).collect()
}

async fn show(ctx: &Ctx, scope: Scope<'_>, players: Vec<&Player>) -> anyhow::Result<()> {
    let chat_id = ctx.chat_id().filter(|_| ctx.is_group());
    let mut named = Vec::new();
    for player in players {
        named.push(Named { name: quiet_name(&ctx.app, chat_id, &player.telegram_id).await, player: player.clone() });
    }
    ctx.reply(Outgoing::html(message(scope, &named, SHOWN))).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::super::testing::{app_with_prices, damage, name, play, GROUP};
    use super::*;
    use crate::testing::TestApp;

    const DAY: i64 = 1_766_102_520_000;

    fn answer_member(test: &TestApp, id: u64, status: &str, extra: Value) {
        let mut member = json!({ "status": status, "user": { "id": id, "is_bot": false, "first_name": "Zed" } });
        member.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        test.tg.answer("getChatMember", Ok(json!({ "ok": true, "result": member })));
    }

    fn sent(test: &TestApp) -> String {
        test.tg.calls("sendMessage").pop().unwrap()["text"].as_str().unwrap().into()
    }

    fn asked(test: &TestApp) -> Vec<u64> {
        test.tg.calls("getChatMember").iter().map(|call| call["user_id"].as_u64().unwrap()).collect()
    }

    #[tokio::test]
    async fn a_group_ranks_its_members_by_profit() {
        let test = app_with_prices();
        name(&test, 7, "@alice");
        // User 7 wins 3 dollars and user 8 wins 1.5. Users 9 and 10 only lose.
        play(&test, 1, &[7, 8, 9], Some(7), DAY);
        play(&test, 2, &[8, 10], Some(8), DAY);
        play(&test, 3, &[8, 10], Some(8), DAY);
        // The rank is 7, 8, 9, 10.
        answer_member(&test, 7, "creator", json!({}));
        answer_member(&test, 8, "restricted", json!({ "is_member": true }));
        answer_member(&test, 9, "restricted", json!({ "is_member": false }));
        test.tg.refuse("getChatMember", 400, "Bad Request: user not found");
        // The name of user 8.
        answer_member(&test, 8, "member", json!({}));
        leaderboard(&test.message("/lb", true)).await.unwrap();
        assert_eq!(
            sent(&test),
            "🏆 <b>Group</b> [30D]\n\n1. 🥇 <b>@\u{2060}alice</b>\n+$3.00 • 1 win • 0 losses • 100% WR\n\n\
             2. 🥈 <b>Zed</b>\n+$1.50 • 2 wins • 1 loss • 66.7% WR\n\n<b>Highlights</b>\n• Most games played: <b>Zed</b> (3)"
        );
        assert_eq!(asked(&test), [7, 8, 9, 10, 8]);
        // The bot remembers all of this for half an hour.
        let later = |milliseconds: u32| {
            let sql = format!("UPDATE chat_membership_cache SET checked_at = checked_at - {milliseconds}");
            damage(&test, "games.sqlite", &sql);
        };
        later(1_740_000);
        leaderboard(&test.message("/lb", true)).await.unwrap();
        assert_eq!(asked(&test).len(), 5);
        later(60_001);
        for id in 7..=10 {
            answer_member(&test, id, "member", json!({}));
        }
        leaderboard(&test.message("/lb", true)).await.unwrap();
        assert_eq!(asked(&test)[5..9], [7, 8, 9, 10]);
    }

    #[tokio::test]
    async fn a_wallet_without_an_account_is_in_no_group() {
        let test = app_with_prices();
        name(&test, 7, "@alice");
        let game = play(&test, 1, &[7, 8], Some(7), DAY).to_base58();
        let games = &test.app.stores.games;
        games.save_player("5tranger", "5tranger", None).unwrap();
        games.save_participant(&game, "5tranger", "5tranger", None, true, DAY).unwrap();
        answer_member(&test, 7, "member", json!({}));
        answer_member(&test, 8, "left", json!({}));
        leaderboard(&test.message("/lb", true)).await.unwrap();
        assert!(sent(&test).contains("alice") && !sent(&test).contains("5tranger"), "{}", sent(&test));
        assert_eq!(asked(&test).len(), 2, "Telegram does not know the wallet");
        let known = games.memberships(GROUP, &["5tranger".to_string()], 0).unwrap();
        assert_eq!(known.get("5tranger"), Some(&false));
    }

    #[tokio::test]
    async fn a_failed_check_is_not_an_answer() {
        let test = app_with_prices();
        play(&test, 1, &[7, 8], Some(7), DAY);
        test.tg.limit("getChatMember", 100);
        answer_member(&test, 8, "left", json!({}));
        leaderboard(&test.message("/lb", true)).await.unwrap();
        assert!(sent(&test).ends_with("No statistics available yet - play a coinflip to appear here."));
        answer_member(&test, 7, "administrator", json!({}));
        name(&test, 7, "@alice");
        leaderboard(&test.message("/lb", true)).await.unwrap();
        assert!(sent(&test).contains("@\u{2060}alice"));
        assert_eq!(asked(&test), [7, 8, 7]);
        let ids = ["7".to_string(), "8".to_string()];
        let known = test.app.stores.games.memberships(GROUP, &ids, 0).unwrap();
        assert_eq!((known.get("7"), known.get("8")), (Some(&true), Some(&false)));
    }

    #[tokio::test]
    async fn a_private_chat_has_no_leaderboard() {
        let test = app_with_prices();
        leaderboard(&test.message("/lb", false)).await.unwrap();
        assert_eq!(sent(&test), "❌ Leaderboard is only available in group chats.");
    }

    #[tokio::test]
    async fn the_global_board_ranks_everybody() {
        let test = app_with_prices();
        globalboard(&test.message("/gb", false)).await.unwrap();
        assert!(sent(&test).starts_with("🌐 <b>Global Leaderboard</b> [30D]\n\nNo statistics"));
        play(&test, 1, &[7, 8], Some(8), DAY);
        test.app.stores.games.save_player("5tranger", "5tranger", None).unwrap();
        test.app
            .stores
            .games
            .save_participant(&timba_protocol::Address([1; 32]).to_base58(), "5tranger", "5tranger", None, true, DAY)
            .unwrap();
        globalboard(&test.message("/gb", false)).await.unwrap();
        assert_eq!(
            sent(&test),
            "🌐 <b>Global Leaderboard</b> [30D]\n\n1. 🥇 <b>Player 8</b>\n+$1.50 • 1 win • 0 losses • 100% WR\n\n\
             2. 🥈 <b>Wallet 5tranger</b>\n-$1.50 • 0 wins • 1 loss • 0% WR\n\n\
             3. 🥉 <b>Player 7</b>\n-$1.50 • 0 wins • 1 loss • 0% WR"
        );
        assert!(asked(&test).is_empty());
    }

    #[tokio::test]
    async fn a_board_works_without_the_memory_of_members() {
        let test = app_with_prices();
        name(&test, 7, "@alice");
        play(&test, 1, &[7, 8], Some(7), DAY);
        damage(
            &test,
            "games.sqlite",
            "CREATE TRIGGER full BEFORE INSERT ON chat_membership_cache BEGIN SELECT RAISE(ABORT, 'full'); END",
        );
        for id in [7, 8] {
            answer_member(&test, id, "member", json!({}));
        }
        leaderboard(&test.message("/lb", true)).await.unwrap();
        assert!(sent(&test).contains("alice</b>\n+$1.50 • 1 win"), "{}", sent(&test));
    }
}
