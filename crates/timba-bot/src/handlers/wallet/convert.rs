//! The menus that wrap SOL and unwrap it.

use super::approvals::{self, show_card, Request, Toasts, EXPIRED};
use super::pay::{explain, Transfer};
use crate::amounts::{self, fee_hint, spend, Keep, Source};
use crate::error::{PromptRefused, UserError};
use crate::format::amount;
use crate::keyboards::{self, Keyboard};
use crate::prompts::{Prompt, PromptKind};
use crate::telegram::timed::INPUT_TIME_HINT;
use crate::telegram::{Ctx, MessageRef, Outgoing};
use crate::wallet::Unwrap;

/// Below this many lamports there is nothing worth wrapping.
const LEAST_SOL: u64 = 10_000;
const SOL_DECIMALS: u8 = 9;

/// The SOL and the wrapped SOL of the user, in lamports.
async fn read_balances(ctx: &Ctx) -> anyhow::Result<(u64, u64)> {
    let wallet = &ctx.app.wallet;
    let owner = wallet.address(ctx.require_user()?)?;
    let (sol, wrapped) = tokio::join!(wallet.sol_balance(&owner), wallet.wrapped_sol(&owner));
    Ok((sol?, wrapped?))
}

fn sol(lamports: u64) -> String {
    amount(lamports, SOL_DECIMALS)
}

pub(super) async fn show_wrap_menu(ctx: &Ctx) -> anyhow::Result<()> {
    ctx.app.states.wallet.approvals.cancel_conversions(ctx);
    let (lamports, wrapped) = read_balances(ctx).await?;
    let keyboard = if lamports > LEAST_SOL {
        Keyboard::new().quick_amounts(|value| format!("wrap_amount_{value}"), "wrap_custom")
    } else {
        Keyboard::new().text("❌ Insufficient SOL balance", "noop").row()
    };
    let keyboard = keyboard.text("← Back to Settings", "wallet_settings").build();
    let text = format!(
        "🔧 <b>Wrap SOL</b>\n\n<b>Native SOL:</b> {}\n<b>WSOL:</b> {}\n\nConvert native SOL to WSOL tokens for DeFi operations.\n\n<b>Quick Wrap Amounts:</b>",
        sol(lamports),
        sol(wrapped)
    );
    ctx.show(Outgoing::html(text).keyboard(keyboard)).await?;
    ctx.answer("🔧 Select wrap amount").await;
    Ok(())
}

pub(super) async fn ask_amount(ctx: &Ctx) -> anyhow::Result<()> {
    ctx.app.states.wallet.approvals.cancel_conversions(ctx);
    let text = format!(
        "✏️ <b>Custom Wrap Amount</b>\n\nReply to this message with the amount of SOL you want to wrap.\n\n<b>Examples:</b>\n• <code>0.5</code>\n• <code>1.25</code>\n\n{INPUT_TIME_HINT}"
    );
    let shown = show_card(ctx, None, Outgoing::html(text).keyboard(keyboards::cancel("cmd_wrap"))).await?;
    ctx.app.prompts.open(Prompt { at: shown.at, owner: ctx.require_user()?, kind: PromptKind::WrapAmount });
    ctx.answer("Send the amount as a message").await;
    Ok(())
}

/// An amount from a button, such as `25%` or `MAX`.
pub(super) async fn choose_amount(ctx: &Ctx, choice: &str) -> anyhow::Result<()> {
    let (balances, wallet) = (read_balances(ctx).await?, &ctx.app.wallet);
    let fees = wallet.fee_budget().await.single_transaction;
    // Only "max" can take what the network asks the accounts to keep.
    let reserve =
        if amounts::is_max(choice) { wallet.wrap_reserve(&wallet.address(ctx.require_user()?)?).await? } else { 0 };
    let nothing_left = format!("Not enough SOL to wrap this amount and pay fees{}", fee_hint(fees));
    let keep = Keep { fees, reserve, nothing_left: &nothing_left, too_much: &nothing_left };
    let lamports = spend(choice, &Source::Sol { balance: balances.0, keep });
    let lamports = lamports.map_err(|error| UserError::err(format!("❌ {error}")))?;
    let choice = choice.trim().to_uppercase();
    let is_share = amounts::is_max(&choice) || choice.ends_with('%');
    confirm_card(ctx, None, balances, lamports, is_share.then_some(&choice)).await?;
    ctx.answer(&format!("Wrap {} SOL", sol(lamports))).await;
    Ok(())
}

