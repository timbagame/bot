//! The menus that send SOL and tokens to another wallet: the token, the amount, the address, and
//! the confirmation.

use timba_protocol::Address;

use super::approvals::{self, show_card, Request, Toasts, EXPIRED};
use super::balances::{self, Balances, HeldToken};
use super::pay::{explain, Transfer};
use super::picker;
use crate::amounts::{fee_hint, is_max, spend, AmountError, Keep, Source};
use crate::app::App;
use crate::error::{PromptRefused, UserError};
use crate::format::{amount, copyable, escape_html, symbol};
use crate::keyboards::{self, Keyboard};
use crate::prompts::{Prompt, PromptKind};
use crate::telegram::timed::INPUT_TIME_HINT;
use crate::telegram::{Ctx, MessageRef, Outgoing};
use crate::wallet::WalletError;

/// Stands for native SOL in the data of a button, where tokens have their mint.
const NATIVE_SOL: &str = "native-sol";
const BAD_ADDRESS: &str = "❌ Invalid wallet address format\n\nReply to the prompt with a Solana wallet address.";
const OTHER_DECIMALS: &str = "⚠️ Token decimals changed\nOpen Withdraw again to review the token.";
const TOASTS: Toasts = Toasts {
    paid: "✅ Transaction submitted",
    unclear: "⏳ Send still confirming. It may still go through.",
    failed: "❌ Send failed",
};

/// What a menu sends.
enum Asset<'a> {
    Sol,
    Token(&'a HeldToken),
}

impl Asset<'_> {
    /// Its name in the data of a button.
    fn name(&self) -> String {
        match self {
            Self::Sol => NATIVE_SOL.into(),
            Self::Token(token) => token.mint.to_base58(),
        }
    }

    fn symbol(&self) -> String {
        match self {
            Self::Sol => "SOL".into(),
            Self::Token(token) => token.symbol(),
        }
    }

    fn decimals(&self) -> u8 {
        match self {
            Self::Sol => 9,
            Self::Token(token) => token.decimals,
        }
    }
}

/// Finds what a button names. Buttons of old messages have a ticker, which counts only when
/// nothing else in the wallet has the same one.
fn find<'a>(balances: &'a Balances, name: &str) -> Option<Asset<'a>> {
    if name == NATIVE_SOL {
        return Some(Asset::Sol);
    }
    if let Some(token) = balances.tokens.iter().find(|token| token.mint.to_base58() == name) {
        return Some(Asset::Token(token));
    }
    let mut tokens = balances.tokens.iter().filter(|token| token.ticker == name);
    match (tokens.next(), tokens.next()) {
        (None, _) if name == "SOL" => Some(Asset::Sol),
        (Some(token), None) if name != "SOL" => Some(Asset::Token(token)),
        _ => None,
    }
}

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

pub(super) async fn choose_token(ctx: &Ctx, name: &str) -> anyhow::Result<()> {
    show_amounts(ctx, name).await?;
    ctx.answer("Token selected").await;
    Ok(())
}

/// The second menu: how much to send.
async fn show_amounts(ctx: &Ctx, name: &str) -> anyhow::Result<()> {
    let balances = balances::load(&ctx.app, ctx.require_user()?).await?;
    let mut keyboard = Keyboard::new();
    // A payment uses one account of a token, and the wallet can have more.
    let mut part = None;
    let balance = match find(&balances, name) {
        Some(asset) => {
            let (name, data) = (asset.name(), |value: &str| format!("send_amount_{}_{value}", asset.name()));
            let text = |units: u64| format!("{} {}", amount(units, asset.decimals()), asset.symbol());
            let (total, spendable) = match asset {
                Asset::Sol => (balances.lamports, None),
                Asset::Token(token) => (token.amount, Some(token.spendable).filter(|part| *part < token.amount)),
            };
            if spendable != Some(0) {
                keyboard = keyboard.quick_amounts(data, format!("send_amount_{name}_CUSTOM"));
            }
            part = spendable.map(|units| format!("\n<b>Can be sent:</b> {}", escape_html(&text(units))));
            text(total)
        }
        // The wallet no longer has it.
        None if Address::parse(name).is_ok() => format!("0 {}", symbol("", name)),
        None => anyhow::bail!("nothing or more than one token has this name"),
    };
    let keyboard = keyboard.text("← Back", "cmd_withdraw").row().text("← Back to Wallet", "main_wallet");
    let text = format!(
        "📤 <b>Send</b>\n\n<b>From:</b> {}\n<b>Balance:</b> {}{}\n\n<b>Quick Send Amounts:</b>",
        copyable(&balances.owner.to_base58()),
        escape_html(&balance),
        part.unwrap_or_default()
    );
    ctx.show(Outgoing::html(text).keyboard(keyboard.build())).await?;
    Ok(())
}

