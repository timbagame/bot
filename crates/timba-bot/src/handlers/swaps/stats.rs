//! `show-swap-stats`: how often each token was swapped.

use timba_protocol::Address;
use timba_runtime::time::iso_from_ms;

use crate::app::App;
use crate::store::Result;

pub fn print_stats(app: &App) -> anyhow::Result<()> {
    println!("{}", table(app)?);
    Ok(())
}

fn table(app: &App) -> Result<String> {
    let uses = app.stores.history.token_uses()?;
    if uses.is_empty() {
        return Ok("No successful Jupiter swaps recorded yet.".into());
    }
    let mints: Vec<Address> = uses.iter().filter_map(|token| token.mint.parse().ok()).collect();
    let tickers = app.tokens.known_tickers(&mints);
    let rows = uses.iter().map(|token| {
        let ticker = token.mint.parse().ok().and_then(|mint: Address| tickers.get(&mint));
        let columns = [
            format!("{} ({})", ticker.unwrap_or(&token.mint), token.mint),
            token.input_swaps.to_string(),
            token.output_swaps.to_string(),
            token.fee_mint_selections.to_string(),
            iso_from_ms(token.last_traded_at),
        ];
        columns.join(" | ")
    });
    let header = "Token | Input | Output | Referral fee mint | Last trade".to_string();
    Ok(std::iter::once(header).chain(rows).collect::<Vec<_>>().join("\n"))
}

#[cfg(test)]
mod tests {
    use timba_protocol::address::WRAPPED_SOL_MINT;

    use super::*;
    use crate::store::history::NewSwap;
    use crate::testing::test_app;
    use crate::tokens::registry::USDC_MINT;

    #[tokio::test]
    async fn every_token_has_a_row() {
        let app = test_app().app;
        assert_eq!(table(&app).unwrap(), "No successful Jupiter swaps recorded yet.");
        print_stats(&app).unwrap();
        let (sol, usdc) = (WRAPPED_SOL_MINT.to_base58(), USDC_MINT.to_base58());
        for (signature, output, at) in [("a", usdc.as_str(), 0), ("b", "unknown", 1_500)] {
            let swap = NewSwap {
                signature,
                wallet: "wallet",
                input_mint: &sol,
                output_mint: output,
                fee_mint: Some(&sol),
                input_ticker: "SOL",
                output_ticker: "?",
                amount_in: 1,
                amount_out: Some(1),
                referral_applied: true,
                fee_amount: None,
                fee_bps: Some(100),
                sponsor: None,
                network: "mainnet-beta",
            };
            app.stores.history.record_swap(&swap, at).unwrap();
        }
        let rows = [
            "Token | Input | Output | Referral fee mint | Last trade".to_string(),
            format!("WSOL ({sol}) | 2 | 0 | 2 | 1970-01-01T00:00:01.500Z"),
            "unknown (unknown) | 0 | 1 | 0 | 1970-01-01T00:00:01.500Z".to_string(),
            format!("USDC ({usdc}) | 0 | 1 | 0 | 1970-01-01T00:00:00.000Z"),
        ];
        assert_eq!(table(&app).unwrap(), rows.join("\n"));
    }
}
