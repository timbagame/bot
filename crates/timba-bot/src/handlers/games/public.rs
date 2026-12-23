//! `/public`: the open games that everybody can join, also those of other apps.

use timba_protocol::address::WRAPPED_SOL_MINT;
use timba_protocol::contracts::GameType;

use super::card::ticker;
use super::lists::List;
use crate::games::{self, GameView};
use crate::telegram::{harmless, without_joiners, Ctx, Outgoing};

const USAGE: &str =
    "Usage: <code>/public [coinflip|giveaway] [TICKER]</code>\nExample: <code>/public coinflip TIMBA</code>";
/// Stands for any game or any token in the data of a button.
const ANY: &str = "*";
/// So the data of a button always fits.
const LONGEST_TICKER: usize = 16;

/// Which games a user wants to see.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Filter {
    kind: Option<GameType>,
    ticker: Option<String>,
}

impl Filter {
    /// Reads the words after the command, or nothing when they make no sense.
    fn parse<'a>(words: impl Iterator<Item = &'a str>) -> Option<Self> {
        let mut filter = Self::default();
        for word in words {
            let kind = match word.to_lowercase().as_str() {
                "coinflip" | "flip" | "cf" => Some(GameType::Coinflip),
                "giveaway" | "give" | "ga" => Some(GameType::Giveaway),
                _ => None,
            };
            let is_new = match kind {
                Some(kind) => filter.kind.replace(kind).is_none(),
                None => {
                    // People copy tickers from messages.
                    let word = without_joiners(word);
                    let ticker = word.strip_prefix('$').unwrap_or(&word).to_uppercase();
                    is_ticker(&ticker) && filter.ticker.replace(ticker).is_none()
                }
            };
            if !is_new {
                return None;
            }
        }
        Some(filter)
    }

    /// Reads the data of a button: a page, and `:coinflip:TIMBA` when there is a filter.
    fn from_button(data: &str) -> Option<(usize, Self)> {
        let mut parts = data.splitn(3, ':');
        let page = parts.next()?.parse().ok()?;
        let mut chosen = || parts.next().filter(|part| *part != ANY);
        let kind = chosen().and_then(GameType::from_name);
        Some((page, Self { kind, ticker: chosen().map(str::to_string) }))
    }

    fn data(&self) -> String {
        if *self == Self::default() {
            return String::new();
        }
        let kind = self.kind.map_or(ANY, |kind| kind.name());
        format!(":{kind}:{}", self.ticker.as_deref().unwrap_or(ANY))
    }

    fn label(&self) -> Option<String> {
        let kind = self.kind.map(|kind| match kind {
            GameType::Coinflip => "Coinflip",
            GameType::Giveaway => "Giveaway",
        });
        let ticker = self.ticker.as_deref().map(harmless);
        let parts: Vec<&str> = kind.into_iter().chain(ticker.as_deref()).collect();
        (!parts.is_empty()).then(|| parts.join(" • "))
    }

    fn takes(&self, game: &GameView) -> bool {
        let has_ticker = |wanted: &String| {
            let is_sol = game.token.mint == WRAPPED_SOL_MINT && wanted == "SOL";
            is_sol || without_joiners(&ticker(&game.token)).eq_ignore_ascii_case(wanted)
        };
        self.kind.is_none_or(|kind| kind == game.kind) && self.ticker.as_ref().is_none_or(has_ticker)
    }

    fn list<'a>(&self, games: &'a [GameView]) -> List<'a> {
        let label = self.label();
        List {
            icon: "🌐",
            title: "Active Public Games",
            games: games.iter().filter(|game| self.takes(game)).collect(),
            empty: match &label {
                Some(label) => format!("No active public games match {label}."),
                None => "No active public games found.".into(),
            },
            filter: label,
            prefix: "public_page:",
            suffix: self.data(),
        }
    }
}

fn is_ticker(text: &str) -> bool {
    let is_part = |byte: u8| byte.is_ascii_uppercase() || byte.is_ascii_digit() || b"._-".contains(&byte);
    (1..=LONGEST_TICKER).contains(&text.len()) && text.bytes().all(is_part)
}

/// `/public`
pub async fn public(ctx: &Ctx) -> anyhow::Result<()> {
    let text = ctx.message().and_then(|message| message.text.as_deref()).unwrap_or_default();
    let Some(filter) = Filter::parse(text.split_whitespace().skip(1)) else {
        ctx.reply_to_sender(Outgoing::html(USAGE)).await?;
        return Ok(());
    };
    let games = games::public_games(&ctx.app).await?;
    filter.list(&games).send(ctx).await
}