/// An amount from a reply. The prompt stays open, so that another reply can change it.
pub(super) async fn use_amount(ctx: &Ctx, prompt: &Prompt, text: &str) -> anyhow::Result<()> {
    let lamports = amounts::parse(text, SOL_DECIMALS).map_err(|error| {
        PromptRefused::err(format!("❌ {error}\n\nReply to the prompt with a SOL amount such as 0.5 or 1.25."))
    })?;
    let at = confirm_card(ctx, Some(prompt.at), read_balances(ctx).await?, lamports, None).await?;
    ctx.app.prompts.open(Prompt { at, ..prompt.clone() });
    Ok(())
}

async fn confirm_card(
    ctx: &Ctx,
    prompt: Option<MessageRef>,
    (available, wrapped): (u64, u64),
    lamports: u64,
    share: Option<&String>,
) -> anyhow::Result<MessageRef> {
    let approvals = &ctx.app.states.wallet.approvals;
    approvals.cancel_conversions(ctx);
    let (amount, id) = (sol(lamports), approvals::new_id());
    let share = share.map(|share| format!("<b>Selection:</b> {share} of available SOL\n\n")).unwrap_or_default();
    let text = format!(
        "✅ <b>Wrap Confirmation</b>\n\n<b>Amount:</b> {amount} SOL → WSOL\n<b>Available SOL:</b> {}\n<b>Current WSOL:</b> {}\n\n{share}⚠️ <b>Please confirm this transaction</b>\nThis will convert {amount} SOL to {amount} WSOL.",
        sol(available),
        sol(wrapped)
    );
    let keyboard = keyboards::confirm_wrap(&format!("confirm_wrap_{id}"));
    let shown = show_card(ctx, prompt, Outgoing::html(text).keyboard(keyboard)).await?;
    approvals.add(shown.at, id, ctx.require_user()?, Request::Wrap { lamports });
    Ok(shown.at)
}

pub(super) async fn show_unwrap_menu(ctx: &Ctx) -> anyhow::Result<()> {
    let approvals = &ctx.app.states.wallet.approvals;
    approvals.cancel_conversions(ctx);
    let (lamports, wrapped) = read_balances(ctx).await?;
    let id = approvals::new_id();
    let (button, hint, toast) = if wrapped > 0 {
        let hint = "Unwrap closes the WSOL account and returns all its SOL, including the rent reserve.\nThe balance shown can change before the transaction completes.";
        (("✅ Unwrap All WSOL", format!("confirm_unwrap_{id}")), hint, "🧼 Ready to unwrap WSOL")
    } else {
        let button = ("❌ No WSOL to unwrap", "noop".into());
        (button, "You currently have no WSOL to unwrap.", "ℹ️ No WSOL balance found")
    };
    let keyboard = Keyboard::new().text(button.0, button.1).row().text("← Back to Settings", "wallet_settings");
    let text = format!(
        "🧼 <b>Unwrap WSOL</b>\n\n<b>Native SOL:</b> {}\n<b>WSOL:</b> {}\n\n{hint}",
        sol(lamports),
        sol(wrapped)
    );
    let shown = show_card(ctx, None, Outgoing::html(text).keyboard(keyboard.build())).await?;
    // Without wrapped SOL, no button has this ID.
    approvals.add(shown.at, id, ctx.require_user()?, Request::Unwrap { lamports: wrapped });
    ctx.answer(toast).await;
    Ok(())
}

pub(super) async fn confirm_wrap(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    match approvals::take(ctx, id).await? {
        Some(Request::Wrap { lamports }) => return wrap(ctx, id, lamports).await,
        Some(_) => ctx.answer(EXPIRED).await,
        None => {}
    }
    Ok(())
}

