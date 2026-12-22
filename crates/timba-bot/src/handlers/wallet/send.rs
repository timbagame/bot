//! The menus that send tokens to another wallet.

use super::{balances, picker};
use crate::format::copyable;
use crate::telegram::{Ctx, Outgoing};

/// Stands for native SOL in the data of a button, where tokens have their mint.
const NATIVE_SOL: &str = "native-sol";

/// The first menu: which token to send.
pub(super) async fn show_tokens(ctx: &Ctx) -> anyhow::Result<()> {
    let balances = balances::load(&ctx.app, ctx.require_user()?).await?;
    let sol = format!("send_select_{NATIVE_SOL}");
    let keyboard = picker::token_buttons(&balances, Some(&sol), |token| format!("send_select_{}", token.mint))
        .row()
        .text("← Back to Wallet", "main_wallet");
    let owner = copyable(&balances.owner.to_base58());
    let text = format!("💸 <b>Withdraw</b>\n\n<b>From:</b> {owner}\n\n<b>Select token to withdraw:</b>");
    ctx.show(Outgoing::html(text).keyboard(keyboard.build())).await?;
    ctx.answer("💸 Select Token to Withdraw").await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::handlers::wallet::show_send_menu;
    use crate::handlers::wallet::testing::{owner, usual, TIMBA};
    use crate::testing::test_app;
    use crate::tokens::registry::USDC_MINT;

    #[tokio::test(start_paused = true)]
    async fn a_user_picks_what_to_send() {
        let test = test_app();
        usual(&test);
        show_send_menu(&test.press("cmd_withdraw", false)).await.unwrap();
        let menu = &test.tg.calls("editMessageText")[0];
        let from = format!("<b>From:</b> <code>{}</code>", owner(&test));
        assert_eq!(menu["text"], format!("💸 <b>Withdraw</b>\n\n{from}\n\n<b>Select token to withdraw:</b>"));
        let button = |text: &str, data: String| json!([{ "text": text, "callback_data": data }]);
        let rows = json!([
            button("SOL (2)", "send_select_native-sol".into()),
            button("TIMBA (10000)", format!("send_select_{TIMBA}")),
            button("USDC (5)", format!("send_select_{USDC_MINT}")),
            button("← Back to Wallet", "main_wallet".into()),
        ]);
        assert_eq!(menu["reply_markup"]["inline_keyboard"], rows);
        assert_eq!(test.tg.calls("answerCallbackQuery")[0]["text"], "💸 Select Token to Withdraw");
    }
}
