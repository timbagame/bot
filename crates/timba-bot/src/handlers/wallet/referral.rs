//! The token accounts that receive the bot's part of the swap fees.

use std::collections::HashSet;

use anyhow::Context;
use timba_protocol::Address;
use timba_runtime::solana::instructions::create_token_account;

use crate::app::App;
use crate::tokens::registry::REFERRAL_ACCOUNT;
use crate::wallet::Payment;

/// Creates the missing accounts for these mints, and prints what happened to each one. The
/// operator pays the rent. Running it again is safe: nothing happens to an account that exists.
pub(super) async fn open(app: &App, mints: &[String]) -> anyhow::Result<()> {
    let mut seen = HashSet::new();
    for text in mints.iter().filter(|text| seen.insert(*text)) {
        let mint = Address::parse(text).ok().with_context(|| format!("{text} is not the address of a mint"))?;
        let result = open_one(app, &mint).await.with_context(|| format!("No referral token account for {mint}"))?;
        println!("{mint}: {result}");
    }
    Ok(())
}

async fn open_one(app: &App, mint: &Address) -> anyhow::Result<String> {
    let payer = app.wallet.operator()?;
    let program = app.wallet.token_facts(mint).await?.program;
    let account = program.account_of(&REFERRAL_ACCOUNT, mint);
    let existing = app.wallet.rpc().get_account_info(&account).await?;
    // Anyone can send SOL to an address where the account does not exist yet.
    if existing.is_some_and(|existing| existing.owner == program.id()) {
        return Ok("referral token account already exists".into());
    }
    let create = create_token_account(&payer.address(), &account, &REFERRAL_ACCOUNT, mint, &program.id());
    Ok(app.wallet.pay(&Payment::new("Referral token account", &payer, vec![create])).await?)
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::Duration;

    use serde_json::json;
    use timba_protocol::address::{SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID};
    use timba_runtime::solana::token::TokenProgram;
    use timba_runtime::solana::Keypair;

    use super::*;
    use crate::handlers::wallet::testing::{unnamed, TIMBA};
    use crate::testing::test_app;
    use crate::wallet::testing::{in_child, message, mint_data, status, token_data, write_secret};

    /// The key of the operator comes from a file that the environment names.
    #[test]
    fn missing_accounts_are_created_once() {
        let dir = tempfile::tempdir().unwrap();
        let test = "handlers::wallet::referral::tests::missing_accounts_are_created_once";
        if in_child(test, dir.path(), &[("OPERATOR_KEYPAIR_PATH", "key")]) {
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build();
            runtime.unwrap().block_on(create_accounts());
        }
    }

    async fn create_accounts() {
        let operator = Keypair::generate();
        write_secret(Path::new("key"), &json!(operator.to_bytes().to_vec()).to_string());
        let test = test_app();
        let (new, gift, open_mint) = (TIMBA, unnamed(1), unnamed(2));
        let token_2022 = TokenProgram::Token2022;
        test.chain.set_account(&new, &TOKEN_PROGRAM_ID, 1, &mint_data(6));
        test.chain.set_account(&gift, &token_2022.id(), 1, &mint_data(6));
        test.chain.set_account(&token_2022.account_of(&REFERRAL_ACCOUNT, &gift), &SYSTEM_PROGRAM_ID, 1, &[]);
        test.chain.set_account(&open_mint, &TOKEN_PROGRAM_ID, 1, &mint_data(6));
        let account = TokenProgram::Token.account_of(&REFERRAL_ACCOUNT, &open_mint);
        test.chain.set_account(&account, &TOKEN_PROGRAM_ID, 1, &token_data(&open_mint, &REFERRAL_ACCOUNT, 0, None));

        let run = |mints: &[Address]| {
            let mints: Vec<String> = mints.iter().map(Address::to_base58).collect();
            let app = test.app.clone();
            async move { open(&app, &mints).await }
        };
        run(&[new, open_mint, gift, new]).await.unwrap();
        let payments = test.chain.payments();
        assert_eq!(payments.len(), 2);
        for (wire, mint, program) in [(&payments[0], new, TokenProgram::Token), (&payments[1], gift, token_2022)] {
            let account = program.account_of(&REFERRAL_ACCOUNT, &mint);
            let create = create_token_account(&operator.address(), &account, &REFERRAL_ACCOUNT, &mint, &program.id());
            let paid = message(wire);
            assert_eq!(paid.instructions.len(), 1);
            assert_eq!(paid.instructions[0].data, create.data);
            for part in create.accounts.iter().map(|meta| meta.address).chain([create.program_id]) {
                assert!(paid.static_keys.contains(&part), "{part}");
            }
        }

        assert_eq!(open(&test.app, &["x".into()]).await.unwrap_err().to_string(), "x is not the address of a mint");
        let unknown = run(&[unnamed(3)]).await.unwrap_err();
        let expected = format!("No referral token account for {0}: Token mint {0} was not found", unnamed(3));
        assert_eq!(format!("{unknown:#}"), expected);
        test.chain.land(Duration::ZERO, status("confirmed", json!({ "InstructionError": [0, { "Custom": 1 }] })));
        let failed = format!("{:#}", run(&[new]).await.unwrap_err());
        assert!(failed.starts_with("No referral token account for ") && failed.contains(" failed: "), "{failed}");
        assert_eq!(test.chain.payments().len(), 3);
    }
}
