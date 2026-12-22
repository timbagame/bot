//! What the instructions of a swap can take from the wallets that sign it.
//!
//! A simulation shows what a transaction does now. The accounts of others can change before it
//! lands, so its instructions must limit it too. The bot knows each kind of instruction that a swap
//! needs and compares the amounts in it with the order. It signs nothing else.

use std::collections::BTreeSet;

use timba_protocol::address::{
    ASSOCIATED_TOKEN_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, WRAPPED_SOL_MINT,
};
use timba_protocol::codec::{DecodeError, Reader};
use timba_protocol::{Address, Instruction};
use timba_runtime::solana::token::{TokenProgram, TOKEN_2022_PROGRAM_ID};

use super::dflow;
use crate::tokens::registry::{DFLOW_PROGRAM, JUPITER_PROGRAM, OKX_PROGRAM};

/// More lamports than a new token account needs.
pub const ACCOUNT_DEPOSIT: u64 = 2_039_280;

const SYSTEM_TRANSFER: [u8; 4] = [2, 0, 0, 0];
const CLOSE_ACCOUNT: u8 = 9;
const SYNC_NATIVE: u8 = 17;

// The instructions of the swap programs, from the interfaces that they publish on the chain.
const ROUTE_V2: [u8; 8] = [0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14];
const SHARED_ACCOUNTS_ROUTE_V2: [u8; 8] = [0xd1, 0x98, 0x53, 0x93, 0x7c, 0xfe, 0xd8, 0xe9];
const SWAP_TOB: [u8; 8] = [0xaa, 0x29, 0x55, 0xb1, 0x84, 0x50, 0x1f, 0x35];
const CREATE_TOKEN_ACCOUNT: [u8; 8] = [0x93, 0xf1, 0x7b, 0x64, 0xf4, 0x84, 0xae, 0x76];
const SWAP: [u8; 8] = [0xf8, 0xc6, 0x9e, 0x91, 0xe1, 0x75, 0x87, 0xc8];
const WRAP_SOL: [u8; 8] = [0x2f, 0x3e, 0x9b, 0xac, 0x83, 0xcd, 0x25, 0xc9];
const UNWRAP_SOL: [u8; 8] = [0x63, 0x28, 0x0e, 0x69, 0x2d, 0x6b, 0xac, 0xc9];

/// Where an instruction that swaps has its numbers and its accounts.
struct Layout {
    program: Address,
    kind: [u8; 8],
    /// The bytes before the amount in, the quote and the slippage, which follow each other.
    numbers: usize,
    taker: usize,
    source: usize,
    destination: usize,
    /// Where another account can get the output. The address of the program means none.
    other_destination: Option<usize>,
}

const LAYOUTS: [Layout; 3] = [
    Layout {
        program: JUPITER_PROGRAM,
        kind: ROUTE_V2,
        numbers: 8,
        taker: 0,
        source: 1,
        destination: 2,
        other_destination: Some(7),
    },
    Layout {
        program: JUPITER_PROGRAM,
        kind: SHARED_ACCOUNTS_ROUTE_V2,
        numbers: 9,
        taker: 1,
        source: 2,
        destination: 5,
        other_destination: None,
    },
    Layout {
        program: OKX_PROGRAM,
        kind: SWAP_TOB,
        numbers: 16,
        taker: 0,
        source: 1,
        destination: 2,
        other_destination: None,
    },
];

/// What the instructions of a swap may ask for.
pub(super) struct Allowed {
    pub taker: Address,
    pub sponsor: Option<Address>,
    /// Whether DFlow and OKX may get the wallet.
    pub all_routers: bool,
    pub input: Address,
    pub output: Address,
    /// The token accounts of the taker that exist now.
    pub existing: BTreeSet<Address>,
    /// The most that the taker sells.
    pub amount: u64,
    /// The least that the swap program must give, whatever happens on the chain.
    pub least_out: u64,
    /// Lamports that the taker may give back to the sponsor.
    pub repayment: u64,
    /// Lamports that the taker may pay for accounts of others.
    pub deposits: u64,
}

