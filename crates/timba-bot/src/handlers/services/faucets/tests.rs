use std::time::Duration;

use rusqlite::Connection;
use serde_json::{json, Value};
use timba_runtime::solana::rpc::RpcError;
use timba_runtime::solana::token::TOKEN_PROGRAM_ID;

use super::*;
use crate::store::chats::ChatToken;
use crate::telegram::patience;
use crate::testing::{message, test_app, TestApp};
use crate::tokens::registry::USDC_MINT;
use crate::wallet::testing::{message as sent_message, mint_data, refusal, status, token_data};

const GROUP: i64 = -100;
const SOL: u64 = 1_000_000_000;
const CREATOR: u64 = 7;

/// A test with a funded creator, who is the user of every plain message.
fn world() -> TestApp {
    let test = test_app();
    test.chain.fund(&test.app.wallet.address(CREATOR).unwrap(), SOL);
    test
}

async fn hold_usdc(test: &TestApp, user: u64, amount: u64) {
    test.chain.set_account(&USDC_MINT, &TOKEN_PROGRAM_ID, 1, &mint_data(6));
    let owner = test.app.wallet.address(user).unwrap();
    let account = test.app.wallet.token_seat(&owner, &USDC_MINT, &owner).await.unwrap().address;
    test.chain.set_account(&account, &TOKEN_PROGRAM_ID, 2_039_280, &token_data(&USDC_MINT, &owner, amount, None));
}

fn texts(test: &TestApp, method: &str) -> Vec<String> {
    test.tg.calls(method).iter().map(|call| call["text"].as_str().unwrap_or_default().to_string()).collect()
}

fn last(test: &TestApp, method: &str) -> String {
    texts(test, method).pop().unwrap_or_default()
}

async fn faucet(ctx: &Ctx) -> anyhow::Result<()> {
    super::faucet(ctx, ctx.message().unwrap()).await
}

/// The last message after a command in the group.
async fn answer_to(test: &TestApp, command: &str) -> String {
    faucet(&test.message(command, true)).await.unwrap();
    last(test, "sendMessage")
}

/// An open faucet of user 7 in the group, whose message is 5, like the one of every press.
async fn open(test: &TestApp, command: &str) -> i64 {
    faucet(&test.message(command, true)).await.unwrap();
    let created = test.app.stores.faucets.created_by(GROUP, 5).unwrap().unwrap();
    test.app.stores.faucets.set_message(created.id, 5).unwrap();
    // The next command is another one.
    edit(test, "DELETE FROM faucet_commands");
    created.id
}

fn press(test: &TestApp, user: u64) -> Ctx {
    let from = json!({ "id": user, "is_bot": false, "first_name": format!("User {user}") });
    test.ctx(json!({ "update_id": 1, "callback_query": {
        "id": "cb1", "from": from, "chat_instance": "1", "data": "x", "message": message(5, "menu", true),
    }}))
}

async fn claim(test: &TestApp, id: i64, user: u64) {
    claim_faucet(&press(test, user), id as u64).await.unwrap();
}

fn alert(test: &TestApp) -> Option<String> {
    let answer = test.tg.calls("answerCallbackQuery").pop().unwrap();
    answer["show_alert"].as_bool().map(|_| answer["text"].as_str().unwrap().to_string())
}

fn edit(test: &TestApp, sql: &str) {
    Connection::open(test.dir.path().join("faucets.sqlite")).unwrap().execute_batch(sql).unwrap();
}

/// The state of a claim, and whether its message is still to be sent.
fn claim_state(test: &TestApp, id: i64, user: u64) -> (ClaimStatus, bool) {
    let claim = test.app.stores.faucets.claim(id, user).unwrap().unwrap();
    (claim.status, claim.needs_notification)
}

fn faucet_status(test: &TestApp, id: i64) -> FaucetStatus {
    test.app.stores.faucets.faucet(id).unwrap().unwrap().status
}

