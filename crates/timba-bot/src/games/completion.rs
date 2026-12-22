//! The results that the oracle reports.

use std::sync::Arc;

use timba_runtime::warn;

use super::{parse_address, progress};
use crate::app::App;

/// A game that the oracle says is over. Anybody can say so: the bot reads the result from the
/// chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletedGame {
    pub game: String,
    /// The transaction in which the result should be.
    pub signature: String,
}

/// Reads the result of a game from the chain, shows it and saves it. An error means that the
/// oracle has to ask again. The caller runs this as a task.
pub async fn completed(app: &Arc<App>, completed: CompletedGame) -> anyhow::Result<()> {
    let CompletedGame { game: address, signature } = completed;
    let game = parse_address(&address).ok_or_else(|| anyhow::anyhow!("{address} is not an address"))?;
    let _turn = progress::turn(app, &game).await;
    if let Err(error) = progress::note_transaction(app, &game, &signature).await {
        warn!("The result of game {game} is not in {signature}: {error:#}");
    }
    if progress::open_row(app, &address)?.is_some() {
        progress::look(app, &game).await?;
        anyhow::ensure!(progress::open_row(app, &address)?.is_none(), "game {game} has no result on the chain yet");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use timba_protocol::contracts::GameType;

    use super::super::testing::{table, ONE, SOL};
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn the_result_comes_from_the_chain() {
        let table = table();
        let app = &table.test.app;
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        let joined = table.join_outside(&game, &table.stranger("bob"));
        table.shown();
        let says =
            |signature: &str| completed(app, CompletedGame { game: game.to_base58(), signature: signature.into() });

        // The oracle, or somebody else, says so too early.
        for signature in ["unknown", &joined] {
            let error = says(signature).await.unwrap_err().to_string();
            assert_eq!(error, format!("game {game} has no result on the chain yet"));
        }
        assert_eq!(table.shown(), ["stranger joined [7 stranger]/3 for 10"]);

        table.join_outside(&game, &table.stranger("eve"));
        let (_, signature) = table.chain().settle(&game).unwrap();
        says(&signature).await.unwrap();
        let shown = table.shown();
        assert_eq!(shown.len(), 1, "{shown:?}");
        assert!(shown[0].ends_with(" won 14.7 of [7 stranger stranger]/3 for 15"), "{shown:?}");
        says(&signature).await.unwrap();
        assert!(table.shown().is_empty(), "the second call has no news");
    }

    #[tokio::test(start_paused = true)]
    async fn a_wrong_signature_does_not_hide_the_result() {
        let table = table();
        table.user(7, SOL, 90 * ONE);
        let game = table.play(table.wish(GameType::Coinflip)).await;
        for name in ["bob", "eve"] {
            table.join_outside(&game, &table.stranger(name));
        }
        table.chain().settle(&game).unwrap();
        table.shown();
        let says = |game: String| completed(&table.test.app, CompletedGame { game, signature: "wrong".into() });
        says(game.to_base58()).await.unwrap();
        assert_eq!(table.shown().len(), 1);
        says(timba_protocol::Address([9; 32]).to_base58()).await.unwrap();
        assert_eq!(says("game".into()).await.unwrap_err().to_string(), "game is not an address");
        assert!(table.shown().is_empty());
    }
}