/// Lamports that the instructions move away from the taker.
#[derive(Default)]
struct Spent {
    wrapped: u64,
    repaid: u64,
    deposits: u64,
    swaps: usize,
}

fn add(sum: &mut u64, lamports: u64) {
    *sum = sum.saturating_add(lamports);
}

fn account(instruction: &Instruction, index: usize) -> Option<Address> {
    instruction.accounts.get(index).map(|account| account.address)
}

fn has_kind(instruction: &Instruction, program: Address, kind: [u8; 8]) -> bool {
    instruction.program_id == program && instruction.data.starts_with(&kind)
}

/// The token account that an instruction opens for the money of `payer`.
pub(super) fn opened_account(instruction: &Instruction, payer: &Address) -> Option<Address> {
    let pays = instruction.program_id == ASSOCIATED_TOKEN_PROGRAM_ID && account(instruction, 0) == Some(*payer);
    account(instruction, 1).filter(|_| pays)
}

impl Allowed {
    /// The error says why the bot does not sign.
    pub fn check(&self, instructions: &[Instruction]) -> Result<(), String> {
        // A transfer pays for the account that OKX opens in the next instruction.
        let opens = |instruction: &&Instruction| has_kind(instruction, OKX_PROGRAM, CREATE_TOKEN_ACCOUNT);
        let opened: BTreeSet<Address> =
            instructions.iter().filter(opens).filter_map(|instruction| account(instruction, 2)).collect();
        let mut spent = Spent::default();
        for instruction in instructions {
            let is_known = match instruction.program_id {
                // The network fee has a limit of its own.
                COMPUTE_BUDGET_PROGRAM_ID => true,
                SYSTEM_PROGRAM_ID => self.is_transfer(instruction, &opened, &mut spent),
                TOKEN_PROGRAM_ID | TOKEN_2022_PROGRAM_ID => self.is_token_change(instruction),
                ASSOCIATED_TOKEN_PROGRAM_ID => self.is_new_account(instruction, &mut spent),
                _ => self.is_swap(instruction, &mut spent)?,
            };
            if !is_known {
                let kind = hex::encode(instruction.data.iter().copied().take(8).collect::<Vec<_>>());
                return Err(format!("no swap needs the instruction {kind} of the program {}", instruction.program_id));
            }
        }
        let wrapped = if self.input == WRAPPED_SOL_MINT { self.amount } else { 0 };
        for (what, lamports, most) in [
            ("wraps", spent.wrapped, wrapped),
            ("pays the sponsor", spent.repaid, self.repayment),
            ("pays for accounts of others", spent.deposits, self.deposits),
        ] {
            if lamports > most {
                return Err(format!("it {what} {lamports} lamports and may use {most}"));
            }
        }
        if spent.swaps != 1 {
            return Err(format!("it has {} swaps", spent.swaps));
        }
        Ok(())
    }

    /// The accounts of the taker for a token, in both token programs.
    fn accounts_of(&self, mint: &Address) -> [Address; 2] {
        [TokenProgram::Token, TokenProgram::Token2022].map(|program| program.account_of(&self.taker, mint))
    }

    fn wrapped_sol(&self) -> Address {
        TokenProgram::Token.account_of(&self.taker, &WRAPPED_SOL_MINT)
    }

    /// SOL of the taker for its wrapped SOL, for the sponsor, or for an account of OKX.
    fn is_transfer(&self, instruction: &Instruction, opened: &BTreeSet<Address>, spent: &mut Spent) -> bool {
        let lamports = instruction.data.strip_prefix(&SYSTEM_TRANSFER).and_then(|rest| rest.try_into().ok());
        let (Some(lamports), [from, to]) = (lamports.map(u64::from_le_bytes), &instruction.accounts[..]) else {
            return false;
        };
        let sum = if to.address == self.wrapped_sol() {
            &mut spent.wrapped
        } else if Some(to.address) == self.sponsor {
            &mut spent.repaid
        } else if opened.contains(&to.address) {
            &mut spent.deposits
        } else {
            return false;
        };
        add(sum, lamports);
        from.address == self.taker
    }