/// One run of the job, to the end of the work that it starts.
async fn job(test: &TestApp) {
    expire_faucets(test.app.clone()).await.unwrap();
    assert!(test.app.tasks.wait_idle(Duration::from_secs(600)).await);
    assert!(test.app.states.services.faucets.running().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_command_that_makes_no_sense_gets_an_explanation() {
    let test = world();
    let usage = "Usage: <code>/faucet &lt;amount&gt; [USD|TOKEN] [users]</code>";
    let help = format!(
        "{usage}\nExamples: <code>/faucet $1 4</code>, <code>/faucet 1 USD 4</code>, <code>/faucet 1 TIMBA 4</code>"
    );
    assert_eq!(answer_to(&test, "/faucet").await, help);
    assert_eq!(answer_to(&test, "/faucet x SOL").await, usage);
    assert_eq!(answer_to(&test, "/faucet 1 SOL 0").await, "❌ Faucet Players must be between 1-100.");
    assert_eq!(answer_to(&test, "/faucet 1 SOL 101").await, "❌ Faucet Players must be between 1-100.");
    let too_large = "❌ The total faucet amount is too large.";
    assert_eq!(answer_to(&test, "/faucet 9007199.254740992 SOL 1").await, too_large);
    assert_eq!(answer_to(&test, "/faucet 9223372036 SOL 100").await, too_large);
    let poor = "❌ Not enough SOL. The faucet needs the full amount for all 4 claims.";
    assert_eq!(answer_to(&test, "/faucet 0.250000001 SOL").await, poor);
    test.chain.rpc.on(|_, method, _| (method == "getBalance").then(|| Err(RpcError::json_rpc(-32602, "no"))));
    let unread = "❌ Could not verify your balance. Please try again.";
    assert_eq!(answer_to(&test, "/faucet 0.1 SOL").await, unread);
    let sent = test.tg.calls("sendMessage");
    assert!(sent.iter().all(|call| call["ephemeral_message_parameters"]["receiver_user_id"] == 7), "{sent:?}");
    assert_eq!(test.app.stores.faucets.faucet(1).unwrap(), None);

    let mut channel = message(5, "/faucet 0.1 SOL", true);
    channel["sender_chat"] = json!({ "id": GROUP, "type": "supergroup", "title": "Group" });
    let channel = test.ctx(json!({ "update_id": 1, "message": channel }));
    assert!(faucet(&channel).await.unwrap_err().to_string().contains("did not say who you are"));
}

#[tokio::test(start_paused = true)]
async fn a_faucet_reserves_its_whole_amount() {
    let test = world();
    let id = open(&test, "/faucet 0.25 SOL").await;
    let sent = test.tg.calls("sendMessage").pop().unwrap();
    assert_eq!(sent["reply_parameters"]["message_id"], 5);
    assert_eq!(sent["parse_mode"], "HTML");
    let text = "🚰 <b>Collect 0.25 SOL</b>\n\nRemaining: <b>1/1 SOL</b>\nCollected by: <b>0/4 users</b>\n⬜⬜⬜⬜";
    assert_eq!(sent["text"], text);
    let made = test.app.stores.faucets.faucet(id).unwrap().unwrap();
    assert_eq!(made.creator_display_name.as_deref(), Some("@alice"));
    assert_eq!((made.amount_per_claim, made.max_claims, made.is_sol), (SOL / 4, 4, true));
    assert_eq!(made.token_mint, "SOL");
    assert_eq!(made.expires_at - made.created_at, 24 * 60 * 60 * 1000);

    let poor = "❌ Not enough SOL. The faucet needs the full amount for all 1 claims.";
    assert_eq!(answer_to(&test, "/faucet 0.000000001 SOL 1").await, poor);
    cancel_faucet(&press(&test, CREATOR), id as u64).await.unwrap();
    assert!(answer_to(&test, "/rain 1 SOL 1").await.contains("Collect 1 SOL"), "the tokens are free again");
}

#[tokio::test(start_paused = true)]
async fn dollars_buy_a_share() {
    let test = world();
    hold_usdc(&test, CREATOR, 5_000_000).await;
    test.http.json("/price/v3", 200, json!({ USDC_MINT.to_base58(): { "usdPrice": 1.0, "decimals": 6 } }));
    let token = ChatToken {
        chat_id: GROUP,
        token_mint: USDC_MINT.to_base58(),
        token_ticker: "USDC".into(),
        set_by_telegram_id: "7".into(),
        set_at: 1,
    };
    test.app.stores.chats.set_default_token(&token).unwrap();
    assert!(answer_to(&test, "/faucet $1.50 2").await.starts_with("🚰 <b>Collect $1.50 worth of USDC</b>\n"));
    edit(&test, "DELETE FROM faucets; DELETE FROM faucet_commands");
    let text = answer_to(&test, "/faucet  1 USD 4").await;
    assert!(text.starts_with("🚰 <b>Collect $1 worth of USDC</b>\n\nRemaining: <b>4/4 USDC</b>"), "{text}");
}

#[tokio::test(start_paused = true)]
async fn the_same_command_creates_one_faucet() {
    let test = world();
    let command = "/faucet 0.1 SOL 2";
    for _ in 0..2 {
        faucet(&test.message(command, true)).await.unwrap();
    }
    assert_eq!(test.tg.calls("sendMessage").len(), 1);
    assert_eq!(test.app.stores.faucets.faucet(2).unwrap(), None);
    let created = || test.app.stores.faucets.created_by(GROUP, 5).unwrap().unwrap();
    assert_eq!(created().message_id, Some(1001));

    // The bot stopped before it sent the message.
    edit(&test, "UPDATE faucets SET message_id = NULL");
    faucet(&test.message(command, true)).await.unwrap();
    assert_eq!((created().id, created().message_id), (1, Some(1002)));
    edit(&test, "UPDATE faucets SET message_id = NULL, status = 'cancelled'");
    faucet(&test.message(command, true)).await.unwrap();
    assert_eq!(test.tg.calls("sendMessage").len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_faucet_without_a_message_reserves_nothing() {
    let test = world();
    test.tg.refuse("sendMessage", 403, "bot was kicked");
    assert!(faucet(&test.message("/faucet 1 SOL 1", true)).await.is_err());
    assert_eq!(faucet_status(&test, 1), FaucetStatus::Cancelled);
    edit(&test, "DELETE FROM faucet_commands");

    // The bot stopped before it sent the message, and the command never came again.
    let id = open(&test, "/faucet 1 SOL 1").await;
    edit(&test, "UPDATE faucets SET message_id = NULL, created_at = created_at - 340000");
    job(&test).await;
    assert_eq!(faucet_status(&test, id), FaucetStatus::Active);
    edit(&test, "UPDATE faucets SET created_at = created_at - 21000");
    job(&test).await;
    assert_eq!(faucet_status(&test, id), FaucetStatus::Cancelled);
}

#[tokio::test(start_paused = true)]
async fn everyone_collects_once() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));
    let paid = sent_message(&test.chain.payments()[0]);
    assert_eq!(paid.instructions[0].data[4..], (SOL / 10).to_le_bytes());
    assert!(paid.static_keys.contains(&test.app.wallet.address(8).unwrap()));
    assert_eq!(alert(&test), None);
    assert_eq!(last(&test, "sendMessage"), "🚰 You collected <b>0.1 SOL</b> from <b>@alice</b>.");
    assert_eq!(test.tg.calls("sendMessage").pop().unwrap()["chat_id"], 8);
    let shown = "🚰 <b>Collect 0.1 SOL</b>\n\nRemaining: <b>0.1/0.2 SOL</b>\nCollected by: <b>1/2 users</b>\n\
        Collectors: <a href=\"tg://user?id=8\">User 8</a>\n🟩🟩⬜⬜";
    assert_eq!(last(&test, "editMessageText"), shown);

    claim(&test, id, 8).await;
    assert_eq!(alert(&test).unwrap(), "You already collected from this faucet.");
    claim(&test, id, CREATOR).await;
    assert_eq!(alert(&test).unwrap(), "You cannot collect your own faucet.");
    cancel_faucet(&press(&test, 8), id as u64).await.unwrap();
    assert_eq!(alert(&test).unwrap(), "Only the faucet creator can cancel it.");

    claim(&test, id, 9).await;
    assert_eq!(test.chain.payments().len(), 2);
    assert!(last(&test, "editMessageText").ends_with("🟩🟩🟩🟩\n\n✅ Completed"));
    assert_eq!(test.tg.calls("editMessageText").pop().unwrap()["reply_markup"]["inline_keyboard"], json!([]));
    claim(&test, id, 10).await;
    assert_eq!(alert(&test).unwrap(), "This faucet is no longer active.");
    cancel_faucet(&press(&test, CREATOR), id as u64).await.unwrap();
    assert_eq!(alert(&test).unwrap(), "This faucet is no longer active.");
}

#[tokio::test(start_paused = true)]
async fn a_token_faucet_pays_tokens() {
    let test = world();
    hold_usdc(&test, CREATOR, 5_000_000).await;
    let id = open(&test, "/faucet 2.5 USDC 2").await;
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));
    let paid = sent_message(&test.chain.payments()[0]);
    let transfer = &paid.instructions.last().unwrap().data;
    assert_eq!(transfer[1..9], 2_500_000u64.to_le_bytes());
}