/// The page and the filters, such as `0:coinflip:TIMBA`.
pub async fn show_public_page(ctx: &Ctx, data: &str) -> anyhow::Result<()> {
    let Some((page, filter)) = Filter::from_button(data) else {
        ctx.answer("Invalid page request.").await;
        return Ok(());
    };
    ctx.with_grace("", async {
        let games = games::public_games(&ctx.app).await?;
        filter.list(&games).turn(ctx, page).await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::super::testing::{app, coinflip};
    use super::*;
    use crate::testing::ERROR_SHOWN;

    fn filter(kind: Option<GameType>, ticker: Option<&str>) -> Filter {
        Filter { kind, ticker: ticker.map(str::to_string) }
    }

    #[test]
    fn users_choose_a_game_and_a_token() {
        let parse = |text: &str| Filter::parse(text.split_whitespace());
        assert_eq!(parse(""), Some(Filter::default()));
        for word in ["coinflip", "Flip", "CF"] {
            assert_eq!(parse(word), Some(filter(Some(GameType::Coinflip), None)), "{word}");
        }
        for word in ["giveaway", "give", "ga"] {
            assert_eq!(parse(word), Some(filter(Some(GameType::Giveaway), None)), "{word}");
        }
        assert_eq!(parse("$timba"), Some(filter(None, Some("TIMBA"))));
        assert_eq!(parse("a.b_c-1 ga"), Some(filter(Some(GameType::Giveaway), Some("A.B_C-1"))));
        for wrong in ["cf ga", "cf cf", "TIMBA USDC", "cf TIMBA 3", "$", "TÍMBA", "<b>", "ABCDEFGHIJKLMNOPQ"] {
            assert_eq!(parse(wrong), None, "{wrong}");
        }
        assert_eq!(parse("ABCDEFGHIJKLMNOP").unwrap().ticker.unwrap().len(), 16);
    }

    #[test]
    fn a_button_keeps_the_filter() {
        for (chosen, data, label) in [
            (Filter::default(), "", None),
            (filter(Some(GameType::Coinflip), None), ":coinflip:*", Some("Coinflip")),
            (filter(None, Some("TIMBA")), ":*:TIMBA", Some("TIMBA")),
            (filter(Some(GameType::Giveaway), Some("TIMBA")), ":giveaway:TIMBA", Some("Giveaway • TIMBA")),
        ] {
            assert_eq!((chosen.data().as_str(), chosen.label().as_deref()), (data, label));
            assert_eq!(Filter::from_button(&format!("3{data}")), Some((3, chosen)), "{data}");
        }
        assert_eq!(Filter::from_button("x"), None);
    }

    #[test]
    fn a_list_has_only_the_games_that_match() {
        let timba = coinflip(&[]);
        let mut sol = GameView { kind: GameType::Giveaway, ..coinflip(&[]) };
        sol.token.mint = WRAPPED_SOL_MINT;
        let games = [timba, sol];
        let found = |filter: &Filter| {
            let list = filter.list(&games);
            list.games.iter().map(|game| game.kind.name()).collect::<Vec<_>>()
        };
        assert_eq!(found(&Filter::default()), ["coinflip", "giveaway"]);
        assert_eq!(found(&filter(Some(GameType::Coinflip), None)), ["coinflip"]);
        assert_eq!(found(&filter(None, Some("TIMBA"))), ["coinflip"]);
        assert_eq!(found(&filter(Some(GameType::Giveaway), Some("TIMBA"))), [""; 0]);
        for ticker in ["SOL", "WSOL"] {
            assert_eq!(found(&filter(None, Some(ticker))), ["giveaway"], "{ticker}");
        }
        assert_eq!(Filter::default().list(&[]).empty, "No active public games found.");
        let timba = filter(None, Some("TIMBA"));
        assert_eq!(timba.list(&[]).empty, "No active public games match TIMBA.");
        assert_eq!((timba.list(&[]).filter.as_deref(), timba.list(&[]).suffix.as_str()), (Some("TIMBA"), ":*:TIMBA"));
    }

    #[test]
    fn a_ticker_can_come_from_a_message() {
        let mut game = coinflip(&[]);
        game.token.ticker = "ERROR".into();
        let games = [game];
        for typed in ["error", ERROR_SHOWN, &format!("${ERROR_SHOWN}")] {
            let chosen = Filter::parse([typed].into_iter()).unwrap();
            assert_eq!(chosen, filter(None, Some("ERROR")), "{typed}");
            let list = chosen.list(&games);
            assert_eq!((list.games.len(), list.filter.as_deref()), (1, Some(ERROR_SHOWN)));
            assert_eq!(
                (list.suffix.as_str(), chosen.list(&[]).empty),
                (":*:ERROR", format!("No active public games match {ERROR_SHOWN}."),)
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn wrong_words_and_buttons_change_nothing() {
        let test = app();
        public(&test.message("/public cf ga", false)).await.unwrap();
        let sent = &test.tg.calls("sendMessage")[0];
        assert_eq!((sent["text"].as_str(), sent["parse_mode"].as_str()), (Some(USAGE), Some("HTML")));
        show_public_page(&test.press("public_page:x", true), "x").await.unwrap();
        assert_eq!(test.tg.calls("answerCallbackQuery")[0]["text"], "Invalid page request.");
        assert_eq!(test.tg.methods().len(), 2);
    }
}
