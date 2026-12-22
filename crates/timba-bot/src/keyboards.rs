//! Buttons under messages.

use frankenstein::types::{InlineKeyboardButton, InlineKeyboardMarkup};

/// Buttons in rows. [`Keyboard::row`] starts a new row.
#[derive(Debug, Clone, Default)]
pub struct Keyboard {
    rows: Vec<Vec<InlineKeyboardButton>>,
}

impl Keyboard {
    pub fn new() -> Self {
        Self::default()
    }

    /// A button that sends `data` back to the bot.
    pub fn text(self, label: impl Into<String>, data: impl Into<String>) -> Self {
        self.button(InlineKeyboardButton::builder().text(label).callback_data(data).build())
    }

    /// A button that opens a page.
    pub fn url(self, label: impl Into<String>, url: impl Into<String>) -> Self {
        self.button(InlineKeyboardButton::builder().text(label).url(url).build())
    }

    fn button(mut self, button: InlineKeyboardButton) -> Self {
        match self.rows.last_mut() {
            Some(row) => row.push(button),
            None => self.rows.push(vec![button]),
        }
        self
    }

    pub fn row(mut self) -> Self {
        self.rows.push(Vec::new());
        self
    }

    /// The keyboard without its empty rows.
    /// The usual shares of a balance, and a button to type another amount. `data` gets `25%`,
    /// `50%`, `75%` or `MAX`.
    pub fn quick_amounts(self, data: impl Fn(&str) -> String, custom: impl Into<String>) -> Self {
        self.text("25%", data("25%"))
            .text("50%", data("50%"))
            .row()
            .text("75%", data("75%"))
            .text("MAX", data("MAX"))
            .row()
            .text("✏️ Custom Amount", custom)
            .row()
    }

    pub fn build(self) -> InlineKeyboardMarkup {
        let rows = self.rows.into_iter().filter(|row| !row.is_empty()).collect();
        InlineKeyboardMarkup::builder().inline_keyboard(rows).build()
    }

    /// `←` and `→`, where they lead to a page. `data` gives the data of the button to a page.
    fn pages(mut self, page: u32, count: u32, data: impl Fn(u32) -> String) -> Self {
        if let Some(previous) = page.checked_sub(1).filter(|_| count > 1) {
            self = self.text("←", data(previous));
        }
        match page.checked_add(1).filter(|next| *next < count) {
            Some(next) => self.text("→", data(next)),
            None => self,
        }
    }
}

/// The wallet menu. `page` counts from 0.
pub fn wallet(page: u32, page_count: u32) -> InlineKeyboardMarkup {
    Keyboard::new()
        .text("💰 Deposit", "wallet_deposit")
        .text("💸 Withdraw", "cmd_withdraw")
        .row()
        .text("🔄 Swap", "cmd_swap")
        .text("📊 Positions", "wallet_positions")
        .row()
        .text("🔁 Refresh", "wallet_refresh")
        .text("⚙️ Settings", "wallet_settings")
        .row()
        .pages(page, page_count, |page| format!("wallet_page_{page}"))
        .build()
}

pub fn evm_wallet() -> InlineKeyboardMarkup {
    Keyboard::new()
        .text("💸 Withdraw", "evm_wallet_withdraw")
        .row()
        .text("🔁 Refresh", "evm_wallet_refresh")
        .row()
        .text("⚙️ Settings", "game_network")
        .build()
}

/// The positions menu. `page` counts from 0.
pub fn positions(page: u32, page_count: u32) -> InlineKeyboardMarkup {
    Keyboard::new()
        .pages(page, page_count, |page| format!("wallet_pos_{page}"))
        .row()
        .text("🔄 Swap", "cmd_swap")
        .text("🔁 Refresh", format!("wallet_pos_r_{page}"))
        .row()
        .text("← Back to Wallet", "main_wallet")
        .build()
}

pub fn back_to_wallet() -> InlineKeyboardMarkup {
    Keyboard::new().text("← Back to Wallet", "main_wallet").build()
}

pub fn wallet_settings() -> InlineKeyboardMarkup {
    Keyboard::new()
        .text("🔧 Wrap SOL", "cmd_wrap")
        .text("🧼 Unwrap WSOL", "cmd_unwrap")
        .row()
        .text("🔐 Private Key", "cmd_privatekey")
        .row()
        .text("← Back to Wallet", "main_wallet")
        .build()
}

pub fn cancel(data: &str) -> InlineKeyboardMarkup {
    Keyboard::new().text("❌ Cancel", data).build()
}

pub fn confirm_wrap(data: &str) -> InlineKeyboardMarkup {
    confirm(("✅ Confirm Wrap", data), ("❌ Cancel", "cmd_wrap"))
}

/// Without WSOL there is no `data`, and the button does nothing.
pub fn confirm_unwrap(data: Option<&str>) -> InlineKeyboardMarkup {
    let keyboard = Keyboard::new();
    match data {
        Some(data) => keyboard.text("✅ Unwrap All WSOL", data),
        None => keyboard.text("❌ No WSOL to unwrap", "noop"),
    }
    .build()
}

/// Two choices, each with its label and data.
pub fn confirm(yes: (&str, &str), no: (&str, &str)) -> InlineKeyboardMarkup {
    Keyboard::new().text(yes.0, yes.1).row().text(no.0, no.1).build()
}

/// The labels and the data of all buttons, or their URLs.
#[cfg(test)]
pub fn buttons(keyboard: &InlineKeyboardMarkup) -> Vec<Vec<(String, String)>> {
    let button = |button: &InlineKeyboardButton| {
        let target = button.callback_data.clone().or(button.url.clone());
        (button.text.clone(), target.unwrap_or_default())
    };
    keyboard.inline_keyboard.iter().map(|row| row.iter().map(button).collect()).collect()
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::testing::section;

    fn rows(name: &str) -> Vec<Value> {
        section(include_str!("../fixtures/texts/texts.json"), name)
    }

    #[test]
    fn keyboards_match_typescript() {
        for row in rows("pages") {
            let number = |index: usize| row[index].as_u64().unwrap() as u32;
            assert_eq!(json!(buttons(&wallet(number(0), number(1)))), row[2], "{row}");
            assert_eq!(json!(buttons(&positions(number(0), number(1)))), row[3], "{row}");
        }
        let keyboards = [
            evm_wallet(),
            back_to_wallet(),
            wallet_settings(),
            cancel("cmd_swap"),
            confirm_wrap("confirm_wrap_x"),
            confirm_unwrap(Some("confirm_unwrap_x")),
            confirm_unwrap(None),
            confirm(("✅ Confirm Send", "confirm_send_x"), ("❌ Cancel", "cancel_send_x")),
        ];
        assert_eq!(json!(keyboards.each_ref().map(buttons)), json!(rows("keyboards")));
    }

    #[test]
    fn a_keyboard_has_no_empty_rows() {
        let keyboard = Keyboard::new().row().url("Open", "https://timba.cc").text("x", "noop").row().row().build();
        let row = [("Open".to_string(), "https://timba.cc".to_string()), ("x".into(), "noop".into())];
        assert_eq!(buttons(&keyboard), [row]);
        assert_eq!(buttons(&wallet(u32::MAX, u32::MAX)).len(), 4);
        assert_eq!(wallet(1, 1), wallet(0, 1), "a single page has no way back");
    }
}