    /// The end of an account whose SOL goes to the taker, or the new amount of wrapped SOL.
    fn is_token_change(&self, instruction: &Instruction) -> bool {
        match (&instruction.data[..], &instruction.accounts[..]) {
            ([SYNC_NATIVE], _) => true,
            ([CLOSE_ACCOUNT], [_, receiver, owner]) => receiver.address == self.taker && owner.address == self.taker,
            _ => false,
        }
    }

    /// A new token account, usually for the taker itself.
    fn is_new_account(&self, instruction: &Instruction, spent: &mut Spent) -> bool {
        let ([] | [0 | 1], [payer, new, owner, _, ..]) = (&instruction.data[..], &instruction.accounts[..]) else {
            return false;
        };
        let is_own = owner.address == self.taker;
        if payer.address != self.taker {
            // The simulation shows the deposit of a new account, and who pays it in the end.
            return Some(payer.address) == self.sponsor && is_own && !self.existing.contains(&new.address);
        }
        if !is_own {
            add(&mut spent.deposits, ACCOUNT_DEPOSIT);
        }
        true
    }

    /// An instruction of a swap program.
    fn is_swap(&self, instruction: &Instruction, spent: &mut Spent) -> Result<bool, String> {
        let program = instruction.program_id;
        if program != JUPITER_PROGRAM && !self.all_routers {
            return Ok(false);
        }
        let Some((kind, parameters)) = instruction.data.split_first_chunk() else { return Ok(false) };
        let is_taker = |index: usize| account(instruction, index) == Some(self.taker);
        let is_wrapped_sol = |index: usize| account(instruction, index) == Some(self.wrapped_sol());
        match (program, *kind) {
            (DFLOW_PROGRAM, WRAP_SOL) => {
                let Ok(lamports) = parameters.try_into() else { return Ok(false) };
                add(&mut spent.wrapped, u64::from_le_bytes(lamports));
                return Ok(is_taker(0) && is_wrapped_sol(1));
            }
            (DFLOW_PROGRAM, UNWRAP_SOL) => return Ok(is_taker(0) && is_wrapped_sol(1)),
            (OKX_PROGRAM, CREATE_TOKEN_ACCOUNT) => {
                add(&mut spent.deposits, ACCOUNT_DEPOSIT);
                return Ok(is_taker(0));
            }
            (DFLOW_PROGRAM, SWAP) => {
                spent.swaps += 1;
                // The amounts of its actions do not say which tokens they mean.
                let (quote, slippage) = dflow::limit(parameters).map_err(|error| error.0)?;
                self.check_least(quote, slippage)?;
                return Ok(is_taker(3));
            }
            _ => {}
        }
        let Some(layout) = LAYOUTS.iter().find(|layout| has_kind(instruction, layout.program, layout.kind)) else {
            return Ok(false);
        };
        spent.swaps += 1;
        let (amount, quote, slippage) = layout.read(&instruction.data).map_err(|error| error.0)?;
        if amount > self.amount {
            return Err(format!("it sells {amount} and not {}", self.amount));
        }
        self.check_least(quote, slippage)?;
        let is_own = |index: usize, mint: &Address| {
            account(instruction, index).is_some_and(|address| self.accounts_of(mint).contains(&address))
        };
        let has_other = layout.other_destination.is_some_and(|index| account(instruction, index) != Some(program));
        Ok(is_taker(layout.taker)
            && is_own(layout.source, &self.input)
            && is_own(layout.destination, &self.output)
            && !has_other)
    }

    /// Checks what the swap program itself makes sure of.
    fn check_least(&self, quote: u64, slippage_bps: u16) -> Result<(), String> {
        let share = 10_000_u16.saturating_sub(slippage_bps);
        let least = (u128::from(quote) * u128::from(share)).div_ceil(10_000);
        if least < self.least_out.into() {
            return Err(format!("it makes sure of only {least} and not of {}", self.least_out));
        }
        Ok(())
    }
}

impl Layout {
    fn read(&self, data: &[u8]) -> Result<(u64, u64, u16), DecodeError> {
        let mut reader = Reader::new(data);
        reader.bytes(self.numbers)?;
        Ok((reader.u64()?, reader.u64()?, u16::from_le_bytes(reader.array()?)))
    }
}