#[tokio::test(start_paused = true)]
async fn only_the_button_under_the_faucet_works() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    claim_faucet(&press(&test, 8), 99).await.unwrap();
    assert_eq!(alert(&test).unwrap(), "This faucet no longer exists.");
    claim_faucet(&press(&test, 8), u64::MAX).await.unwrap();
    assert_eq!(alert(&test).unwrap(), "This faucet no longer exists.");
    cancel_faucet(&press(&test, 8), 99).await.unwrap();
    assert_eq!(alert(&test).unwrap(), "This faucet no longer exists.");
    for message_id in [Some(6), None] {
        match message_id {
            Some(message_id) => test.app.stores.faucets.set_message(id, message_id).unwrap(),
            None => edit(&test, "UPDATE faucets SET message_id = NULL"),
        }
        claim(&test, id, 8).await;
        assert_eq!(alert(&test).unwrap(), "This faucet button is no longer valid.");
    }
    assert!(test.chain.sent().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_second_press_waits_for_the_first() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 1").await;
    test.chain.land(Duration::from_secs(5), status("confirmed", Value::Null));
    let other = async {
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Submitted, false));
        claim(&test, id, 8).await;
        assert_eq!(alert(&test), None);
        claim(&test, id, 9).await;
        assert_eq!(alert(&test).unwrap(), "This faucet has already been fully collected.");
        cancel_faucet(&press(&test, CREATOR), id as u64).await.unwrap();
        assert_eq!(alert(&test).unwrap(), "A claim is processing. Try cancelling again in a moment.");
        // The job leaves the claim to the task that pays it.
        expire_faucets(test.app.clone()).await.unwrap();
        assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Submitted, false));
        edit(&test, "UPDATE faucet_claims SET status = 'processing', updated_at = 1");
        expire_faucets(test.app.clone()).await.unwrap();
        assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Processing, false));
    };
    tokio::join!(claim(&test, id, 8), other);
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));
    assert_eq!(test.chain.payments().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn an_expired_payment_is_signed_again() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 1").await;
    test.chain.lose();
    test.chain.change(|settings| settings.blockhash_life = 20);
    let network = async {
        while test.chain.payments().len() < 2 {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let claim = test.app.stores.faucets.claim(id, 8).unwrap().unwrap();
        test.chain.set_status(claim.transaction_signature.as_deref().unwrap(), status("confirmed", Value::Null));
    };
    tokio::join!(claim(&test, id, 8), network);
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));
    assert_eq!(test.chain.payments().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_payment_without_a_result_locks_its_claim() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    test.chain.lose();
    test.chain.change(|settings| settings.blockhash_life = 1_000);
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Submitted, false));
    assert_eq!(texts(&test, "sendMessage").len(), 1, "only the faucet itself");
    claim(&test, id, 8).await;
    assert_eq!(alert(&test), None);
    job(&test).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Submitted, false));

    let signature = test.app.stores.faucets.claim(id, 8).unwrap().unwrap().transaction_signature.unwrap();
    test.chain.set_status(&signature, status("confirmed", Value::Null));
    job(&test).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));
    assert_eq!(test.chain.payments().len(), 1, "always the same transaction");
    assert_eq!(last(&test, "sendMessage"), "🚰 You collected <b>0.1 SOL</b> from <b>@alice</b>.");
    assert!(last(&test, "editMessageText").contains("Collected by: <b>1/2 users</b>"));
}