/// An amount from `send_amount_<token>_<amount>`, or a prompt for another one.
pub(super) async fn choose_amount(ctx: &Ctx, choice: &str) -> anyhow::Result<()> {
    let (name, typed) = choice.split_once('_').ok_or_else(|| anyhow::anyhow!("no amount to send"))?;
    let owner = ctx.require_user()?;
    let balances = balances::load(&ctx.app, owner).await?;
    let asset = find(&balances, name).ok_or_else(|| anyhow::anyhow!("the token is not in the wallet"))?;
    if typed != "CUSTOM" {
        let chosen = Chosen::parse(&ctx.app, &balances, &asset, typed).await;
        let chosen = chosen.map_err(|error| UserError::err(format!("❌ {error}")))?;
        ask_address(ctx, None, &balances, &asset, chosen).await?;
        ctx.answer("").await;
        return Ok(());
    }
    let examples = match asset {
        Asset::Sol => "• <code>0.5</code>\n• <code>1.25</code>",
        Asset::Token(_) => "• <code>1000</code>\n• <code>250.5</code>",
    };
    let text = format!(
        "✏️ <b>Custom Amount - {}</b>\n\nReply to this message with the amount you want to send.\n\n<b>Examples:</b>\n{examples}\n\n{INPUT_TIME_HINT}",
        escape_html(&asset.symbol())
    );
    let cancel = keyboards::cancel(&format!("send_select_{}", asset.name()));
    let shown = show_card(ctx, None, Outgoing::html(text).keyboard(cancel)).await?;
    let kind = PromptKind::SendAmount { token: asset.name(), decimals: asset.decimals() };
    ctx.app.prompts.open(Prompt { at: shown.at, owner, kind });
    ctx.answer("Send the amount as a message").await;
    Ok(())
}

/// How much to send.
struct Chosen {
    /// In base units. `None` sends everything.
    amount: Option<u64>,
    text: String,
}

impl Chosen {
    async fn parse(app: &App, balances: &Balances, asset: &Asset<'_>, typed: &str) -> Result<Self, AmountError> {
        let (fees, symbol) = (app.wallet.fee_budget().await.single_transaction, asset.symbol());
        let nothing_left = format!("Not enough SOL to send this amount and pay fees{}", fee_hint(fees));
        let too_much = "Insufficient SOL balance to send this amount and pay fees";
        let keep = Keep { fees, reserve: 0, nothing_left: &nothing_left, too_much };
        let source = match asset {
            Asset::Sol => Source::Sol { balance: balances.lamports, keep },
            Asset::Token(token) => {
                Source::Token { balance: token.spendable, decimals: token.decimals, ticker: &symbol }
            }
        };
        let units = spend(typed, &source)?;
        let exact = format!("{} {symbol}", amount(units, asset.decimals()));
        let typed = typed.trim();
        let text = match typed {
            _ if is_max(typed) => format!("MAX (~{exact})"),
            _ if typed.ends_with('%') => format!("{typed} (~{exact})"),
            _ => exact,
        };
        Ok(Self { amount: (!is_max(typed)).then_some(units), text })
    }
}