#[cfg(test)]
pub(crate) mod testing {
    use timba_protocol::AccountMeta;

    use super::*;

    /// A swap of the taker through Jupiter that fails when it gives less than `least_out`.
    pub fn route(taker: &Address, (input, output): (Address, Address), amount: u64, least_out: u64) -> Instruction {
        let account = |mint: &Address| AccountMeta::writable(TokenProgram::Token.account_of(taker, mint));
        let accounts = vec![
            AccountMeta::writable_signer(*taker),
            account(&input),
            account(&output),
            AccountMeta::readonly(input),
            AccountMeta::readonly(output),
            AccountMeta::readonly(TOKEN_PROGRAM_ID),
            AccountMeta::readonly(TOKEN_PROGRAM_ID),
            AccountMeta::readonly(JUPITER_PROGRAM),
        ];
        // Without slippage, the least is the quote. After it come two fees and an empty list.
        let data = [&ROUTE_V2[..], &amount.to_le_bytes(), &least_out.to_le_bytes(), &[0; 10]].concat();
        Instruction { program_id: JUPITER_PROGRAM, accounts, data }
    }
}

#[cfg(test)]
mod tests {
    use timba_protocol::AccountMeta;
    use timba_runtime::solana::instructions::{set_compute_unit_price, transfer_sol};

    use super::testing::route;
    use super::*;
    use crate::tokens::registry::USDC_MINT;

    const TAKER: Address = Address([7; 32]);
    const SPONSOR: Address = Address([3; 32]);
    const STRANGER: Address = Address([6; 32]);

    fn own(mint: &Address) -> Address {
        TokenProgram::Token.account_of(&TAKER, mint)
    }

    /// 1,000 units of USDC for at least 995 lamports.
    fn sells_usdc() -> Allowed {
        Allowed {
            taker: TAKER,
            sponsor: None,
            all_routers: true,
            input: USDC_MINT,
            output: WRAPPED_SOL_MINT,
            existing: BTreeSet::from([own(&USDC_MINT)]),
            amount: 1_000,
            least_out: 995,
            repayment: 0,
            deposits: 0,
        }
    }

    fn buys_usdc() -> Allowed {
        Allowed { input: WRAPPED_SOL_MINT, output: USDC_MINT, ..sells_usdc() }
    }

    fn sponsored() -> Allowed {
        Allowed { sponsor: Some(SPONSOR), all_routers: false, repayment: 10, ..sells_usdc() }
    }

    fn call(program: Address, accounts: &[Address], data: &[u8]) -> Instruction {
        let accounts = accounts.iter().map(|address| AccountMeta::writable(*address)).collect();
        Instruction { program_id: program, accounts, data: data.to_vec() }
    }

    /// The swap that the terms allow.
    fn swap(allowed: &Allowed) -> Instruction {
        route(&TAKER, (allowed.input, allowed.output), allowed.amount, allowed.least_out)
    }

    /// Checks the allowed swap after some other instructions.
    fn check(allowed: &Allowed, others: &[Instruction]) -> Result<(), String> {
        allowed.check(&[others, &[swap(allowed)]].concat())
    }

    fn unknown(instruction: &Instruction) -> Result<(), String> {
        let kind = hex::encode(&instruction.data[..instruction.data.len().min(8)]);
        Err(format!("no swap needs the instruction {kind} of the program {}", instruction.program_id))
    }

    fn assert_unknown(allowed: &Allowed, instruction: &Instruction) {
        assert_eq!(check(allowed, std::slice::from_ref(instruction)), unknown(instruction));
    }