#[tokio::test(start_paused = true)]
async fn a_lost_payment_frees_its_claim() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 1").await;
    test.chain.lose();
    test.chain.change(|settings| settings.blockhash_life = 200);
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Submitted, false));
    tokio::time::sleep(Duration::from_secs(60)).await;
    // The bot was off for 23 hours.
    edit(&test, "UPDATE faucet_claims SET updated_at = updated_at - 82800000");
    job(&test).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    test.chain.land(Duration::ZERO, status("confirmed", Value::Null));
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));
}

#[tokio::test(start_paused = true)]
async fn a_missing_payment_proves_nothing_after_a_day() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 1").await;
    test.chain.lose();
    test.chain.change(|settings| settings.blockhash_life = 200);
    claim(&test, id, 8).await;
    tokio::time::sleep(Duration::from_secs(60)).await;
    let sent = test.chain.sent().len();
    edit(&test, "UPDATE faucet_claims SET updated_at = updated_at - 86400000");
    job(&test).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Submitted, false), "nobody can claim twice");
    assert_eq!(test.chain.sent().len(), sent, "an old payment is not sent again");

    let signature = test.app.stores.faucets.claim(id, 8).unwrap().unwrap().transaction_signature.unwrap();
    test.chain.set_status(&signature, status("finalized", Value::Null));
    job(&test).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));
}

#[tokio::test(start_paused = true)]
async fn a_payment_that_the_creator_cannot_afford_on_the_chain_ends_the_faucet() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    let failure = json!({ "InsufficientFundsForRent": { "account_index": 0 } });
    test.chain.land(Duration::ZERO, status("finalized", failure));
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    assert_eq!(faucet_status(&test, id), FaucetStatus::Empty);
}

