//! What each button means. Anyone can send any callback data, so nothing in it is trusted.
//!
//! Old messages keep their buttons, so the patterns must stay. No two of them match the same data,
//! so their order does not matter, except for [`Button::Unknown`].

use crate::error::GENERIC_ERROR;

/// A pressed button, with the part of its data that the handler reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button<'a> {
    // Deposits
    DepositMenu,
    LightningDeposit,
    SolanaDeposit,
    CustomLightningAmount,
    LightningUsd(&'a str),
    /// A button from when amounts were in sats. They must never be read as dollars.
    LightningSats,
    LightningOrder(OrderAction, &'a str),
    // Wallet
    Wallet,
    WalletRefresh,
    WalletPage(u32),
    WalletSettings,
    Positions,
    PositionPage {
        page: u32,
        refresh: bool,
    },
    SendMenu,
    WrapMenu,
    UnwrapMenu,
    CustomWrapAmount,
    WrapAmount(&'a str),
    ConfirmUnwrap(&'a str),
    ConfirmWrap(&'a str),
    SendToken(&'a str),
    CancelSend(&'a str),
    SendAmount(&'a str),
    ConfirmSend(&'a str),
    ExportKey,
    ConfirmExportKey,
    // Chat settings: the data after `chat_defaults_`
    ChatSettings(&'a str),
    // Games
    JoinGame(&'a str),
    RefreshGame(&'a str),
    /// A button that starts, changes or cancels a game setup. The whole data.
    GameSetup(&'a str),
    RetiredGameSetup,
    ActiveListHeader,
    ActivePage(u32),
    PublicPage(&'a str),
    GamesTab(&'a str),
    GamesRefresh(&'a str),
    // Tips
    TipsTab(&'a str),
    TipsRefresh(&'a str),
    // Swaps
    SwapMenu,
    SwapFrom(&'a str),
    SwapTo {
        from: &'a str,
        to: &'a str,
    },
    SwapAmount {
        from: &'a str,
        to: &'a str,
        amount: &'a str,
    },
    ConfirmSwap(&'a str),
    RetrySwap(&'a str),
    BuyAlertSwap(&'a str),
    // Services
    FaucetClaim(u64),
    FaucetCancel(u64),
    Finance(&'a str),
    WrappedPost(&'a str),
    WrappedCancel(&'a str),
    /// Any button of the EVM bot. The whole data.
    Evm(&'a str),
    Noop,
    /// Looks like a button of a game that the bot no longer knows.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderAction {
    Create,
    Status,
    Cancel,
}

/// Every button after `chat_defaults_`, so that a forged one never reaches the settings.
const CHAT_SETTINGS: &[&str] = &[
    "game_coinflip",
    "game_giveaway",
    "clear_token",
    "clear_coinflip",
    "clear_giveaway",
    "clear_timeout",
    "clear_video_coinflip",
    "clear_video_giveaway",
    "clear_video_buy_alerts",
    "clear_join_notifications",
    "token",
    "coinflip",
    "giveaway",
    "timeout",
    "privacy_coinflip",
    "privacy_giveaway",
    "video_coinflip",
    "video_giveaway",
    "join_notifications",
    "public_game_feed",
    "buy_alerts",
    "buy_alerts_media",
    "set_public_game_feed_on",
    "set_public_game_feed_off",
    "set_buy_alerts_on",
    "set_buy_alerts_off",
    "set_buy_alerts_min_off",
    "set_buy_alerts_min_01",
    "set_buy_alerts_min_05",
    "set_buy_alerts_min_1",
    "set_buy_alerts_min_custom",
    "set_video_coinflip",
    "set_video_giveaway",
    "set_video_buy_alerts",
    "disable_video_coinflip",
    "disable_video_giveaway",
    "disable_video_buy_alerts",
    "set_privacy_coinflip_public",
    "set_privacy_coinflip_private",
    "set_privacy_coinflip_clear",
    "set_privacy_giveaway_public",
    "set_privacy_giveaway_private",
    "set_privacy_giveaway_clear",
    "set_join_external_on",
    "set_join_external_off",
    "set_join_rate_0",
    "set_join_rate_1",
    "set_join_rate_5",
    "set_join_rate_10",
    "set_join_rate_custom",
    "cancel",
];

/// Reads what follows a prefix.
type Parse<'a> = fn(&'a str) -> Option<Button<'a>>;

impl<'a> Button<'a> {
    pub fn parse(data: &'a str) -> Option<Self> {
        Some(match data {
            "wallet_deposit" => Self::DepositMenu,
            "wallet_lightning" => Self::LightningDeposit,
            "deposit_solana" => Self::SolanaDeposit,
            "ln_custom" => Self::CustomLightningAmount,
            "main_wallet" => Self::Wallet,
            "wallet_refresh" => Self::WalletRefresh,
            // The Cancel button of the private key warning says only `settings`.
            "wallet_settings" | "settings" => Self::WalletSettings,
            "wallet_positions" => Self::Positions,
            "cmd_withdraw" => Self::SendMenu,
            "cmd_wrap" => Self::WrapMenu,
            "cmd_unwrap" => Self::UnwrapMenu,
            "wrap_custom" => Self::CustomWrapAmount,
            "unwrap_confirm" => Self::ConfirmUnwrap(""),
            "cmd_privatekey" => Self::ExportKey,
            "confirm_privatekey" => Self::ConfirmExportKey,
            "cmd_swap" => Self::SwapMenu,
            "active_list:noop" => Self::ActiveListHeader,
            "noop" => Self::Noop,
            _ => return Self::parse_prefix(data),
        })
    }

    fn parse_prefix(data: &'a str) -> Option<Self> {
        let after = |prefix: &str| data.strip_prefix(prefix);
        if let Some(setting) = after("chat_defaults_") {
            return CHAT_SETTINGS.contains(&setting).then_some(Self::ChatSettings(setting));
        }
        if let Some(position) = after("wallet_pos_") {
            let refresh = position.strip_prefix("r_");
            let page = number(refresh.unwrap_or(position))?;
            return Some(Self::PositionPage { page, refresh: refresh.is_some() });
        }
        // Prefixes that own everything that starts with them, valid or not.
        let owned: &[(&str, Parse<'a>)] = &[
            ("ln_usd:", |usd| is_usd(usd).then_some(Self::LightningUsd(usd))),
            ("ln_quote:", |sats| is_digits(sats).then_some(Self::LightningSats)),
            ("ln_create:", |id| order(OrderAction::Create, id)),
            ("ln_status:", |id| order(OrderAction::Status, id)),
            ("ln_cancel:", |id| order(OrderAction::Cancel, id)),
            ("wallet_page_", |page| number(page).map(Self::WalletPage)),
            ("wrap_amount_", |amount| Some(Self::WrapAmount(amount))),
            ("confirm_unwrap_", |id| Some(Self::ConfirmUnwrap(id))),
            ("confirm_wrap_", |id| Some(Self::ConfirmWrap(id))),
            ("send_select_", |token| Some(Self::SendToken(token))),
            ("cancel_send_", |id| Some(Self::CancelSend(id))),
            ("send_amount_", |amount| Some(Self::SendAmount(amount))),
            ("confirm_send_", |id| Some(Self::ConfirmSend(id))),
            ("confirm_game_", |_| Some(Self::RetiredGameSetup)),
            ("confirm_timeout_", |_| Some(Self::RetiredGameSetup)),
            ("confirm_visibility_", |_| Some(Self::RetiredGameSetup)),
            ("confirm_min_players_", |_| Some(Self::RetiredGameSetup)),
            ("faucet:claim:", |id| number(id).map(Self::FaucetClaim)),
            ("faucet:cancel:", |id| number(id).map(Self::FaucetCancel)),
            ("games_tab:", |tab| is_tab(tab, &["won", "lost", "cancelled", "all"]).then_some(Self::GamesTab(tab))),
            ("games_refresh:", |owner| is_digits(owner).then_some(Self::GamesRefresh(owner))),
            ("tips_tab:", |tab| is_tab(tab, &["received", "sent", "all"]).then_some(Self::TipsTab(tab))),
            ("tips_refresh:", |owner| is_digits(owner).then_some(Self::TipsRefresh(owner))),
            ("active_page:", |page| number(page).map(Self::ActivePage)),
            ("public_page:", |page| is_public_page(page).then_some(Self::PublicPage(page))),
            ("finance:", |period| matches!(period, "7d" | "30d" | "90d").then_some(Self::Finance(period))),
            ("wrapped:post:", |id| Some(Self::WrappedPost(id))),
            ("wrapped:cancel:", |id| Some(Self::WrappedCancel(id))),
            ("confirm_swap_", |id| Some(Self::ConfirmSwap(id))),
            ("swap_from_", |token| Some(Self::SwapFrom(token))),
            ("swap_to_", |tokens| {
                let (from, to) = tokens.split_once('_')?;
                Some(Self::SwapTo { from, to })
            }),
            ("swap_amount_", |choice| {
                let (from, choice) = choice.split_once('_')?;
                let (to, amount) = choice.split_once('_')?;
                Some(Self::SwapAmount { from, to, amount })
            }),
            ("swap_retry_", |id| Some(Self::RetrySwap(id))),
            ("buy_alert_", |mint| Some(Self::BuyAlertSwap(mint))),
        ];
        if let Some((payload, parse)) = owned.iter().find_map(|(prefix, parse)| Some((after(prefix)?, parse))) {
            return parse(payload);
        }
        if is_game_setup(data) {
            return Some(Self::GameSetup(data));
        }
        if ["evm:", "evm_wallet_", "evs:", "game_choice:", "game_network", "game_token:"]
            .iter()
            .any(|prefix| data.starts_with(prefix))
        {
            return Some(Self::Evm(data));
        }
        let (action, rest) = data.split_once('_')?;
        let address = rest.split('_').next().unwrap_or_default();
        match action {
            _ if action.is_empty() || address.is_empty() => None,
            "join" => Some(Self::JoinGame(address)),
            "refresh" => Some(Self::RefreshGame(address)),
            // Buttons of other features that no longer exist.
            "send" | "swap" | "wrap" | "confirm" | "amount" | "players" | "slider" | "admin" | "info" => None,
            _ => Some(Self::Unknown),
        }
    }

    /// Whether the button works on old messages without an answer about its age.
    pub fn ignores_age(self) -> bool {
        if let Self::Evm(data) = self {
            // The chain decides about a game, and a proposal for a withdrawal has its own end.
            return data.starts_with("evm:");
        }
        matches!(
            self,
            Self::DepositMenu
                | Self::LightningDeposit
                | Self::SolanaDeposit
                | Self::CustomLightningAmount
                | Self::LightningUsd(_)
                | Self::LightningSats
                | Self::LightningOrder(..)
                | Self::Wallet
                | Self::WalletRefresh
                | Self::WalletPage(_)
                | Self::WalletSettings
                | Self::Positions
                | Self::PositionPage { .. }
                | Self::SendMenu
                | Self::WrapMenu
                | Self::UnwrapMenu
                | Self::CustomWrapAmount
                | Self::WrapAmount(_)
                | Self::ConfirmUnwrap(_)
                | Self::ConfirmWrap(_)
                | Self::SendToken(_)
                | Self::CancelSend(_)
                | Self::SendAmount(_)
                | Self::ConfirmSend(_)
                // Games and faucets have their own end, which their handlers check.
                | Self::JoinGame(_)
                | Self::RefreshGame(_)
                | Self::FaucetClaim(_)
                | Self::FaucetCancel(_)
        )
    }

    /// The toast for a failure that has no text of its own.
    pub fn failure(self) -> &'static str {
        match self {
            Self::BuyAlertSwap(_) => "Couldn't open Swap",
            Self::Finance(_) => "Unable to load finance report",
            _ => GENERIC_ERROR,
        }
    }
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn number<T: std::str::FromStr>(text: &str) -> Option<T> {
    is_digits(text).then(|| text.parse().ok())?
}

/// Whole dollars with up to two decimals.
fn is_usd(text: &str) -> bool {
    let (whole, cents) = text.split_once('.').unwrap_or((text, "0"));
    is_digits(whole) && is_digits(cents) && cents.len() <= 2
}

fn order(action: OrderAction, id: &str) -> Option<Button<'_>> {
    let is_id = id.len() == 36 && id.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f' | b'-'));
    is_id.then_some(Button::LightningOrder(action, id))
}

/// `won:0:123`: one of the tabs, the page and the owner of the list.
fn is_tab(text: &str, tabs: &[&str]) -> bool {
    let mut parts = text.splitn(3, ':');
    parts.next().is_some_and(|tab| tabs.contains(&tab))
        && parts.next().is_some_and(is_digits)
        && parts.next().is_some_and(is_digits)
}

/// `0` or `0:coinflip:TIMBA`, where `*` stands for any game or token.
fn is_public_page(text: &str) -> bool {
    let mut parts = text.splitn(3, ':');
    let is_ticker = |ticker: &str| {
        (1..=16).contains(&ticker.len())
            && ticker.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || b"._-".contains(&byte))
    };
    parts.next().is_some_and(|page| is_digits(page) && page.len() <= 4)
        && match (parts.next(), parts.next()) {
            (None, _) => true,
            (Some("coinflip" | "giveaway" | "*"), Some(ticker)) => ticker == "*" || is_ticker(ticker),
            _ => false,
        }
}

fn is_game_setup(data: &str) -> bool {
    let game = |rest: &str| {
        let rest = rest.strip_prefix("coinflip_").or_else(|| rest.strip_prefix("giveaway_"));
        rest.map(str::to_string)
    };
    let is_amount = |text: &str| {
        let (whole, decimals) = text.split_once('.').unwrap_or((text, "0"));
        is_digits(whole) && is_digits(decimals)
    };
    // The creator's ID comes last. An amount or a number of players can come before it.
    let numbers = |prefix: &str| data.strip_prefix(prefix).and_then(game);
    if ["ga|", "gp|", "cv|", "ct|", "cm|", "cg|", "gcp|"].iter().any(|prefix| data.starts_with(prefix)) {
        return true;
    }
    if let Some(rest) = numbers("amount_") {
        return rest.split_once('_').is_some_and(|(amount, creator)| is_amount(amount) && is_digits(creator));
    }
    if let Some(rest) = numbers("players_") {
        let parts: Vec<_> = rest.split('_').collect();
        return matches!(parts[..], [amount, players, creator]
            if is_amount(amount) && is_digits(players) && is_digits(creator));
    }
    if let Some(rest) = numbers("custom_players_") {
        return rest.rsplit_once('_').is_some_and(|(amount, creator)| !amount.is_empty() && is_digits(creator));
    }
    let creator = ["custom_amount_", "type_amount_", "back_to_amounts_"].iter().find_map(|prefix| numbers(prefix));
    creator.as_deref().or_else(|| data.strip_prefix("cancel_game_setup_")).is_some_and(is_digits)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0123abcd-0123-4567-89ab-0123456789ab";

    #[test]
    fn every_button_is_known() {
        let lightning = |action: &str| format!("ln_{action}:{ID}");
        let (create, status, cancel) = (lightning("create"), lightning("status"), lightning("cancel"));
        let cases = [
            ("wallet_deposit", Button::DepositMenu),
            ("wallet_lightning", Button::LightningDeposit),
            ("deposit_solana", Button::SolanaDeposit),
            ("ln_custom", Button::CustomLightningAmount),
            ("ln_usd:5", Button::LightningUsd("5")),
            ("ln_usd:5.25", Button::LightningUsd("5.25")),
            ("ln_quote:5000", Button::LightningSats),
            (&create, Button::LightningOrder(OrderAction::Create, ID)),
            (&status, Button::LightningOrder(OrderAction::Status, ID)),
            (&cancel, Button::LightningOrder(OrderAction::Cancel, ID)),
            ("main_wallet", Button::Wallet),
            ("wallet_refresh", Button::WalletRefresh),
            ("wallet_page_12", Button::WalletPage(12)),
            ("wallet_settings", Button::WalletSettings),
            ("settings", Button::WalletSettings),
            ("wallet_positions", Button::Positions),
            ("wallet_pos_3", Button::PositionPage { page: 3, refresh: false }),
            ("wallet_pos_r_3", Button::PositionPage { page: 3, refresh: true }),
            ("cmd_withdraw", Button::SendMenu),
            ("cmd_wrap", Button::WrapMenu),
            ("cmd_unwrap", Button::UnwrapMenu),
            ("wrap_custom", Button::CustomWrapAmount),
            ("wrap_amount_0.5", Button::WrapAmount("0.5")),
            ("unwrap_confirm", Button::ConfirmUnwrap("")),
            ("confirm_unwrap_x", Button::ConfirmUnwrap("x")),
            ("confirm_wrap_x", Button::ConfirmWrap("x")),
            ("send_select_SOL", Button::SendToken("SOL")),
            ("cancel_send_x", Button::CancelSend("x")),
            ("send_amount_SOL_25%", Button::SendAmount("SOL_25%")),
            ("confirm_send_x", Button::ConfirmSend("x")),
            ("cmd_privatekey", Button::ExportKey),
            ("confirm_privatekey", Button::ConfirmExportKey),
            ("join_abc", Button::JoinGame("abc")),
            ("join_abc_old", Button::JoinGame("abc")),
            ("refresh_abc", Button::RefreshGame("abc")),
            ("confirm_game_x", Button::RetiredGameSetup),
            ("confirm_timeout_x", Button::RetiredGameSetup),
            ("confirm_visibility_x", Button::RetiredGameSetup),
            ("confirm_min_players_x", Button::RetiredGameSetup),
            ("active_list:noop", Button::ActiveListHeader),
            ("active_page:2", Button::ActivePage(2)),
            ("public_page:0", Button::PublicPage("0")),
            ("public_page:9999:coinflip:TIMBA", Button::PublicPage("9999:coinflip:TIMBA")),
            ("public_page:1:*:*", Button::PublicPage("1:*:*")),
            ("public_page:1:giveaway:A.B_C-1", Button::PublicPage("1:giveaway:A.B_C-1")),
            ("games_tab:won:0:7", Button::GamesTab("won:0:7")),
            ("games_tab:lost:1:7", Button::GamesTab("lost:1:7")),
            ("games_tab:cancelled:1:7", Button::GamesTab("cancelled:1:7")),
            ("games_tab:all:1:7", Button::GamesTab("all:1:7")),
            ("games_refresh:7", Button::GamesRefresh("7")),
            ("tips_tab:received:0:7", Button::TipsTab("received:0:7")),
            ("tips_tab:sent:1:7", Button::TipsTab("sent:1:7")),
            ("tips_tab:all:1:7", Button::TipsTab("all:1:7")),
            ("tips_refresh:7", Button::TipsRefresh("7")),
            ("cmd_swap", Button::SwapMenu),
            ("swap_from_SOL", Button::SwapFrom("SOL")),
            ("swap_to_SOL_a_b", Button::SwapTo { from: "SOL", to: "a_b" }),
            ("swap_amount_SOL_x_25%", Button::SwapAmount { from: "SOL", to: "x", amount: "25%" }),
            ("confirm_swap_x", Button::ConfirmSwap("x")),
            ("swap_retry_x", Button::RetrySwap("x")),
            ("buy_alert_mint", Button::BuyAlertSwap("mint")),
            ("faucet:claim:4", Button::FaucetClaim(4)),
            ("faucet:cancel:4", Button::FaucetCancel(4)),
            ("finance:7d", Button::Finance("7d")),
            ("finance:30d", Button::Finance("30d")),
            ("finance:90d", Button::Finance("90d")),
            ("wrapped:post:x", Button::WrappedPost("x")),
            ("wrapped:cancel:x", Button::WrappedCancel("x")),
            ("noop", Button::Noop),
            ("other_abc", Button::Unknown),
            ("info2_abc_x", Button::Unknown),
        ];
        for (data, button) in cases {
            assert_eq!(Button::parse(data), Some(button), "{data}");
        }
        for data in ["evm:x", "evm_wallet_x", "evs:x_y", "game_choice:1:evm", "game_network", "game_token:x"] {
            assert_eq!(Button::parse(data), Some(Button::Evm(data)));
        }
    }

    #[test]
    fn game_setup_buttons_have_strict_parts() {
        for data in [
            "ga|x",
            "gp|x",
            "cv|x",
            "ct|x",
            "cm|x",
            "cg|x",
            "gcp|x",
            "amount_coinflip_5_7",
            "amount_giveaway_5.25_7",
            "players_coinflip_5.5_2_7",
            "custom_players_giveaway_any thing_7",
            "custom_amount_coinflip_7",
            "type_amount_coinflip_7",
            "back_to_amounts_giveaway_7",
            "cancel_game_setup_7",
        ] {
            assert_eq!(Button::parse(data), Some(Button::GameSetup(data)));
        }
        for data in [
            "amount_poker_5_7",
            "amount_coinflip_x_7",
            "amount_coinflip_5._7",
            "amount_coinflip_5_x",
            "amount_coinflip_5",
            "players_coinflip_5_2",
            "players_coinflip_5_2_7_1",
            "players_coinflip_5_x_7",
            "players_coinflip_x_2_7",
            "players_coinflip_5_2_x",
        ] {
            assert_eq!(Button::parse(data), None, "{data}");
        }
        // The generic game handler answers these, because no other pattern takes them.
        for data in ["custom_players_giveaway__7", "custom_amount_coinflip_x", "cancel_game_setup_x"] {
            assert_eq!(Button::parse(data), Some(Button::Unknown), "{data}");
        }
    }

    #[test]
    fn chat_settings_come_only_from_the_list() {
        for setting in CHAT_SETTINGS {
            let data = format!("chat_defaults_{setting}");
            assert!(data.len() <= 64, "Telegram allows 64 bytes");
            assert_eq!(Button::parse(&data), Some(Button::ChatSettings(setting)));
        }
        assert_eq!(Button::parse("chat_defaults_set_join_rate_99"), None);
        assert_eq!(Button::parse("chat_defaults_"), None);
    }

    #[test]
    fn forged_data_means_nothing() {
        let long = format!("wallet_page_{}", "9".repeat(40));
        for data in [
            "",
            "_",
            "join_",
            "refresh__x",
            "_abc",
            "abc",
            "🎲",
            "ln_usd:5.",
            "ln_usd:.5",
            "ln_usd:5.123",
            "ln_usd:-5",
            "ln_usd:5e3",
            "ln_quote:",
            "ln_quote:x",
            "ln_create:x",
            "ln_create:0123ABCD-0123-4567-89ab-0123456789ab",
            "wallet_page_x",
            "wallet_page_",
            &long,
            "wallet_pos_r_",
            "wallet_pos_-1",
            "faucet:claim:x",
            "faucet:other:1",
            "faucet:claim:99999999999999999999999",
            "finance:1d",
            "active_page:x",
            "games_tab:won:0",
            "games_tab:best:0:7",
            "games_tab:won:x:7",
            "games_tab:won:0:x",
            "games_refresh:x",
            "games_tab:sent:0:7",
            "tips_tab:won:0:7",
            "tips_tab:sent:x:7",
            "tips_refresh:x",
            "public_page:x",
            "public_page:",
            "public_page:12345",
            "public_page:1:coinflip",
            "public_page:1:poker:TIMBA",
            "public_page:1:*:timba",
            "public_page:1:*:",
            "public_page:1:*:ABCDEFGHIJKLMNOPQ",
            "swap_to_SOL",
            "swap_amount_SOL_x",
            "send_x",
            "swap_x",
            "wrap_x",
            "confirm_x",
            "amount_x",
            "players_x",
            "slider_x",
            "admin_x",
            "info_x",
        ] {
            assert_eq!(Button::parse(data), None, "{data}");
        }
    }

    #[test]
    fn a_failure_without_a_text_of_its_own_says_what_did_not_open() {
        assert_eq!(Button::BuyAlertSwap("mint").failure(), "Couldn't open Swap");
        assert_eq!(Button::Finance("7d").failure(), "Unable to load finance report");
        assert_eq!(Button::DepositMenu.failure(), GENERIC_ERROR);
    }

    #[test]
    fn buttons_whose_handlers_know_their_end_ignore_age_and_the_others_do_not() {
        for data in [
            "wallet_deposit",
            "ln_custom",
            "main_wallet",
            "confirm_send_x",
            "join_x",
            "faucet:claim:1",
            "evm:r:x",
            "evm:w:1",
        ] {
            assert!(Button::parse(data).unwrap().ignores_age(), "{data}");
        }
        for data in [
            "confirm_swap_x",
            "ga|x",
            "cmd_privatekey",
            "confirm_privatekey",
            "noop",
            "other_x",
            "evm_wallet_withdraw",
            "evs:1:1:0",
            "game_choice:1:evm",
        ] {
            assert!(!Button::parse(data).unwrap().ignores_age(), "{data}");
        }
    }
}