    #[test]
    fn a_swap_can_wrap_unwrap_and_open_accounts() {
        let wrapped = own(&WRAPPED_SOL_MINT);
        let close = |program: Address| call(program, &[wrapped, TAKER, TAKER], &[9]);
        let open = |data: &[u8]| {
            call(ASSOCIATED_TOKEN_PROGRAM_ID, &[TAKER, wrapped, TAKER, WRAPPED_SOL_MINT, SYSTEM_PROGRAM_ID], data)
        };
        let usual = [
            set_compute_unit_price(5),
            open(&[]),
            open(&[0]),
            open(&[1]),
            transfer_sol(&TAKER, &wrapped, 1_000),
            call(TOKEN_PROGRAM_ID, &[wrapped], &[17]),
            close(TOKEN_PROGRAM_ID),
            close(TOKEN_2022_PROGRAM_ID),
        ];
        assert_eq!(check(&buys_usdc(), &usual), Ok(()));
    }

    #[test]
    fn everything_else_is_refused() {
        let (wrapped, usdc) = (own(&WRAPPED_SOL_MINT), own(&USDC_MINT));
        for allowed in [sells_usdc(), buys_usdc(), sponsored()] {
            // All other instructions of the system program: they make, give away, or empty accounts.
            for kind in (0..13_u8).filter(|kind| *kind != 2) {
                let data = [&[kind, 0, 0, 0][..], &[0; 8]].concat();
                assert_unknown(&allowed, &call(SYSTEM_PROGRAM_ID, &[TAKER, wrapped], &data));
            }
            // All other instructions of the token programs, also the extensions of the newer one.
            for program in [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID] {
                for kind in (0..=255_u8).filter(|kind| ![9, 17].contains(kind)) {
                    let data = [&[kind][..], &1_u64.to_le_bytes()].concat();
                    assert_unknown(&allowed, &call(program, &[usdc, TAKER, TAKER], &data));
                }
                for accounts in [
                    &[wrapped, STRANGER, TAKER][..],
                    &[wrapped, TAKER, STRANGER],
                    &[wrapped, TAKER, TAKER, TAKER],
                    &[wrapped, TAKER],
                ] {
                    assert_unknown(&allowed, &call(program, accounts, &[9]));
                }
                assert_unknown(&allowed, &call(program, &[wrapped, TAKER, TAKER], &[9, 0]));
                assert_unknown(&allowed, &call(program, &[wrapped], &[17, 0]));
                assert_unknown(&allowed, &call(program, &[wrapped], &[]));
            }
            for data in [&[2][..], &[1, 0]] {
                let accounts = [TAKER, wrapped, TAKER, WRAPPED_SOL_MINT];
                assert_unknown(&allowed, &call(ASSOCIATED_TOKEN_PROGRAM_ID, &accounts, data));
            }
            assert_unknown(&allowed, &call(ASSOCIATED_TOKEN_PROGRAM_ID, &[TAKER, wrapped, TAKER], &[1]));
            for data in [&[1; 40][..], &[1; 3], &[]] {
                for program in [STRANGER, JUPITER_PROGRAM, DFLOW_PROGRAM, OKX_PROGRAM] {
                    assert_unknown(&allowed, &call(program, &[TAKER, usdc, wrapped], data));
                }
            }
        }
    }

    #[test]
    fn sol_goes_only_where_the_swap_needs_it() {
        let wrapped = own(&WRAPPED_SOL_MINT);
        let wrap = |lamports: u64| transfer_sol(&TAKER, &wrapped, lamports);
        assert_eq!(check(&buys_usdc(), &[wrap(400), wrap(600)]), Ok(()));
        let refused = |lamports: u64, most: u64| Err(format!("it wraps {lamports} lamports and may use {most}"));
        assert_eq!(check(&buys_usdc(), &[wrap(400), wrap(601)]), refused(1_001, 1_000));
        assert_eq!(check(&buys_usdc(), &[wrap(u64::MAX), wrap(1)]), refused(u64::MAX, 1_000));
        assert_eq!(check(&sells_usdc(), &[wrap(1)]), refused(1, 0));

        let repay = |lamports: u64| transfer_sol(&TAKER, &SPONSOR, lamports);
        assert_eq!(check(&sponsored(), &[repay(3), repay(7)]), Ok(()));
        let refused = Err("it pays the sponsor 11 lamports and may use 10".into());
        assert_eq!(check(&sponsored(), &[repay(4), repay(7)]), refused);
        assert_unknown(&Allowed { repayment: 10, ..buys_usdc() }, &repay(1));

        for allowed in [sponsored(), Allowed { sponsor: Some(SPONSOR), ..buys_usdc() }] {
            for (from, to) in [(TAKER, STRANGER), (SPONSOR, STRANGER), (SPONSOR, wrapped), (SPONSOR, SPONSOR)] {
                assert_unknown(&allowed, &transfer_sol(&from, &to, 0));
            }
            let mut longer = wrap(0);
            longer.data.push(0);
            assert_unknown(&allowed, &longer);
            let mut more = wrap(0);
            more.accounts.push(AccountMeta::readonly(TAKER));
            assert_unknown(&allowed, &more);
        }
    }

