//! What `/games` and `/tips` share: a list with someone's own history, in tabs and pages that only
//! they can turn.
//!
//! The buttons send `<list>_tab:<tab>:<page>:<owner>` and `<list>_refresh:<owner>`.

use std::future::Future;

use frankenstein::types::InlineKeyboardMarkup;

use super::games::names::presentable;
use crate::keyboards::Keyboard;
use crate::telegram::{Ctx, Outgoing};

const PER_PAGE: usize = 5;

/// A button that opens a part of a list.
pub struct TabButton {
    pub label: &'static str,
    /// The tab in the data of the button.
    pub name: &'static str,
    /// The entries behind it.
    pub count: usize,
}

/// The number of pages, and the one that exists closest to `page`.
fn pages(count: usize, page: usize) -> (usize, usize) {
    let pages = count.div_ceil(PER_PAGE);
    (pages, page.min(pages.saturating_sub(1)))
}

/// The entries of a page, and ` • Page 2/3` for the title when there are several pages.
pub fn page_of<T>(entries: &[T], page: usize) -> (&[T], String) {
    let (pages, page) = pages(entries.len(), page);
    let place = if pages > 1 { format!(" • Page {}/{pages}", page + 1) } else { String::new() };
    (entries.chunks(PER_PAGE).nth(page).unwrap_or_default(), place)
}

/// The tabs in a row, then the moves between pages. `open` is the name of the open tab.
pub fn keyboard(list: &str, owner: u64, tabs: &[TabButton], open: &str, page: usize) -> InlineKeyboardMarkup {
    let data = |tab: &str, page: usize| format!("{list}_tab:{tab}:{page}:{owner}");
    let mut keyboard = Keyboard::new();
    let mut count = 0;
    for tab in tabs {
        let label = format!("{} ({})", tab.label, tab.count);
        let is_open = tab.name == open;
        if is_open {
            count = tab.count;
        }
        keyboard = keyboard.text(if is_open { format!("[{label}]") } else { label }, data(tab.name, 0));
    }
    keyboard = keyboard.row();
    let (pages, page) = pages(count, page);
    if page > 0 {
        keyboard = keyboard.text("◀ Prev", data(open, page - 1));
    }
    keyboard = keyboard.text("🔁 Refresh", format!("{list}_refresh:{owner}"));
    if page + 1 < pages {
        keyboard = keyboard.text("Next ▶", data(open, page + 1));
    }
    keyboard.build()
}

/// The name above the list of the sender: the `@username`, or else the first name. Not HTML yet.
pub fn owner_name(ctx: &Ctx) -> String {
    let from = ctx.from();
    let name = match from.and_then(|user| user.username.as_ref()) {
        Some(username) => format!("@{username}"),
        None => from.map(|user| user.first_name.clone()).unwrap_or_default(),
    };
    presentable(&name).unwrap_or_else(|| "Player".into())
}

/// Reads the tab, the page and the owner of a list, such as `won:0:123`. Tells the user when the
/// data makes no sense.
pub async fn pressed_tab<'a, T>(
    ctx: &Ctx,
    data: &'a str,
    parse: impl FnOnce(&str) -> Option<T>,
) -> Option<(T, usize, &'a str)> {
    let mut parts = data.splitn(3, ':');
    let tab = parts.next().and_then(parse);
    let page = parts.next().and_then(|page| page.parse().ok());
    let pressed = tab.zip(page).zip(parts.next()).map(|((tab, page), owner)| (tab, page, owner));
    if pressed.is_none() {
        ctx.answer("Invalid request.").await;
    }
    pressed
}

/// Shows another part of a list to its owner, and `toast` after that. Nobody else can turn it.
pub async fn turn(
    ctx: &Ctx,
    list: &str,
    owner: &str,
    toast: &str,
    menu: impl Future<Output = anyhow::Result<Outgoing>>,
) -> anyhow::Result<()> {
    if ctx.require_user()?.to_string() != owner {
        ctx.answer(&format!("This isn't your {list} list.")).await;
        return Ok(());
    }
    ctx.with_grace("", async {
        ctx.show(menu.await?).await?;
        ctx.answer(toast).await;
        Ok(())
    })
    .await
}