#[tokio::test(start_paused = true)]
async fn an_empty_wallet_ends_the_faucet() {
    let test = world();
    let empty = "🚰 This faucet is empty. The creator no longer has enough SOL.";
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    test.chain.fund(&test.app.wallet.address(CREATOR).unwrap(), SOL / 10 - 1);
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    assert_eq!(faucet_status(&test, id), FaucetStatus::Empty);
    assert_eq!(last(&test, "sendMessage"), empty);
    assert_eq!(test.tg.calls("sendMessage").pop().unwrap()["ephemeral_message_parameters"], Value::Null);
    assert!(last(&test, "editMessageText").ends_with("⬜⬜⬜⬜\n\n🚰 Empty"));
    assert!(test.chain.sent().is_empty());

    // The network sees it first.
    test.chain.fund(&test.app.wallet.address(CREATOR).unwrap(), SOL);
    let logs = ["Transfer: insufficient lamports 1, need 5"];
    let rent = json!({ "InsufficientFundsForRent": { "account_index": 0 } });
    let refusals = [
        refusal(json!({ "InstructionError": [0, { "Custom": 1 }] }), &logs),
        refusal(rent, &[]),
        refusal(json!("InsufficientFundsForFee"), &[]),
        refusal(
            json!({ "InstructionError": [0, { "Custom": 1 }] }),
            &["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1"],
        ),
    ];
    for refusal in refusals {
        let id = open(&test, "/faucet 0.1 SOL 2").await;
        for _ in 0..3 {
            test.chain.rpc.push("sendTransaction", Err(refusal.clone()));
        }
        // The chat does not hear about it when Telegram fails.
        test.tg.refuse("sendMessage", 403, "bot was kicked");
        claim(&test, id, 8).await;
        assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
        assert_eq!(faucet_status(&test, id), FaucetStatus::Empty);
    }
    assert_eq!(texts(&test, "sendMessage").iter().filter(|text| *text == empty).count(), 5);
}

#[tokio::test(start_paused = true)]
async fn a_small_share_needs_a_wallet_with_sol() {
    let test = world();
    let wallet = test.app.wallet.address(8).unwrap();
    let id = open(&test, "/faucet 0.0005 SOL 2").await;
    for (lamports, missing) in [(0, "0.000391"), (390_879, "0.000001")] {
        test.chain.fund(&wallet, lamports);
        claim(&test, id, 8).await;
        assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
        let sent = test.tg.calls("sendMessage").pop().unwrap();
        let text = format!(
            "💰 This share is too small for your wallet. Add {missing} SOL to it with /deposit, then collect again."
        );
        assert_eq!(
            (&sent["text"], &sent["ephemeral_message_parameters"]["receiver_user_id"]),
            (&json!(text), &json!(8))
        );
    }
    assert!(test.chain.sent().is_empty());
    assert_eq!(faucet_status(&test, id), FaucetStatus::Active);
    test.chain.fund(&wallet, 390_880);
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));

    // The least that an empty wallet can take.
    let id = open(&test, "/faucet 0.00089088 SOL 2").await;
    claim(&test, id, 9).await;
    assert_eq!(claim_state(&test, id, 9), (ClaimStatus::Paid, false));
}

#[tokio::test(start_paused = true)]
async fn a_claimant_without_sol_does_not_end_the_faucet() {
    let test = world();
    let wallet = test.app.wallet.address(8).unwrap();
    test.chain.fund(&wallet, SOL);
    let id = open(&test, "/faucet 0.0005 SOL 2").await;
    // The wallet is empty again when the payment arrives.
    let refused = refusal(json!({ "InsufficientFundsForRent": { "account_index": 1 } }), &[]);
    (0..3).for_each(|_| test.chain.rpc.push("sendTransaction", Err(refused.clone())));
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    assert_eq!(faucet_status(&test, id), FaucetStatus::Active);
    let failed = "❌ Payment failed. Your faucet slot was released; please try again.";
    assert_eq!(last(&test, "sendMessage"), failed);

    // The chain says it later.
    test.chain.lose();
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Submitted, false));
    let signature = test.app.stores.faucets.claim(id, 8).unwrap().unwrap().transaction_signature.unwrap();
    let failure = json!({ "InsufficientFundsForRent": { "account_index": 1 } });
    test.chain.set_status(&signature, status("finalized", failure));
    job(&test).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    assert_eq!(faucet_status(&test, id), FaucetStatus::Active);

    test.chain.rpc.on(move |_, method, params| {
        (method == "getBalance" && params[0] == wallet.to_base58()).then(|| Err(RpcError::json_rpc(-32602, "no")))
    });
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    assert_eq!(last(&test, "sendMessage"), "❌ Could not verify your balance. Please try again.");
    assert_eq!(faucet_status(&test, id), FaucetStatus::Active);
}