    #[test]
    fn accounts_of_others_have_a_limit() {
        let open = |payer: Address, owner: Address, mint: Address| {
            call(ASSOCIATED_TOKEN_PROGRAM_ID, &[payer, STRANGER, owner, mint, SYSTEM_PROGRAM_ID], &[1])
        };
        let two = [open(TAKER, STRANGER, USDC_MINT), open(TAKER, TAKER, USDC_MINT), open(TAKER, STRANGER, STRANGER)];
        let with = |deposits: u64| Allowed { deposits, ..sells_usdc() };
        assert_eq!(check(&with(2 * ACCOUNT_DEPOSIT), &two), Ok(()));
        let refused = "it pays for accounts of others 4078560 lamports and may use 4078559";
        assert_eq!(check(&with(2 * ACCOUNT_DEPOSIT - 1), &two), Err(refused.into()));

        // A sponsor pays only for accounts of the taker.
        let allowed = Allowed { deposits: u64::MAX, ..sponsored() };
        assert_eq!(check(&allowed, &[open(SPONSOR, TAKER, WRAPPED_SOL_MINT)]), Ok(()));
        for instruction in [
            open(SPONSOR, STRANGER, WRAPPED_SOL_MINT),
            open(SPONSOR, SPONSOR, WRAPPED_SOL_MINT),
            open(STRANGER, TAKER, WRAPPED_SOL_MINT),
        ] {
            assert_unknown(&allowed, &instruction);
        }
        assert_unknown(&with(u64::MAX), &open(SPONSOR, TAKER, WRAPPED_SOL_MINT));
    }

    #[test]
    fn a_sponsor_opens_only_accounts_that_do_not_exist() {
        let open = |payer: Address, mint: Address| {
            call(ASSOCIATED_TOKEN_PROGRAM_ID, &[payer, own(&mint), TAKER, mint, SYSTEM_PROGRAM_ID], &[1])
        };
        let (sol, usdc) = (open(SPONSOR, WRAPPED_SOL_MINT), open(SPONSOR, USDC_MINT));
        let with = |mints: &[Address]| Allowed { existing: mints.iter().map(own).collect(), ..sponsored() };
        assert_eq!(check(&with(&[STRANGER]), &[sol.clone(), usdc.clone()]), Ok(()));
        assert_eq!(check(&with(&[USDC_MINT]), &[sol.clone(), usdc.clone()]), unknown(&usdc));
        assert_unknown(&with(&[WRAPPED_SOL_MINT, USDC_MINT]), &sol);
        // The taker itself may.
        assert_eq!(check(&with(&[USDC_MINT]), &[sol, open(TAKER, USDC_MINT)]), Ok(()));
    }

    #[test]
    fn an_opened_account_has_its_payer() {
        let accounts = [SPONSOR, STRANGER, TAKER, USDC_MINT];
        let open = call(ASSOCIATED_TOKEN_PROGRAM_ID, &accounts, &[1]);
        assert_eq!(opened_account(&open, &SPONSOR), Some(STRANGER));
        assert_eq!(opened_account(&open, &TAKER), None);
        assert_eq!(opened_account(&call(TOKEN_PROGRAM_ID, &accounts, &[1]), &SPONSOR), None);
        assert_eq!(opened_account(&call(ASSOCIATED_TOKEN_PROGRAM_ID, &[SPONSOR], &[1]), &SPONSOR), None);
    }