pub(super) async fn confirm_unwrap(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    match approvals::take(ctx, id).await? {
        Some(Request::Unwrap { lamports }) => {
            unwrap(ctx, id, Unwrap { amount: None, expected_balance: Some(lamports) }).await?;
        }
        Some(_) => ctx.answer(EXPIRED).await,
        None => {}
    }
    Ok(())
}

/// Wraps SOL in place of the pressed menu, once per approval ID.
pub async fn wrap(ctx: &Ctx, id: &str, lamports: u64) -> anyhow::Result<()> {
    let toasts = Toasts {
        paid: "✅ Wrapped SOL to WSOL",
        unclear: "⏳ Wrap still confirming. It may still go through.",
        failed: "❌ Wrap failed",
    };
    let (app, amount) = (&ctx.app, sol(lamports));
    match approvals::lacks_sol(app, ctx.require_user()?, lamports).await {
        Ok(false) => {}
        Ok(true) => {
            let fees = sol(app.wallet.fee_budget().await.single_transaction);
            let text = format!(
                "❌ <b>Wrap Failed</b>\n\nNot enough SOL to wrap {amount}.\nKeep at least {fees} SOL for fees and try again."
            );
            return approvals::fail(ctx, text, "❌ Not enough SOL").await;
        }
        Err(error) => return approvals::fail(ctx, explain(app, &error).await, toasts.failed).await,
    }
    let waiting =
        format!("⏳ <b>Wrapping…</b>\n\nWrapping {amount} SOL to WSOL...\n\n<i>This usually takes a few seconds.</i>");
    let receipt = move |_, link: &str| format!("✅ <b>Wrap Completed</b>\n\nWrapped {amount} SOL to WSOL\n\n{link}");
    approvals::pay(ctx, id, Transfer::Wrap { lamports }, waiting, Box::new(receipt), toasts).await
}

/// Unwraps SOL in place of the pressed menu, once per approval ID.
pub async fn unwrap(ctx: &Ctx, id: &str, unwrap: Unwrap) -> anyhow::Result<()> {
    let toasts = Toasts {
        paid: "✅ Unwrapped WSOL to SOL",
        unclear: "⏳ Unwrap still confirming. It may still go through.",
        failed: "❌ Unwrap failed",
    };
    let part = unwrap.amount.map(sol);
    let (doing, done) = match &part {
        Some(part) => (
            format!("Unwrapping {part} WSOL to SOL..."),
            format!("Reviewed amount: {part} WSOL. Check the transaction for the final balance."),
        ),
        None => (
            "Closing the WSOL account and returning its SOL.".into(),
            "WSOL account closed. Its SOL and rent reserve were returned to your wallet.".into(),
        ),
    };
    let waiting = format!("⏳ <b>Unwrapping…</b>\n\n{doing}\n\n<i>This usually takes a few seconds.</i>");
    let receipt = move |_, link: &str| format!("✅ <b>Unwrap Completed</b>\n\n{done}\n\n{link}");
    approvals::pay(ctx, id, Transfer::Unwrap(unwrap), waiting, Box::new(receipt), toasts).await
}

#[cfg(test)]
mod tests {
    use timba_protocol::address::{TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT};
    use timba_runtime::solana::rpc::RpcError;
    use timba_runtime::solana::token::TokenProgram;

    use super::super::testing::{card, data_of, fund, owner, press, reply, said, usual, SOL};
    use super::*;
    use crate::error::GENERIC_ERROR;
    use crate::testing::{test_app, TestApp};
    use crate::wallet::testing::{message, token_data};

    const CONFIRM: &str = "✅ Confirm Wrap";
    const RENT: u64 = 2_039_280;

    /// Gives user 7 this much wrapped SOL.
    fn wrapped(test: &TestApp, lamports: u64) {
        let owner = owner(test);
        let account = TokenProgram::Token.account_of(&owner, &WRAPPED_SOL_MINT);
        let data = token_data(&WRAPPED_SOL_MINT, &owner, lamports, Some(RENT));
        test.chain.set_account(&account, &TOKEN_PROGRAM_ID, RENT + lamports, &data);
    }