/// The prompt for the address, in place of an answered prompt or of the pressed menu.
async fn ask_address(
    ctx: &Ctx,
    prompt: Option<MessageRef>,
    balances: &Balances,
    asset: &Asset<'_>,
    chosen: Chosen,
) -> anyhow::Result<()> {
    let (name, title) = (asset.name(), escape_html(&chosen.text));
    let text = format!(
        "📤 <b>Send {title}</b>\n\n<b>Step 2:</b> Enter destination address\n\nReply to this message with the Solana wallet address.\n\n<b>Format:</b> Base58 public key\n<b>Example:</b> {}\n\n{INPUT_TIME_HINT}",
        copyable(&balances.owner.to_base58())
    );
    let menu = Outgoing::html(text).keyboard(keyboards::cancel(&format!("send_select_{name}")));
    let shown = show_card(ctx, prompt, menu).await?;
    let (decimals, amount, amount_text) = (asset.decimals(), chosen.amount, chosen.text);
    let kind = PromptKind::SendAddress { token: name, decimals, amount, amount_text };
    ctx.app.prompts.open(Prompt { at: shown.at, owner: ctx.require_user()?, kind });
    Ok(())
}

/// Uses the reply to one of the two prompts.
pub(super) async fn use_reply(ctx: &Ctx, at: MessageRef, kind: &PromptKind, text: &str) -> anyhow::Result<()> {
    match kind {
        PromptKind::SendAmount { token, decimals } => {
            let balances = balances::load(&ctx.app, ctx.require_user()?).await?;
            let asset = find(&balances, token).filter(|asset| asset.decimals() == *decimals);
            let asset = asset.ok_or_else(|| anyhow::anyhow!("the token is not in the wallet, or it changed"))?;
            let chosen = Chosen::parse(&ctx.app, &balances, &asset, text).await.map_err(|error| {
                PromptRefused::err(format!("❌ {error}\n\nReply to the prompt with an amount such as 0.5, 25% or max."))
            })?;
            ask_address(ctx, Some(at), &balances, &asset, chosen).await
        }
        PromptKind::SendAddress { token, decimals, amount, amount_text } => {
            let to = Address::parse(text).map_err(|_| PromptRefused::err(BAD_ADDRESS))?;
            let card = if token == NATIVE_SOL {
                let transfer = amount.map_or(Transfer::AllSol { to }, |lamports| Transfer::Sol { to, lamports });
                Card { transfer, ticker: "SOL".into(), amount_text: amount_text.clone(), notes: String::new() }
            } else {
                Card::for_token(ctx, token, *decimals, *amount, to).await?
            };
            confirm_card(ctx, at, token, to, card).await
        }
        _ => anyhow::bail!("this prompt is not for a transfer"),
    }
}

/// What the user must confirm.
struct Card {
    transfer: Transfer,
    ticker: String,
    amount_text: String,
    /// The warnings about a token, as lines of HTML.
    notes: String,
}

impl Card {
    async fn for_token(ctx: &Ctx, mint: &str, decimals: u8, amount: Option<u64>, to: Address) -> anyhow::Result<Self> {
        let balances = balances::load(&ctx.app, ctx.require_user()?).await?;
        let mint = Address::parse(mint)?;
        let held = balances.token(&mint).ok_or_else(|| anyhow::anyhow!("the token is not in the wallet"))?;
        let review = ctx.app.wallet.review_token(&mint).await?;
        if review.decimals != held.decimals || review.decimals != decimals {
            ctx.app.wallet.forget(&balances.owner);
            return Err(PromptRefused::err(OTHER_DECIMALS));
        }
        if let Some(reason) = review.blocked {
            return Err(PromptRefused::err(format!("❌ {reason}")));
        }
        let units = amount.unwrap_or(held.spendable);
        if units > held.spendable {
            return Err(PromptRefused::err(format!("❌ {}", AmountError::NotEnoughTokens)));
        }
        let notes: Vec<String> = review.warnings.iter().map(|text| format!("\n⚠️ {}", escape_html(text))).collect();
        Ok(Self {
            transfer: Transfer::Token { to, mint, amount: units, decimals },
            ticker: held.symbol(),
            amount_text: format!("{} {}", crate::format::amount(units, decimals), held.symbol()),
            notes: if notes.is_empty() { String::new() } else { format!("\n{}", notes.concat()) },
        })
    }
}