#[tokio::test(start_paused = true)]
async fn a_failed_claim_can_be_tried_again() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 1").await;
    let refused = refusal(json!({ "InstructionError": [0, "InvalidArgument"] }), &[]);
    for _ in 0..3 {
        test.chain.rpc.push("sendTransaction", Err(refused.clone()));
    }
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    let failed = "❌ Payment failed. Your faucet slot was released; please try again.";
    assert_eq!(last(&test, "sendMessage"), failed);
    let private = &test.tg.calls("sendMessage").pop().unwrap()["ephemeral_message_parameters"];
    assert_eq!(private["receiver_user_id"], 8);

    for _ in 0..8 {
        test.chain.rpc.push("getBalance", Err(RpcError::json_rpc(-32602, "no")));
    }
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    assert_eq!(last(&test, "sendMessage"), "❌ Could not verify the faucet balance. Please try again.");
    assert_eq!(faucet_status(&test, id), FaucetStatus::Active);

    while claim_state(&test, id, 8).0 == ClaimStatus::Failed {
        claim(&test, id, 8).await;
    }
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));
    assert_eq!(test.chain.payments().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_payment_needs_the_scale_of_the_faucet() {
    let test = world();
    hold_usdc(&test, CREATOR, 5_000_000).await;
    let id = open(&test, "/faucet 1 USDC 2").await;
    test.chain.set_account(&USDC_MINT, &TOKEN_PROGRAM_ID, 1, &mint_data(5));
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    assert!(test.chain.sent().is_empty());
    assert_eq!(faucet_status(&test, id), FaucetStatus::Active);
}

#[tokio::test(start_paused = true)]
async fn a_claim_that_cannot_be_saved_is_not_paid() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 1").await;
    edit(&test, "DROP TABLE faucet_transactions");
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Failed, false));
    assert!(test.chain.sent().is_empty());
}