    fn row(buttons: &[(&str, &str)]) -> Vec<(String, String)> {
        buttons.iter().map(|(label, data)| (label.to_string(), data.to_string())).collect()
    }

    fn back_to_wallet() -> Vec<Vec<(String, String)>> {
        vec![row(&[("← Back to Wallet", "main_wallet")])]
    }

    #[tokio::test(start_paused = true)]
    async fn the_wrap_menu_shows_both_balances() {
        let test = test_app();
        usual(&test);
        wrapped(&test, SOL / 2);
        assert_eq!(press(&test, "cmd_wrap").await, "🔧 Select wrap amount");
        let rows = [
            row(&[("25%", "wrap_amount_25%"), ("50%", "wrap_amount_50%")]),
            row(&[("75%", "wrap_amount_75%"), ("MAX", "wrap_amount_MAX")]),
            row(&[("✏️ Custom Amount", "wrap_custom")]),
            row(&[("← Back to Settings", "wallet_settings")]),
        ];
        let text = "🔧 <b>Wrap SOL</b>\n\n<b>Native SOL:</b> 2\n<b>WSOL:</b> 0.5\n\nConvert native SOL to WSOL tokens for DeFi operations.\n\n<b>Quick Wrap Amounts:</b>";
        assert_eq!(card(&test), (text.into(), rows.to_vec()));

        for (lamports, count) in [(LEAST_SOL, 2), (LEAST_SOL + 1, 4)] {
            fund(&test, lamports, &[]);
            test.app.wallet.forget(&owner(&test));
            press(&test, "cmd_wrap").await;
            assert_eq!(card(&test).1.len(), count);
        }
        fund(&test, LEAST_SOL, &[]);
        test.app.wallet.forget(&owner(&test));
        press(&test, "cmd_wrap").await;
        assert_eq!(card(&test).1[0], row(&[("❌ Insufficient SOL balance", "noop")]));
    }

    #[tokio::test(start_paused = true)]
    async fn a_share_of_the_sol_is_wrapped_once() {
        let test = test_app();
        usual(&test);
        assert_eq!(press(&test, "wrap_amount_25%").await, "Wrap 0.4999925 SOL");
        let (text, rows) = card(&test);
        assert_eq!(text, "✅ <b>Wrap Confirmation</b>\n\n<b>Amount:</b> 0.4999925 SOL → WSOL\n<b>Available SOL:</b> 2\n<b>Current WSOL:</b> 0\n\n<b>Selection:</b> 25% of available SOL\n\n⚠️ <b>Please confirm this transaction</b>\nThis will convert 0.4999925 SOL to 0.4999925 WSOL.");
        let confirm = data_of(&test, CONFIRM);
        assert_eq!(rows, [row(&[(CONFIRM, &confirm)]), row(&[("❌ Cancel", "cmd_wrap")])]);

        assert_eq!(press(&test, &confirm).await, "✅ Wrapped SOL to WSOL");
        let waiting = &test.tg.calls("editMessageText").pop().unwrap()["text"];
        assert_eq!(
            waiting,
            "⏳ <b>Wrapping…</b>\n\nWrapping 0.4999925 SOL to WSOL...\n\n<i>This usually takes a few seconds.</i>"
        );
        let (text, rows) = card(&test);
        assert!(text.starts_with("✅ <b>Wrap Completed</b>\n\nWrapped 0.4999925 SOL to WSOL\n\n<a href="), "{text}");
        assert_eq!(rows, back_to_wallet());
        assert_eq!(press(&test, &confirm).await, "");
        let paid = test.chain.payments();
        assert_eq!(paid.len(), 1);
        assert_eq!(message(&paid[0]).instructions[1].data[4..], 499_992_500_u64.to_le_bytes());
    }

