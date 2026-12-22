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
use timba_runtime::solana::instructions::close_token_account;
use timba_runtime::solana::token::{TokenProgram, TOKEN_2022_PROGRAM_ID};

use crate::tokens::registry::{JUPITER_PROGRAM, OKX_PROGRAM};

/// More lamports than a new token account needs.
pub const ACCOUNT_DEPOSIT: u64 = 2_039_280;
/// What the operator lends a user for one swap. It is enough for the wrapped SOL account and for
/// the accounts that the exchanges open. A swap that needs more does not work.
pub const LOAN: u64 = 5_000_000;

const SYSTEM_TRANSFER: [u8; 4] = [2, 0, 0, 0];
const CLOSE_ACCOUNT: u8 = 9;
const SYNC_NATIVE: u8 = 17;

// The instructions of the swap programs, from the interfaces that they publish on the chain.
const ROUTE_V2: [u8; 8] = [0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14];
const SHARED_ACCOUNTS_ROUTE_V2: [u8; 8] = [0xd1, 0x98, 0x53, 0x93, 0x7c, 0xfe, 0xd8, 0xe9];
const SWAP_TOB: [u8; 8] = [0xaa, 0x29, 0x55, 0xb1, 0x84, 0x50, 0x1f, 0x35];
const CREATE_TOKEN_ACCOUNT: [u8; 8] = [0x93, 0xf1, 0x7b, 0x64, 0xf4, 0x84, 0xae, 0x76];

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

/// The operator, when it pays for the network and lends the taker the SOL for new accounts.
pub(super) struct Sponsor {
    pub address: Address,
    /// The most that the network takes, also when the swap fails.
    pub network_fee: u64,
}

/// What the instructions of a swap may ask for.
pub(super) struct Allowed {
    pub taker: Address,
    pub sponsor: Option<Sponsor>,
    /// Whether OKX may get the wallet too.
    pub all_routers: bool,
    pub input: Address,
    pub output: Address,
    /// The most that the taker sells.
    pub amount: u64,
    /// The least that the swap program must give, whatever happens on the chain.
    pub least_out: u64,
    /// Lamports that the taker may pay for accounts of others.
    pub deposits: u64,
}

/// Lamports that the instructions move away from the taker.
#[derive(Default)]
struct Spent {
    wrapped: u64,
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

/// The sender, the receiver and the lamports of a transfer.
fn transfer(instruction: &Instruction) -> Option<(Address, Address, u64)> {
    let [from, to] = &instruction.accounts[..] else { return None };
    let lamports = instruction.data.strip_prefix(&SYSTEM_TRANSFER)?.try_into().ok()?;
    (instruction.program_id == SYSTEM_PROGRAM_ID).then_some((from.address, to.address, u64::from_le_bytes(lamports)))
}

/// The end of each account that a swap opens for the taker and that is not for the tokens which it
/// sells and buys. The rent goes back to the taker.
pub fn closes_on_the_way(taker: &Address, traded: [Address; 2], swap: &[Instruction]) -> Vec<Instruction> {
    let opens = swap.iter().filter(|instruction| instruction.program_id == ASSOCIATED_TOKEN_PROGRAM_ID);
    let close = |instruction: &Instruction| {
        let [_, account, owner, mint, _, program, ..] = &instruction.accounts[..] else { return None };
        let is_on_the_way = owner.address == *taker && !traded.contains(&mint.address);
        is_on_the_way.then(|| close_token_account(&program.address, &account.address, taker, taker))
    };
    opens.filter_map(close).collect()
}

impl Sponsor {
    fn is_in(&self, instruction: &Instruction) -> bool {
        instruction.accounts.iter().any(|account| account.address == self.address)
    }

    /// The lamports that go from one wallet to another, when nothing else here names the sponsor.
    fn only_transfer(&self, instructions: &[Instruction], way: (Address, Address)) -> Option<u64> {
        let mut named = instructions.iter().filter(|instruction| self.is_in(instruction));
        let (from, to, lamports) = transfer(named.next()?)?;
        ((from, to) == way && named.next().is_none()).then_some(lamports)
    }