#[tokio::test]
async fn the_message_of_a_faucet_shows_its_state() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 1").await;
    test.tg.refuse("editMessageText", 400, "Bad Request: message is not modified");
    show(&test.app, id).await.unwrap();
    test.tg.refuse("editMessageText", 400, "Bad Request: message to edit not found");
    assert!(show(&test.app, id).await.is_err());
    edit(&test, "DROP TABLE faucets");
    assert!(show(&test.app, id).await.is_err());
    render(&test.app, id).await;
    assert_eq!(test.tg.calls("editMessageText").len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_faucet_moves_with_its_group() {
    const HALL: i64 = -200;
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    claim(&test, id, 8).await;
    let edits = test.tg.calls("editMessageText").len();
    let store = &test.app.stores.faucets;
    let place = || place(&store.faucet(id).unwrap().unwrap());
    store.migrate_chat(GROUP, HALL).unwrap();
    show(&test.app, id).await.unwrap();
    claim(&test, id, 9).await;
    assert_eq!(alert(&test).unwrap(), "This faucet button is no longer valid.");
    assert_eq!((place(), test.tg.calls("editMessageText").len()), (None, edits), "the old number means nothing");

    let sent = test.tg.calls("sendMessage").len();
    test.tg.refuse("sendMessage", 409, "try later");
    job(&test).await;
    assert_eq!((faucet_status(&test, id), place()), (FaucetStatus::Active, None));
    job(&test).await;
    job(&test).await;
    let sent = test.tg.calls("sendMessage").split_off(sent);
    assert_eq!(sent.len(), 2, "one message is enough: {sent:?}");
    assert_eq!(sent[1]["chat_id"], HALL);
    assert!(sent[1]["text"].as_str().unwrap().contains("Collected by: <b>1/2 users</b>"), "{sent:?}");
    assert_eq!(place().unwrap().chat_id, HALL);
    show(&test.app, id).await.unwrap();
    assert_eq!(test.tg.calls("editMessageText").len(), edits + 1);
}

#[tokio::test(start_paused = true)]
async fn a_faucet_ends_when_its_new_chat_refuses_it() {
    let test = world();
    for (code, commands) in [(400, "/faucet 0.1 SOL 1"), (403, "/faucet 0.2 SOL 1")] {
        let id = open(&test, commands).await;
        test.app.stores.faucets.migrate_chat(GROUP, -200).unwrap();
        test.tg.refuse("sendMessage", code, "no rights to send");
        job(&test).await;
        assert_eq!(faucet_status(&test, id), FaucetStatus::Cancelled);
    }
}

#[tokio::test(start_paused = true)]
async fn a_faucet_ends_after_a_day() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    job(&test).await;
    assert_eq!(faucet_status(&test, id), FaucetStatus::Active);
    edit(&test, "UPDATE faucets SET expires_at = created_at");
    claim(&test, id, 8).await;
    assert_eq!(alert(&test).unwrap(), "This faucet has expired.");
    assert!(last(&test, "editMessageText").ends_with("⌛ Expired"));

    let id = open(&test, "/faucet 0.1 SOL 2").await;
    edit(&test, "UPDATE faucets SET expires_at = created_at");
    test.tg.refuse("editMessageText", 400, "message to edit not found");
    test.tg.refuse("editMessageText", 400, "message is not modified");
    job(&test).await;
    assert_eq!(faucet_status(&test, id), FaucetStatus::Expired);
    assert_eq!(test.tg.calls("editMessageText").len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_faucet_shows_its_claims_after_an_outage() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    for _ in 0..4 {
        test.tg.answer("editMessageText", Err(TgError::NoAnswer { method: "x".into(), reason: "reset".into() }));
    }
    claim(&test, id, 8).await;
    assert_eq!(test.tg.calls("editMessageText").len(), 4);
    job(&test).await;
    assert!(last(&test, "editMessageText").contains("Collected by: <b>1/2 users</b>"));
    job(&test).await;
    assert_eq!(test.tg.calls("editMessageText").len(), 5);
}

#[tokio::test(start_paused = true)]
async fn a_claim_waits_one_minute_for_a_busy_telegram() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    test.tg.limit("editMessageText", 40);
    test.tg.limit("sendMessage", 40);
    let start = tokio::time::Instant::now();
    patience::limited(claim(&test, id, 8)).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, true), "the message comes later");
    assert!((40..60).contains(&start.elapsed().as_secs()));

    // The job lets a claim show itself after a minute.
    edit(&test, "UPDATE faucets SET expires_at = created_at");
    (0..2).for_each(|_| test.tg.limit("editMessageText", 40));
    let (start, edits) = (tokio::time::Instant::now(), test.tg.calls("editMessageText").len());
    job(&test).await;
    assert_eq!((start.elapsed().as_secs(), test.tg.calls("editMessageText").len() - edits), (40, 2));
    job(&test).await;
    assert!(last(&test, "editMessageText").contains("Collected by: <b>1/2 users</b>"));
}

#[tokio::test(start_paused = true)]
async fn faucets_do_not_wait_for_a_slow_chat() {
    let test = world();
    for message_id in [5, 6] {
        let id = open(&test, "/faucet 0.1 SOL 2").await;
        test.app.stores.faucets.set_message(id, message_id).unwrap();
    }
    let slow = Duration::from_secs(10);
    let time_of_job = async |method: &str| {
        (0..2).for_each(|_| test.tg.delay(method, slow));
        let start = tokio::time::Instant::now();
        job(&test).await;
        start.elapsed()
    };
    test.app.stores.faucets.migrate_chat(GROUP, -200).unwrap();
    assert_eq!(time_of_job("sendMessage").await, slow);
    edit(&test, "UPDATE faucets SET expires_at = created_at");
    assert_eq!(time_of_job("editMessageText").await, slow);
}

#[tokio::test(start_paused = true)]
async fn after_a_stop_a_faucet_moves_with_the_next_start() {
    let mut test = world();
    open(&test, "/faucet 0.1 SOL 2").await;
    test.app.stores.faucets.migrate_chat(GROUP, -200).unwrap();
    let sent = test.tg.calls("sendMessage").len();
    test.app.shutdown.trigger();
    job(&test).await;
    assert_eq!(test.tg.calls("sendMessage").len(), sent);
    test.restart();
    job(&test).await;
    assert_eq!(test.tg.calls("sendMessage").len(), sent + 1);
}

#[tokio::test(start_paused = true)]
async fn a_claim_that_stopped_before_its_payment_is_free_again() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 1").await;
    test.app.stores.faucets.reserve_claim(id, 8, None, now_ms() - 340_000).unwrap().unwrap();
    job(&test).await;
    assert_eq!(claim_state(&test, id, 8).0, ClaimStatus::Processing);
    edit(&test, "UPDATE faucet_claims SET updated_at = updated_at - 21000");
    job(&test).await;
    assert_eq!(claim_state(&test, id, 8).0, ClaimStatus::Failed);
    assert!(test.chain.sent().is_empty());
}