    #[test]
    fn okx_can_open_an_account_for_its_swap() {
        let (temporary, deposit) = (Address([8; 32]), 1_855_569);
        let open = |payer: Address| call(OKX_PROGRAM, &[payer, payer, temporary], &CREATE_TOKEN_ACCOUNT);
        let fund = |to: Address| transfer_sol(&TAKER, &to, deposit);
        let with = |deposits: u64| Allowed { deposits, ..sells_usdc() };
        let whole = ACCOUNT_DEPOSIT + deposit;
        assert_eq!(check(&with(whole), &[fund(temporary), open(TAKER)]), Ok(()));
        let refused = format!("it pays for accounts of others {whole} lamports and may use {}", whole - 1);
        assert_eq!(check(&with(whole - 1), &[fund(temporary), open(TAKER)]), Err(refused));
        assert_unknown(&with(whole), &fund(temporary));
        assert_eq!(check(&with(whole), &[open(TAKER), fund(STRANGER)]), unknown(&fund(STRANGER)));
        assert_unknown(&with(whole), &open(STRANGER));
        assert_unknown(&Allowed { all_routers: false, ..with(whole) }, &open(TAKER));
    }

    /// A swap through each program and instruction, with 1,000 units in.
    fn swaps(allowed: &Allowed, quote: u64, slippage: u16) -> [Instruction; 4] {
        let (from, to) = (own(&allowed.input), own(&allowed.output));
        let limit = [&quote.to_le_bytes()[..], &slippage.to_le_bytes(), &[0; 8]].concat();
        let with_amount = |start: &[u8]| [start, &1_000_u64.to_le_bytes(), &limit].concat();
        let none = [STRANGER; 4];
        let v2 = [&[TAKER, from, to][..], &none, &[JUPITER_PROGRAM]].concat();
        let shared = [STRANGER, TAKER, from, STRANGER, STRANGER, to];
        [
            call(JUPITER_PROGRAM, &v2, &with_amount(&ROUTE_V2)),
            call(JUPITER_PROGRAM, &shared, &with_amount(&[&SHARED_ACCOUNTS_ROUTE_V2[..], &[4]].concat())),
            call(OKX_PROGRAM, &[TAKER, from, to], &with_amount(&[&SWAP_TOB[..], &[9; 8]].concat())),
            call(DFLOW_PROGRAM, &[STRANGER, STRANGER, STRANGER, TAKER], &[&SWAP[..], &[0; 4], &limit].concat()),
        ]
    }

    #[test]
    fn the_swap_itself_makes_sure_of_the_minimum() {
        for allowed in [sells_usdc(), buys_usdc()] {
            for (quote, slippage, least) in [
                (995, 0, Ok(())),
                (994, 0, Err(994)),
                (1_000, 50, Ok(())),
                // Rounded up.
                (999, 50, Ok(())),
                (999, 51, Err(994)),
                (u64::MAX, 9_999, Ok(())),
                (u64::MAX, 10_000, Err(0)),
                (u64::MAX, 10_001, Err(0)),
            ] {
                let result = least.map_err(|least: u64| format!("it makes sure of only {least} and not of 995"));
                for swap in swaps(&allowed, quote, slippage) {
                    assert_eq!(allowed.check(std::slice::from_ref(&swap)), result, "{quote} {slippage} {swap:?}");
                }
            }
        }
    }

    #[test]
    fn a_swap_sells_at_most_the_amount() {
        for (amount, result) in [
            (999, Err("it sells 1000 and not 999".to_string())),
            (1_000, Ok(())),
            // Some routers take their fee first.
            (1_010, Ok(())),
        ] {
            let allowed = Allowed { amount, ..sells_usdc() };
            let [jupiter @ .., dflow] = swaps(&allowed, 995, 0);
            for swap in jupiter {
                assert_eq!(allowed.check(&[swap]), result);
            }
            // DFlow does not say it.
            assert_eq!(allowed.check(&[dflow]), Ok(()));
        }
    }

