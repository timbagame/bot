//! `/help`.

use crate::telegram::{Ctx, Outgoing};

const TEXT: &str = "<b>🎲 How to use the bot</b>

<b>🎮 Games</b>
/coinflip &lt;amount&gt; [token] [players]: Start a coinflip (or /cf); add one or more @users, or reply to someone, to challenge them
/giveaway &lt;amount&gt; [token] [players]: Start a giveaway (or /ga)
/faucet &lt;amount&gt; [token] [users]: First come, first served drop (or /rain)
/active: Games in progress
/public [coinflip|giveaway] [TICKER]: Browse open public games
/games: Your recent games
/leaderboard: Top players in this group (or /lb)
/globalboard: Top players everywhere (or /gb)

<b>💰 Wallet</b>
/balance: Open your wallet (or /wallet)
/deposit: Add funds (private chat)
/withdraw &lt;address&gt; &lt;amount&gt; [token]: Send to another wallet (or /wh)
/tip @user &lt;amount&gt; [token]: Tip someone, or reply to their message
/tips: Your recent tips
/tipboard: Top tippers in this group (or /tb)

<b>⚙️ Chat</b>
/settings: Default token, players, privacy, media, timeout and buy alerts for group admins (or /config)
/oracle: Fees and game limits

<b>💡 Amounts</b>
• Add a token after the amount: <code>/cf 100 TIMBA 2</code>
• Bet in USD: <code>/cf 12 USD</code> or <code>/cf $10 WBTC</code>
• Works for tips and withdrawals too: <code>/tip @user $5 SOL</code>

<i>Need another SPL token? Ask the bot admin.</i>";

pub async fn help(ctx: &Ctx) -> anyhow::Result<()> {
    ctx.reply(Outgoing::html(TEXT)).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::test_app;

    #[tokio::test]
    async fn everyone_can_read_how_to_use_the_bot() {
        let test = test_app();
        help(&test.message("/help", true)).await.unwrap();
        let sent = &test.tg.calls("sendMessage")[0];
        assert_eq!((&sent["text"], &sent["parse_mode"]), (&TEXT.into(), &"HTML".into()));
    }
}