async fn confirm_card(ctx: &Ctx, at: MessageRef, token: &str, to: Address, card: Card) -> anyhow::Result<()> {
    let Card { transfer, ticker, amount_text, notes } = card;
    let mint = match transfer {
        Transfer::Token { mint, .. } => format!("<b>Token mint:</b> {}\n", copyable(&mint.to_base58())),
        _ => String::new(),
    };
    let text = format!(
        "✅ <b>Send Confirmation</b>\n\n<b>Amount:</b> {}\n{mint}<b>To:</b> {}{notes}\n\n⚠️ <b>Please confirm this transaction</b>\nThis action cannot be undone.",
        escape_html(&amount_text),
        copyable(&to.to_base58())
    );
    let id = approvals::new_id();
    let (yes, no) = (format!("confirm_send_{id}"), format!("cancel_send_{id}"));
    let keyboard = keyboards::confirm(("✅ Confirm Send", &yes), ("❌ Cancel", &no));
    let shown = show_card(ctx, Some(at), Outgoing::html(text).keyboard(keyboard)).await?;
    let request = Request::Send { token: token.into(), ticker, transfer, amount_text };
    ctx.app.states.wallet.approvals.add(shown.at, id, ctx.require_user()?, request);
    Ok(())
}

pub(super) async fn confirm(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let Some(request) = approvals::take(ctx, id).await? else { return Ok(()) };
    let Request::Send { ticker, transfer, amount_text, .. } = request else {
        ctx.answer(EXPIRED).await;
        return Ok(());
    };
    let (to, decimals) = match transfer {
        Transfer::Sol { to, .. } | Transfer::AllSol { to } => (to, 9),
        Transfer::Token { to, decimals, .. } => (to, decimals),
        Transfer::Wrap { .. } | Transfer::Unwrap(_) => anyhow::bail!("this is not a transfer"),
    };
    if let Transfer::Sol { lamports, .. } = transfer {
        let problem = match approvals::lacks_sol(&ctx.app, ctx.require_user()?, lamports).await {
            Ok(false) => None,
            Ok(true) => Some(WalletError::NotEnoughForFee),
            Err(error) => Some(error),
        };
        if let Some(error) = problem {
            return approvals::fail(ctx, explain(&ctx.app, &error).await, TOASTS.failed).await;
        }
    }
    let waiting = format!(
        "⏳ <b>Sending…</b>\n\nSending {}...\n\n<i>This usually takes a few seconds.</i>",
        escape_html(&amount_text)
    );
    let receipt = move |moved: u64, link: &str| {
        let (sent, ticker) = (amount(moved, decimals), escape_html(&ticker));
        format!("✅ <b>Transaction Completed</b>\n\nSent {sent} {ticker}\nTo: {}\n\n{link}", copyable(&to.to_base58()))
    };
    approvals::pay(ctx, id, transfer, waiting, Box::new(receipt), TOASTS).await
}