    #[tokio::test(start_paused = true)]
    async fn max_leaves_the_rent() {
        let test = test_app();
        usual(&test);
        assert_eq!(press(&test, "wrap_amount_max").await, "Wrap 1.99703984 SOL");
        assert!(card(&test).0.contains("<b>Selection:</b> MAX of available SOL\n"));
        fund(&test, 30_000, &[]);
        test.app.wallet.forget(&owner(&test));
        let reason = "❌ Not enough SOL to wrap this amount and pay fees (keep ~0.00003 SOL for fees)";
        assert_eq!(press(&test, "wrap_amount_25%").await, reason);
        assert_eq!(press(&test, "wrap_amount_").await, "❌ Amount cannot be empty");
    }

    #[tokio::test(start_paused = true)]
    async fn a_typed_amount_can_be_changed() {
        let test = test_app();
        usual(&test);
        assert_eq!(press(&test, "wrap_custom").await, "Send the amount as a message");
        let ask = format!("✏️ <b>Custom Wrap Amount</b>\n\nReply to this message with the amount of SOL you want to wrap.\n\n<b>Examples:</b>\n• <code>0.5</code>\n• <code>1.25</code>\n\n{INPUT_TIME_HINT}");
        assert_eq!(card(&test), (ask, vec![row(&[("❌ Cancel", "cmd_wrap")])]));
        reply(&test, "zero").await;
        let hint = "Reply to the prompt with a SOL amount such as 0.5 or 1.25.";
        assert_eq!(said(&test), format!("❌ Invalid amount format\n\n{hint}"));
        reply(&test, "0.05").await;
        let first = data_of(&test, CONFIRM);
        reply(&test, "0.06").await;
        let (text, _) = card(&test);
        assert!(text.contains("<b>Amount:</b> 0.06 SOL → WSOL\n") && !text.contains("Selection"), "{text}");
        assert_eq!(press(&test, &first).await, EXPIRED);
        assert_eq!(press(&test, &data_of(&test, CONFIRM)).await, "✅ Wrapped SOL to WSOL");
        assert_eq!(test.chain.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn the_prompt_moves_with_its_card() {
        let test = test_app();
        usual(&test);
        press(&test, "wrap_custom").await;
        for method in ["editMessageCaption", "editMessageText"] {
            test.tg.refuse(method, 400, "Bad Request: message can't be edited");
        }
        reply(&test, "0.05").await;
        let card = MessageRef { chat_id: 7, message_id: 1001 };
        let prompt = test.app.prompts.at(card).unwrap();
        assert_eq!((prompt.at, prompt.kind), (card, PromptKind::WrapAmount));
    }

    #[tokio::test(start_paused = true)]
    async fn too_little_sol_is_not_wrapped() {
        let test = test_app();
        usual(&test);
        press(&test, "wrap_custom").await;
        reply(&test, "1.99998").await;
        assert_eq!(press(&test, &data_of(&test, CONFIRM)).await, "❌ Not enough SOL");
        let text = "❌ <b>Wrap Failed</b>\n\nNot enough SOL to wrap 1.99998.\nKeep at least 0.00003 SOL for fees and try again.";
        assert_eq!(card(&test), (text.into(), back_to_wallet()));
        reply(&test, "1").await;
        test.chain.rpc.push("getBalance", Err(RpcError::json_rpc(-32000, "down")));
        assert_eq!(press(&test, &data_of(&test, CONFIRM)).await, "❌ Wrap failed");
        assert!(card(&test).0.starts_with("❌ Something went wrong\n"));
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn all_wrapped_sol_comes_back() {
        let test = test_app();
        usual(&test);
        assert_eq!(press(&test, "cmd_unwrap").await, "ℹ️ No WSOL balance found");
        let settings = || row(&[("← Back to Settings", "wallet_settings")]);
        let menu = |wrapped: &str, hint: &str| {
            format!("🧼 <b>Unwrap WSOL</b>\n\n<b>Native SOL:</b> 2\n<b>WSOL:</b> {wrapped}\n\n{hint}")
        };
        let rows = vec![row(&[("❌ No WSOL to unwrap", "noop")]), settings()];
        assert_eq!(card(&test), (menu("0", "You currently have no WSOL to unwrap."), rows));

        wrapped(&test, SOL / 2);
        assert_eq!(press(&test, "cmd_unwrap").await, "🧼 Ready to unwrap WSOL");
        let confirm = data_of(&test, "✅ Unwrap All WSOL");
        let hint = "Unwrap closes the WSOL account and returns all its SOL, including the rent reserve.\nThe balance shown can change before the transaction completes.";
        let rows = vec![row(&[("✅ Unwrap All WSOL", &confirm)]), settings()];
        assert_eq!(card(&test), (menu("0.5", hint), rows));
        assert_eq!(press(&test, &confirm).await, "✅ Unwrapped WSOL to SOL");
        let waiting = &test.tg.calls("editMessageText").pop().unwrap()["text"];
        assert_eq!(waiting, "⏳ <b>Unwrapping…</b>\n\nClosing the WSOL account and returning its SOL.\n\n<i>This usually takes a few seconds.</i>");
        let done = "✅ <b>Unwrap Completed</b>\n\nWSOL account closed. Its SOL and rent reserve were returned to your wallet.\n\n<a href=";
        assert!(card(&test).0.starts_with(done));
        assert_eq!(test.chain.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_changed_wrapped_balance_is_reviewed_again() {
        let test = test_app();
        usual(&test);
        for (left, text, toast) in [
            (SOL, "⚠️ WSOL balance changed\nOpen Unwrap again to review the new balance.", "❌ Unwrap failed"),
            (0, "❌ <b>Unwrap Failed</b>\n\nYour WSOL account is already empty.", "ℹ️ No WSOL to unwrap"),
        ] {
            wrapped(&test, SOL / 2);
            press(&test, "cmd_unwrap").await;
            wrapped(&test, left);
            assert_eq!(press(&test, &data_of(&test, "✅ Unwrap All WSOL")).await, toast);
            assert_eq!(card(&test), (text.into(), back_to_wallet()));
        }
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_part_of_the_wrapped_sol_can_come_back() {
        let test = test_app();
        usual(&test);
        wrapped(&test, SOL);
        let ctx = test.press("a swap", false);
        unwrap(&ctx, "swap", Unwrap { amount: Some(SOL / 4), expected_balance: None }).await.unwrap();
        let waiting = &test.tg.calls("editMessageText")[0]["text"];
        assert_eq!(
            waiting,
            "⏳ <b>Unwrapping…</b>\n\nUnwrapping 0.25 WSOL to SOL...\n\n<i>This usually takes a few seconds.</i>"
        );
        let done = "✅ <b>Unwrap Completed</b>\n\nReviewed amount: 0.25 WSOL. Check the transaction for the final balance.\n\n<a href=";
        assert!(card(&test).0.starts_with(done));
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_newest_conversion_can_be_confirmed() {
        let test = test_app();
        usual(&test);
        wrapped(&test, SOL);
        for next in ["cmd_wrap", "wrap_custom", "wallet_settings", "cmd_unwrap", "wrap_amount_50%"] {
            press(&test, "wrap_amount_25%").await;
            let old = data_of(&test, CONFIRM);
            press(&test, next).await;
            assert_eq!(press(&test, &old).await, EXPIRED, "{next}");
        }
        // A button confirms only what its label says.
        press(&test, "wrap_amount_25%").await;
        let wrap = data_of(&test, CONFIRM);
        assert_eq!(press(&test, &wrap.replace("wrap", "unwrap")).await, EXPIRED);
        press(&test, "cmd_unwrap").await;
        let unwrap = data_of(&test, "✅ Unwrap All WSOL");
        assert_eq!(press(&test, &unwrap.replace("unwrap", "wrap")).await, EXPIRED);
        press(&test, "cmd_unwrap").await;
        let unwrap = data_of(&test, "✅ Unwrap All WSOL");
        assert_eq!(press(&test, &unwrap.replace("unwrap", "send")).await, EXPIRED);
        assert_eq!(press(&test, "unwrap_confirm").await, EXPIRED);
        assert!(test.chain.sent().is_empty());
        test.chain.rpc.push("getBalance", Err(RpcError::json_rpc(-32000, "down")));
        test.app.wallet.forget(&owner(&test));
        assert_eq!(press(&test, "cmd_wrap").await, GENERIC_ERROR);
    }
}