/// Rows from before `faucet_transactions` have a signature without its transaction.
#[tokio::test(start_paused = true)]
async fn a_signature_alone_is_looked_up() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 5").await;
    let store = &test.app.stores.faucets;
    let failure = json!({ "InstructionError": [0, "InvalidArgument"] });
    let landed = [
        (8, Some(status("confirmed", Value::Null)), ClaimStatus::Paid),
        (9, Some(status("finalized", failure.clone())), ClaimStatus::Failed),
        (10, Some(status("confirmed", failure)), ClaimStatus::Submitted),
        (11, None, ClaimStatus::Submitted),
    ];
    for (user, status, _) in &landed {
        store.reserve_claim(id, *user, None, now_ms() - 3_600_001).unwrap().unwrap();
        edit(
            &test,
            &format!(
                "UPDATE faucet_claims SET status = 'submitted', transaction_signature = 'sig{user}'
                WHERE telegram_id = '{user}'"
            ),
        );
        if let Some(status) = status {
            test.chain.set_status(&format!("sig{user}"), status.clone());
        }
    }
    job(&test).await;
    for (user, _, expected) in &landed {
        assert_eq!(claim_state(&test, id, *user).0, *expected, "{user}");
    }

    // Nobody can claim from an ended faucet, so an old payment that no node has is over.
    store.mark_empty(id).unwrap();
    edit(&test, "UPDATE faucet_claims SET updated_at = updated_at + 60000");
    job(&test).await;
    assert_eq!(claim_state(&test, id, 11).0, ClaimStatus::Submitted);
    edit(&test, "UPDATE faucet_claims SET updated_at = updated_at - 60000");
    test.chain.rpc.on(|_, method, _| (method == "getSignatureStatuses").then(|| Err(RpcError::json_rpc(-32602, "no"))));
    job(&test).await;
    assert_eq!(claim_state(&test, id, 11).0, ClaimStatus::Submitted, "a failed read is no answer");
}

#[tokio::test(start_paused = true)]
async fn an_old_payment_that_no_node_has_frees_its_claim() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 5").await;
    test.app.stores.faucets.reserve_claim(id, 8, None, now_ms() - 3_600_001).unwrap().unwrap();
    edit(&test, "UPDATE faucet_claims SET status = 'submitted', transaction_signature = 'sig'");
    test.app.stores.faucets.mark_empty(id).unwrap();
    let submitted = test.app.stores.faucets.claim(id, 8).unwrap().unwrap();
    for (age, is_free) in [(3_600_000, false), (3_600_001, true)] {
        let found = look_up(&test.app, &submitted, "sig", submitted.updated_at + age).await.unwrap();
        assert_eq!(!found.unwrap_err().is_outcome_unknown(), is_free, "after {age} ms");
    }
    job(&test).await;
    assert_eq!(claim_state(&test, id, 8).0, ClaimStatus::Failed);
}

#[tokio::test(start_paused = true)]
async fn a_message_about_a_payment_is_sent_again() {
    let test = world();
    let id = open(&test, "/faucet 0.1 SOL 2").await;
    test.tg.refuse("sendMessage", 404, "chat not found");
    claim(&test, id, 8).await;
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, true));
    let sent = || test.tg.calls("sendMessage").len();
    let wait = || {
        let sql = "SELECT notification_next_attempt_at FROM faucet_claims WHERE telegram_id = '8'";
        let conn = Connection::open(test.dir.path().join("faucets.sqlite")).unwrap();
        conn.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap() - now_ms()
    };
    assert_eq!(sent(), 2);
    for minutes in [1, 5, 15, 60] {
        let left = wait();
        assert!((minutes * 60_000 - 5_000..=minutes * 60_000).contains(&left), "{left} ms for {minutes} minutes");
        let before = sent();
        job(&test).await;
        assert_eq!(sent(), before, "too early");
        edit(&test, "UPDATE faucet_claims SET notification_next_attempt_at = 1");
        test.tg.refuse("sendMessage", 404, "chat not found");
        job(&test).await;
        assert_eq!(sent(), before + 1);
    }
    assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false), "the bot gives up");

    for code in [400, 403] {
        let id = open(&test, "/faucet 0.1 SOL 2").await;
        test.tg.refuse("sendMessage", code, "bot can't initiate conversation with a user");
        claim(&test, id, 8).await;
        assert_eq!(claim_state(&test, id, 8), (ClaimStatus::Paid, false));
    }
}