    #[test]
    fn a_swap_is_between_the_accounts_of_the_taker() {
        let allowed = sells_usdc();
        let is_known = |index: usize, account: usize, address: Address| {
            let mut swap = swaps(&allowed, 995, 0)[index].clone();
            swap.accounts[account].address = address;
            let result = allowed.check(std::slice::from_ref(&swap));
            assert!(result.is_ok() || result == unknown(&swap), "{result:?}");
            result.is_ok()
        };
        for (index, accounts) in [(0, &[0, 1, 2, 7][..]), (1, &[1, 2, 5]), (2, &[0, 1, 2]), (3, &[3])] {
            for account in 0..swaps(&allowed, 995, 0)[index].accounts.len() {
                let matters = accounts.contains(&account);
                assert_eq!(is_known(index, account, Address([99; 32])), !matters, "{index} {account}");
            }
        }
        // The account of a token of the newer program.
        assert!(is_known(0, 1, TokenProgram::Token2022.account_of(&TAKER, &USDC_MINT)));
        assert!(!is_known(0, 1, own(&WRAPPED_SOL_MINT)));
        assert!(!is_known(0, 2, own(&USDC_MINT)));
        let mut short = swaps(&allowed, 995, 0)[0].clone();
        short.accounts.truncate(7);
        assert_eq!(allowed.check(std::slice::from_ref(&short)), unknown(&short));
    }

    #[test]
    fn there_is_one_swap() {
        let allowed = sells_usdc();
        let all = swaps(&allowed, 995, 0);
        assert_eq!(allowed.check(&[]), Err("it has 0 swaps".into()));
        for swap in &all {
            let twice = [swap.clone(), all[0].clone()];
            assert_eq!(allowed.check(&twice), Err("it has 2 swaps".into()));
        }
    }

    #[test]
    fn a_swap_with_missing_numbers_is_refused() {
        let allowed = sells_usdc();
        for swap in swaps(&allowed, 995, 0) {
            // The last eight bytes are other numbers.
            for length in 8..swap.data.len() - 8 {
                let data = swap.data[..length].to_vec();
                assert!(allowed.check(&[Instruction { data, ..swap.clone() }]).is_err(), "{length}");
            }
            let data = swap.data[..swap.data.len() - 8].to_vec();
            assert_eq!(allowed.check(&[Instruction { data, ..swap }]), Ok(()));
        }
    }

    #[test]
    fn with_an_operator_only_jupiter_swaps() {
        let allowed = Allowed { all_routers: false, ..sells_usdc() };
        for (index, swap) in swaps(&allowed, 995, 0).iter().enumerate() {
            let expected = if index < 2 { Ok(()) } else { unknown(swap) };
            assert_eq!(allowed.check(std::slice::from_ref(swap)), expected);
        }
    }

    #[test]
    fn dflow_wraps_and_unwraps_for_the_taker() {
        let wrapped = own(&WRAPPED_SOL_MINT);
        let wrap = |accounts: &[Address], lamports: u64| {
            call(DFLOW_PROGRAM, accounts, &[&WRAP_SOL[..], &lamports.to_le_bytes()].concat())
        };
        let unwrap = |accounts: &[Address]| call(DFLOW_PROGRAM, accounts, &UNWRAP_SOL);
        assert_eq!(check(&buys_usdc(), &[wrap(&[TAKER, wrapped], 1_000), unwrap(&[TAKER, wrapped])]), Ok(()));
        let refused = "it wraps 1001 lamports and may use 1000";
        let both = [wrap(&[TAKER, wrapped], 1), transfer_sol(&TAKER, &wrapped, 1_000)];
        assert_eq!(check(&buys_usdc(), &both), Err(refused.into()));
        for accounts in [&[TAKER, STRANGER][..], &[STRANGER, wrapped], &[TAKER]] {
            assert_unknown(&buys_usdc(), &wrap(accounts, 1));
            assert_unknown(&buys_usdc(), &unwrap(accounts));
        }
        assert_unknown(&buys_usdc(), &call(DFLOW_PROGRAM, &[TAKER, wrapped], &WRAP_SOL));
        assert_unknown(&Allowed { all_routers: false, ..buys_usdc() }, &unwrap(&[TAKER, wrapped]));
    }
}