    /// Checks that the sponsor lends the taker SOL before the swap, and gets it back after it with
    /// the network fee. All of it happens or nothing, so the sponsor can lose only the network fee
    /// of a swap that fails. No other instruction names it, so no program can use its signature.
    fn check(&self, taker: Address, instructions: &[Instruction]) -> Result<(), String> {
        let swap = instructions.iter().position(|instruction| instruction.program_id == JUPITER_PROGRAM);
        let (before, after) = swap.and_then(|swap| instructions.split_at_checked(swap)).ok_or("it has no swap")?;
        let lent = self.only_transfer(before, (self.address, taker)).ok_or("it needs one loan before the swap")?;
        let repaid = self.only_transfer(after, (taker, self.address)).ok_or("it needs one repayment after the swap")?;
        if lent > LOAN {
            return Err(format!("it lends {lent} lamports and may lend {LOAN}"));
        }
        let owed = self.network_fee.saturating_add(lent);
        if repaid != owed {
            return Err(format!("it repays {repaid} lamports and not {owed}"));
        }
        Ok(())
    }
}

impl Allowed {
    /// The error says why the bot does not sign.
    pub fn check(&self, instructions: &[Instruction]) -> Result<(), String> {
        // A transfer pays for the account that OKX opens in the next instruction.
        let opens = |instruction: &&Instruction| has_kind(instruction, OKX_PROGRAM, CREATE_TOKEN_ACCOUNT);
        let opened: BTreeSet<Address> =
            instructions.iter().filter(opens).filter_map(|instruction| account(instruction, 2)).collect();
        if let Some(sponsor) = &self.sponsor {
            sponsor.check(self.taker, instructions)?;
        }
        let is_loan =
            |instruction: &Instruction| self.sponsor.as_ref().is_some_and(|sponsor| sponsor.is_in(instruction));
        let mut spent = Spent::default();
        for instruction in instructions.iter().filter(|instruction| !is_loan(instruction)) {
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
        for (what, lamports, most) in
            [("wraps", spent.wrapped, wrapped), ("pays for accounts of others", spent.deposits, self.deposits)]
        {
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

    /// SOL of the taker for its wrapped SOL, or for an account of OKX.
    fn is_transfer(&self, instruction: &Instruction, opened: &BTreeSet<Address>, spent: &mut Spent) -> bool {
        let Some((from, to, lamports)) = transfer(instruction) else { return false };
        let sum = if to == self.wrapped_sol() {
            &mut spent.wrapped
        } else if opened.contains(&to) {
            &mut spent.deposits
        } else {
            return false;
        };
        add(sum, lamports);
        from == self.taker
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
        let ([] | [0 | 1], [payer, _, owner, _, ..]) = (&instruction.data[..], &instruction.accounts[..]) else {
            return false;
        };
        if owner.address != self.taker {
            add(&mut spent.deposits, ACCOUNT_DEPOSIT);
        }
        payer.address == self.taker
    }

    /// An instruction of a swap program.
    fn is_swap(&self, instruction: &Instruction, spent: &mut Spent) -> Result<bool, String> {
        let program = instruction.program_id;
        if program != JUPITER_PROGRAM && !self.all_routers {
            return Ok(false);
        }
        let is_taker = |index: usize| account(instruction, index) == Some(self.taker);
        if has_kind(instruction, OKX_PROGRAM, CREATE_TOKEN_ACCOUNT) {
            add(&mut spent.deposits, ACCOUNT_DEPOSIT);
            return Ok(is_taker(0));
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
            amount: 1_000,
            least_out: 995,
            deposits: 0,
        }
    }

    fn buys_usdc() -> Allowed {
        Allowed { input: WRAPPED_SOL_MINT, output: USDC_MINT, ..sells_usdc() }
    }

    /// The same with a network fee of 10 lamports that the sponsor pays first.
    fn sponsored() -> Allowed {
        let sponsor = Some(Sponsor { address: SPONSOR, network_fee: 10 });
        Allowed { sponsor, all_routers: false, ..sells_usdc() }
    }

    fn call(program: Address, accounts: &[Address], data: &[u8]) -> Instruction {
        let accounts = accounts.iter().map(|address| AccountMeta::writable(*address)).collect();
        Instruction { program_id: program, accounts, data: data.to_vec() }
    }

    /// The swap that the terms allow.
    fn swap(allowed: &Allowed) -> Instruction {
        route(&TAKER, (allowed.input, allowed.output), allowed.amount, allowed.least_out)
    }

    fn lend(lamports: u64) -> Instruction {
        transfer_sol(&SPONSOR, &TAKER, lamports)
    }

    fn repay(lamports: u64) -> Instruction {
        transfer_sol(&TAKER, &SPONSOR, lamports)
    }

    /// Checks the allowed swap after some other instructions, with the loan when there is a sponsor.
    fn check(allowed: &Allowed, others: &[Instruction]) -> Result<(), String> {
        let swap = [swap(allowed)];
        match &allowed.sponsor {
            None => allowed.check(&[others, &swap].concat()),
            Some(_) => allowed.check(&[&[lend(LOAN)], others, &swap, &[repay(LOAN + 10)]].concat()),
        }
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
    fn accounts_on_the_way_can_be_closed() {
        let (usdc, sol, other) = (USDC_MINT, WRAPPED_SOL_MINT, Address([5; 32]));
        let open = |owner: Address, mint: Address, program: Address| {
            let account = Address([mint.0[0]; 32]);
            call(ASSOCIATED_TOKEN_PROGRAM_ID, &[TAKER, account, owner, mint, SYSTEM_PROGRAM_ID, program], &[1])
        };
        let ways = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map(|program| open(TAKER, other, program));
        let mut others = vec![
            open(TAKER, usdc, TOKEN_PROGRAM_ID),
            open(TAKER, sol, TOKEN_PROGRAM_ID),
            open(STRANGER, other, TOKEN_PROGRAM_ID),
            // The same accounts in an instruction of another program, and too few of them.
            Instruction { program_id: JUPITER_PROGRAM, ..ways[0].clone() },
            call(ASSOCIATED_TOKEN_PROGRAM_ID, &[TAKER, STRANGER, TAKER, other, SYSTEM_PROGRAM_ID], &[1]),
        ];
        assert_eq!(closes_on_the_way(&TAKER, [usdc, sol], &others), []);
        others.extend(ways);
        let closes = closes_on_the_way(&TAKER, [usdc, sol], &others);
        let expected = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]
            .map(|program| close_token_account(&program, &Address([5; 32]), &TAKER, &TAKER));
        assert_eq!(closes, expected);
        assert_eq!(check(&sponsored(), &closes), Ok(()));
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
                for program in [STRANGER, JUPITER_PROGRAM, OKX_PROGRAM] {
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

        for allowed in [sponsored(), buys_usdc()] {
            for (from, to) in [(TAKER, STRANGER), (STRANGER, TAKER), (STRANGER, wrapped), (STRANGER, STRANGER)] {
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

        for payer in [STRANGER, SPONSOR] {
            assert_unknown(&with(u64::MAX), &open(payer, TAKER, WRAPPED_SOL_MINT));
        }
    }

    #[test]
    fn a_sponsor_gets_its_loan_and_the_network_fee_back() {
        let allowed = sponsored();
        let check = |instructions: &[Instruction]| allowed.check(instructions);
        let swap = || swap(&allowed);
        for lent in [0, 1, LOAN] {
            assert_eq!(check(&[lend(lent), swap(), repay(lent + 10)]), Ok(()));
            for repaid in [0, lent, lent + 9, lent + 11, u64::MAX] {
                let refused = Err(format!("it repays {repaid} lamports and not {}", lent + 10));
                assert_eq!(check(&[lend(lent), swap(), repay(repaid)]), refused);
            }
        }
        let refused = format!("it lends {} lamports and may lend {LOAN}", LOAN + 1);
        assert_eq!(check(&[lend(LOAN + 1), swap(), repay(LOAN + 11)]), Err(refused));
        // A fee that no wallet can pay.
        let sponsor = Some(Sponsor { address: SPONSOR, network_fee: u64::MAX });
        let allowed = Allowed { sponsor, ..sponsored() };
        assert_eq!(allowed.check(&[lend(5), swap(), repay(u64::MAX)]), Ok(()));
        assert!(allowed.check(&[lend(5), swap(), repay(4)]).is_err());
    }

    #[test]
    fn there_is_one_loan_before_the_swap() {
        let allowed = sponsored();
        let (swap, stranger) = (swap(&allowed), transfer_sol(&SPONSOR, &STRANGER, 5));
        for instructions in [
            &[swap.clone(), repay(15)][..],
            &[swap.clone(), lend(5), repay(15)],
            &[lend(5), lend(5), swap.clone(), repay(15)],
            &[lend(5), stranger.clone(), swap.clone(), repay(15)],
            &[stranger, swap.clone(), repay(15)],
            &[transfer_sol(&STRANGER, &TAKER, 5), swap.clone(), repay(15)],
            &[transfer_sol(&SPONSOR, &SPONSOR, 5), swap.clone(), repay(15)],
            &[repay(5), swap, repay(15)],
        ] {
            assert_eq!(
                allowed.check(instructions),
                Err("it needs one loan before the swap".into()),
                "{instructions:?}"
            );
        }
        assert_eq!(allowed.check(&[lend(5), repay(15)]), Err("it has no swap".into()));
    }

    #[test]
    fn there_is_one_repayment_after_the_swap() {
        let allowed = sponsored();
        let (swap, stranger) = (swap(&allowed), transfer_sol(&TAKER, &STRANGER, 15));
        // Before the swap, it is not the loan.
        let early = allowed.check(&[lend(5), repay(15), swap.clone()]);
        assert_eq!(early, Err("it needs one loan before the swap".into()));
        for instructions in [
            &[lend(5), swap.clone()][..],
            &[lend(5), swap.clone(), stranger],
            &[lend(5), swap.clone(), repay(5), repay(10)],
            &[lend(5), swap.clone(), repay(15), lend(5)],
            &[lend(5), swap, transfer_sol(&STRANGER, &SPONSOR, 15)],
        ] {
            assert_eq!(allowed.check(instructions), Err("it needs one repayment after the swap".into()));
        }
    }

    #[test]
    fn nothing_else_names_the_sponsor() {
        let allowed = sponsored();
        let refusal = |changed: &Instruction, index: usize| {
            let mut all = vec![lend(5), swap(&allowed), repay(15)];
            all.insert(index, changed.clone());
            allowed.check(&all).unwrap_err()
        };
        let with_sponsor = |mut instruction: Instruction| {
            instruction.accounts.push(AccountMeta::readonly(SPONSOR));
            instruction
        };
        for instruction in [
            set_compute_unit_price(5),
            call(TOKEN_PROGRAM_ID, &[own(&WRAPPED_SOL_MINT)], &[SYNC_NATIVE]),
            call(ASSOCIATED_TOKEN_PROGRAM_ID, &[TAKER, own(&USDC_MINT), TAKER, USDC_MINT], &[1]),
            call(STRANGER, &[], &[]),
        ] {
            let named = with_sponsor(instruction);
            assert_eq!(refusal(&named, 1), "it needs one loan before the swap");
            assert_eq!(refusal(&named, 2), "it needs one repayment after the swap");
        }
        // The swap itself, for every place that an account can have in it.
        for place in 0..=swap(&allowed).accounts.len() {
            let mut swap = swap(&allowed);
            swap.accounts.insert(place, AccountMeta::readonly(SPONSOR));
            let refused = Err("it needs one repayment after the swap".to_string());
            assert_eq!(allowed.check(&[lend(5), swap, repay(15)]), refused, "{place}");
        }
        // An instruction that looks like a loan, for another program.
        let mut other = lend(5);
        other.program_id = STRANGER;
        assert_eq!(refusal(&other, 1), "it needs one loan before the swap");
        other.accounts.push(AccountMeta::readonly(STRANGER));
        other.program_id = SYSTEM_PROGRAM_ID;
        assert_eq!(refusal(&other, 1), "it needs one loan before the swap");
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
    fn swaps(allowed: &Allowed, quote: u64, slippage: u16) -> [Instruction; 3] {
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
            for swap in swaps(&allowed, 995, 0) {
                assert_eq!(allowed.check(&[swap]), result);
            }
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
        for (index, accounts) in [(0, &[0, 1, 2, 7][..]), (1, &[1, 2, 5]), (2, &[0, 1, 2])] {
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
}