pub(super) async fn cancel(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    let Some(Request::Send { token, .. }) = approvals::take(ctx, id).await? else { return Ok(()) };
    ctx.answer("Send cancelled").await;
    show_amounts(ctx, &token).await
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::{json, Value};
    use timba_runtime::solana::rpc::RpcError;

    use super::super::testing::{
        card, data_of, fund, fund_apart, fund_extended, fund_frozen, owner, press, reply, said, unnamed, usual, SOL,
        TIMBA,
    };
    use super::*;
    use crate::error::GENERIC_ERROR;
    use crate::testing::{test_app, TestApp};
    use crate::tokens::registry::USDC_MINT;
    use crate::wallet::testing::{message, status};

    fn row(buttons: &[(&str, String)]) -> Vec<(String, String)> {
        buttons.iter().map(|(label, data)| (label.to_string(), data.clone())).collect()
    }

    /// Chooses a token and an amount, and gives the address of someone.
    async fn prepare(test: &TestApp, choice: &str) -> String {
        press(test, &format!("send_amount_{choice}")).await;
        reply(test, &unnamed(9).to_base58()).await;
        card(test).0
    }

    #[tokio::test(start_paused = true)]
    async fn a_user_picks_what_to_send() {
        let test = test_app();
        usual(&test);
        assert_eq!(press(&test, "cmd_withdraw").await, "💸 Select Token to Withdraw");
        let from = format!("<b>From:</b> <code>{}</code>", owner(&test));
        let rows = [
            ("SOL (2)", "send_select_native-sol".into()),
            ("TIMBA (10000)", format!("send_select_{TIMBA}")),
            ("USDC (5)", format!("send_select_{USDC_MINT}")),
            ("← Back to Wallet", "main_wallet".into()),
        ];
        let text = format!("💸 <b>Withdraw</b>\n\n{from}\n\n<b>Select token to withdraw:</b>");
        assert_eq!(card(&test), (text, rows.map(|button| row(&[button])).to_vec()));

        for (name, balance) in [("native-sol".to_string(), "2 SOL"), (USDC_MINT.to_base58(), "5 USDC")] {
            assert_eq!(press(&test, &format!("send_select_{name}")).await, "Token selected");
            let amount = |value: &str| format!("send_amount_{name}_{value}");
            let rows = [
                row(&[("25%", amount("25%")), ("50%", amount("50%"))]),
                row(&[("75%", amount("75%")), ("MAX", amount("MAX"))]),
                row(&[("✏️ Custom Amount", amount("CUSTOM"))]),
                row(&[("← Back", "cmd_withdraw".into())]),
                row(&[("← Back to Wallet", "main_wallet".into())]),
            ];
            let text = format!("📤 <b>Send</b>\n\n{from}\n<b>Balance:</b> {balance}\n\n<b>Quick Send Amounts:</b>");
            assert_eq!(card(&test), (text, rows.to_vec()));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_amount_is_a_part_of_what_a_payment_can_use() {
        let test = test_app();
        usual(&test);
        fund_apart(&test, USDC_MINT, 3_000_000);
        press(&test, &format!("send_select_{USDC_MINT}")).await;
        let text = card(&test).0;
        assert!(text.contains("<b>Balance:</b> 8 USDC\n<b>Can be sent:</b> 5 USDC\n\n"), "{text}");
        for (choice, amount) in [("25%", "25% (~1.25 USDC)"), ("MAX", "MAX (~5 USDC)")] {
            press(&test, &format!("send_amount_{USDC_MINT}_{choice}")).await;
            assert!(card(&test).0.starts_with(&format!("📤 <b>Send {amount}</b>")), "{}", card(&test).0);
        }
        reply(&test, &unnamed(9).to_base58()).await;
        assert!(card(&test).0.contains("<b>Amount:</b> 5 USDC\n"), "{}", card(&test).0);
        press(&test, &format!("send_amount_{USDC_MINT}_CUSTOM")).await;
        reply(&test, "5.1").await;
        assert!(said(&test).starts_with(&format!("❌ {}", AmountError::NotEnoughTokens)), "{}", said(&test));
    }

    #[tokio::test(start_paused = true)]
    async fn frozen_tokens_cannot_be_sent() {
        let test = test_app();
        usual(&test);
        fund_frozen(&test, unnamed(9), 3_000_000);
        press(&test, &format!("send_select_{}", unnamed(9))).await;
        let (text, rows) = card(&test);
        assert!(text.contains("<b>Balance:</b> 3 cGfH…izuN\n<b>Can be sent:</b> 0 cGfH…izuN\n"), "{text}");
        assert_eq!(rows.len(), 2, "there is nothing to send");
        let toast = press(&test, &format!("send_amount_{}_MAX", unnamed(9))).await;
        assert_eq!(toast, format!("❌ {}", AmountError::NoTokens("cGfH…izuN".into())));
    }

    #[tokio::test(start_paused = true)]
    async fn old_buttons_name_a_token_only_when_it_is_clear() {
        let held = |number, ticker: &str| HeldToken {
            mint: unnamed(number),
            ticker: ticker.into(),
            amount: 1,
            spendable: 1,
            decimals: 6,
        };
        let balances = |tokens: &[HeldToken]| Balances { owner: unnamed(1), lamports: 5, tokens: tokens.to_vec() };
        let clear = balances(&[held(2, "CAT"), held(3, "DOG"), held(4, "DOG")]);
        let name = |balances: &Balances, name: &str| find(balances, name).map(|asset| asset.name());
        assert_eq!(name(&clear, "SOL").as_deref(), Some(NATIVE_SOL));
        assert_eq!(name(&clear, NATIVE_SOL).as_deref(), Some(NATIVE_SOL));
        assert_eq!(name(&clear, "CAT"), Some(unnamed(2).to_base58()));
        assert_eq!(name(&clear, &unnamed(4).to_base58()), Some(unnamed(4).to_base58()));
        assert_eq!((name(&clear, "DOG"), name(&clear, "BIRD")), (None, None));
        assert_eq!(name(&balances(&[held(2, "SOL")]), "SOL"), None);

        let test = test_app();
        usual(&test);
        assert_eq!(press(&test, "send_select_BIRD").await, GENERIC_ERROR);
        assert_eq!(press(&test, "send_amount_BIRD_25%").await, GENERIC_ERROR);
        assert_eq!(press(&test, &format!("send_select_{}", unnamed(9))).await, "Token selected");
        let (text, rows) = card(&test);
        assert!(text.contains("<b>Balance:</b> 0 cGfH…izuN\n"));
        assert_eq!(rows.len(), 2, "there is nothing to send");
    }

    #[tokio::test(start_paused = true)]
    async fn sol_goes_through_every_step() {
        let test = test_app();
        usual(&test);
        let (from, to) = (owner(&test), unnamed(9));
        assert_eq!(press(&test, "send_amount_native-sol_25%").await, "");
        let hint = "Reply to this message with the Solana wallet address.";
        let ask = |amount: &str| {
            format!("📤 <b>Send {amount}</b>\n\n<b>Step 2:</b> Enter destination address\n\n{hint}\n\n<b>Format:</b> Base58 public key\n<b>Example:</b> <code>{from}</code>\n\n{INPUT_TIME_HINT}")
        };
        let cancel = vec![row(&[("❌ Cancel", "send_select_native-sol".into())])];
        assert_eq!(card(&test), (ask("25% (~0.4999925 SOL)"), cancel.clone()));

        reply(&test, "nobody").await;
        assert_eq!(said(&test), BAD_ADDRESS);
        reply(&test, &to.to_base58()).await;
        let (text, _) = card(&test);
        assert_eq!(text, format!("✅ <b>Send Confirmation</b>\n\n<b>Amount:</b> 25% (~0.4999925 SOL)\n<b>To:</b> <code>{to}</code>\n\n⚠️ <b>Please confirm this transaction</b>\nThis action cannot be undone."));

        let confirm = data_of(&test, "✅ Confirm Send");
        assert_eq!(press(&test, &confirm).await, "✅ Transaction submitted");
        let waiting = &test.tg.calls("editMessageText").pop().unwrap();
        assert_eq!(
            waiting["text"],
            "⏳ <b>Sending…</b>\n\nSending 25% (~0.4999925 SOL)...\n\n<i>This usually takes a few seconds.</i>"
        );
        assert_eq!(waiting["reply_markup"], json!({ "inline_keyboard": [] }));
        let (text, rows) = card(&test);
        let done = format!("✅ <b>Transaction Completed</b>\n\nSent 0.4999925 SOL\nTo: <code>{to}</code>\n\n<a href=");
        assert!(text.starts_with(&done), "{text}");
        assert_eq!(rows, [row(&[("← Back to Wallet", "main_wallet".into())])]);
        let paid = message(&test.chain.payments()[0]);
        assert_eq!(paid.instructions[0].data[4..], 499_992_500_u64.to_le_bytes());

        // The same press again, and the button after a restart, pay nothing.
        assert_eq!(press(&test, &confirm).await, "");
        assert_eq!(test.chain.payments().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_typed_amount_must_fit_the_balance() {
        let test = test_app();
        usual(&test);
        assert_eq!(press(&test, "send_amount_native-sol_CUSTOM").await, "Send the amount as a message");
        let ask = |symbol: &str, examples: &str| {
            format!("✏️ <b>Custom Amount - {symbol}</b>\n\nReply to this message with the amount you want to send.\n\n<b>Examples:</b>\n{examples}\n\n{INPUT_TIME_HINT}")
        };
        let cancel = |name: &str| vec![row(&[("❌ Cancel", format!("send_select_{name}"))])];
        assert_eq!(card(&test), (ask("SOL", "• <code>0.5</code>\n• <code>1.25</code>"), cancel(NATIVE_SOL)));
        for (typed, reason) in [
            ("a lot", "Invalid amount format"),
            ("0", "Amount must be greater than zero"),
            ("1.99998", "Insufficient SOL balance to send this amount and pay fees"),
        ] {
            reply(&test, typed).await;
            let hint = "Reply to the prompt with an amount such as 0.5, 25% or max.";
            assert_eq!(said(&test), format!("❌ {reason}\n\n{hint}"));
        }
        reply(&test, "1.9").await;
        assert!(card(&test).0.starts_with("📤 <b>Send 1.9 SOL</b>\n"));

        press(&test, &format!("send_amount_{USDC_MINT}_CUSTOM")).await;
        let examples = "• <code>1000</code>\n• <code>250.5</code>";
        assert_eq!(card(&test), (ask("USDC", examples), cancel(&USDC_MINT.to_base58())));
        reply(&test, " 40 % ").await;
        assert!(card(&test).0.starts_with("📤 <b>Send 40 % (~2 USDC)</b>\n"));
        reply(&test, &unnamed(9).to_base58()).await;
        assert!(card(&test)
            .0
            .contains(&format!("<b>Amount:</b> 2 USDC\n<b>Token mint:</b> <code>{USDC_MINT}</code>\n")));
    }

    #[tokio::test(start_paused = true)]
    async fn a_share_of_too_little_says_why() {
        let test = test_app();
        fund(&test, 20_000, &[]);
        let reason = "❌ Not enough SOL to send this amount and pay fees (keep ~0.00003 SOL for fees)";
        assert_eq!(press(&test, "send_amount_native-sol_MAX").await, reason);
        assert_eq!(press(&test, "send_amount_native-sol").await, GENERIC_ERROR);
    }

    #[tokio::test(start_paused = true)]
    async fn everything_leaves_nothing_behind() {
        let test = test_app();
        usual(&test);
        let text = prepare(&test, "native-sol_MAX").await;
        assert!(text.contains("<b>Amount:</b> MAX (~1.99997 SOL)\n"), "{text}");
        press(&test, &data_of(&test, "✅ Confirm Send")).await;
        assert!(card(&test).0.contains("\nSent 1.999995 SOL\n"));

        let text = prepare(&test, &format!("{USDC_MINT}_MAX")).await;
        assert!(text.contains("<b>Amount:</b> 5 USDC\n"), "{text}");
        press(&test, &data_of(&test, "✅ Confirm Send")).await;
        assert!(card(&test).0.contains("\nSent 5 USDC\n"));
        assert_eq!(test.chain.payments().len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn sol_that_left_in_the_meantime_is_not_sent() {
        let test = test_app();
        usual(&test);
        prepare(&test, "native-sol_75%").await;
        fund(&test, SOL, &[]);
        assert_eq!(press(&test, &data_of(&test, "✅ Confirm Send")).await, "❌ Send failed");
        assert!(card(&test).0.starts_with("💰 Not enough SOL for fees\n"));
        prepare(&test, "native-sol_25%").await;
        test.chain.rpc.push("getBalance", Err(RpcError::json_rpc(-32000, "down")));
        assert_eq!(press(&test, &data_of(&test, "✅ Confirm Send")).await, "❌ Send failed");
        assert!(card(&test).0.starts_with("❌ Something went wrong\n"));
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_payment_without_a_result_says_so() {
        let test = test_app();
        usual(&test);
        prepare(&test, "native-sol_25%").await;
        test.chain.lose();
        let toast = press(&test, &data_of(&test, "✅ Confirm Send")).await;
        assert_eq!(toast, "⏳ Send still confirming. It may still go through.");
        prepare(&test, "native-sol_25%").await;
        test.chain.land(Duration::ZERO, status("confirmed", json!({ "InstructionError": [0, { "Custom": 1 }] })));
        assert_eq!(press(&test, &data_of(&test, "✅ Confirm Send")).await, "❌ Send failed");
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_shows_its_risks_before_the_confirmation() {
        let test = test_app();
        let delegate = 12;
        fund_extended(&test, TIMBA, 10_000_000, delegate, &[1; 32]);
        let text = prepare(&test, &format!("{TIMBA}_50%")).await;
        let warning = "This token has a permanent delegate that can transfer or burn balances.";
        let end = format!(
            "</code>\n\n⚠️ {warning}\n\n⚠️ <b>Please confirm this transaction</b>\nThis action cannot be undone."
        );
        assert!(text.ends_with(&end), "{text}");

        let frozen_for_ever = 9;
        fund_extended(&test, TIMBA, 10_000_000, frozen_for_ever, &[]);
        prepare(&test, &format!("{TIMBA}_50%")).await;
        assert_eq!(said(&test), "❌ This token is non-transferable.");
    }

    #[tokio::test(start_paused = true)]
    async fn a_token_that_changed_is_reviewed_again() {
        let test = test_app();
        usual(&test);
        press(&test, &format!("send_amount_{USDC_MINT}_MAX")).await;
        let address = unnamed(9).to_base58();
        let mint = |decimals| {
            let data = crate::wallet::testing::mint_data(decimals);
            test.chain.set_account(&USDC_MINT, &timba_protocol::address::TOKEN_PROGRAM_ID, 1, &data);
        };
        mint(9);
        reply(&test, &address).await;
        assert_eq!(said(&test), OTHER_DECIMALS);
        mint(6);
        reply(&test, &address).await;
        assert!(card(&test).0.starts_with("✅ <b>Send Confirmation</b>"));

        // The rest of the balance left before the address arrived.
        let open = |amount, decimals| {
            let kind = PromptKind::SendAddress {
                token: USDC_MINT.to_base58(),
                decimals,
                amount: Some(amount),
                amount_text: String::new(),
            };
            let at = MessageRef { chat_id: 7, message_id: 5 };
            test.app.prompts.open(Prompt { at, owner: 7, kind });
        };
        open(5_000_001, 6);
        reply(&test, &address).await;
        assert_eq!(said(&test), "❌ Insufficient token balance");
        open(1, 5);
        reply(&test, &address).await;
        assert_eq!(said(&test), OTHER_DECIMALS);
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancelled_payment_goes_back_to_the_amounts() {
        let test = test_app();
        usual(&test);
        prepare(&test, "native-sol_25%").await;
        let (confirm, cancel) = (data_of(&test, "✅ Confirm Send"), data_of(&test, "❌ Cancel"));
        assert_eq!(press(&test, &cancel).await, "Send cancelled");
        assert!(card(&test).0.starts_with("📤 <b>Send</b>\n"));
        for data in [cancel, confirm] {
            assert_eq!(press(&test, &data).await, EXPIRED);
        }
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_transfer_is_sent() {
        let test = test_app();
        usual(&test);
        let at = MessageRef { chat_id: 7, message_id: 5 };
        let request = Request::Send {
            token: NATIVE_SOL.into(),
            ticker: "SOL".into(),
            transfer: Transfer::Wrap { lamports: 5 },
            amount_text: "MAX".into(),
        };
        test.app.states.wallet.approvals.add(at, "a".into(), 7, request);
        assert_eq!(press(&test, "confirm_send_a").await, GENERIC_ERROR);
        let filled = use_reply(&test.message("5", false), at, &PromptKind::DepositUsd, "5").await;
        assert_eq!(filled.unwrap_err().to_string(), "this prompt is not for a transfer");
        assert!(test.chain.sent().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_busy_chat_shows_no_confirmation() {
        let test = test_app();
        usual(&test);
        press(&test, "send_amount_native-sol_25%").await;
        test.tg.limit("editMessageCaption", 120);
        reply(&test, &unnamed(9).to_base58()).await;
        let answer = said(&test);
        assert_eq!(answer, "Telegram could not show the wallet card. Please try your reply again in a moment.");
        reply(&test, &unnamed(9).to_base58()).await;
        assert!(card(&test).0.starts_with("✅ <b>Send Confirmation</b>"));
        assert_ne!(test.tg.calls("editMessageCaption").pop().unwrap()["reply_markup"], Value::Null);
    }
}
