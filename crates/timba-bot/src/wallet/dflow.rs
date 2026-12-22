//! The limit of a swap through DFlow. It stands after a list of actions of different sizes, and the
//! program ignores bytes after it, so only the whole list tells where it is.
//!
//! The sizes are from the interface that DFlow publishes on the chain, in the account that Anchor
//! keeps for it. Actions that no order needs are not in the list, and their swaps are refused.

use timba_protocol::codec::{DecodeError, Reader};

/// The bytes after the number of an action, and the actions that have so many.
const SIZES: [(usize, &[u8]); 14] = [
    (0, &[45, 52, 60]),
    (4, &[38]),
    (5, &[84]),
    (8, &[35, 36, 63, 64]),
    (
        9,
        &[
            2, 3, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 26, 27, 28, 29, 30, 32, 33, 34, 39, 40, 46, 47, 53,
            54, 55, 56, 58, 59, 62, 65, 66, 67, 68, 70, 71, 74, 80, 81, 82, 83, 87,
        ],
    ),
    (10, &[0, 1, 4, 5, 6, 7, 10, 22, 24, 25, 69, 76, 86]),
    (11, &[79, 88]),
    (12, &[85]),
    (14, &[42]),
    (17, &[23]),
    (19, &[41]),
    (25, &[44]),
    (76, &[37]),
    (82, &[75]),
];
/// The program chooses between several exchanges when it swaps.
const DYNAMIC_ROUTE: u8 = 31;
const DYNAMIC_ROUTE_V2: u8 = 89;
const LEAST_OUTPUTS: u8 = 48;
const LEAST_PRICES: u8 = 49;

/// What the swap promises: its quote, and how much less it may give in hundredths of a percent.
/// `parameters` are the bytes after the number of the instruction.
pub(super) fn limit(parameters: &[u8]) -> Result<(u64, u16), DecodeError> {
    let mut reader = Reader::new(parameters);
    list(&mut reader, action)?;
    Ok((reader.u64()?, u16::from_le_bytes(reader.array()?)))
}

fn list(reader: &mut Reader<'_>, skip: impl Fn(&mut Reader<'_>) -> Result<(), DecodeError>) -> Result<(), DecodeError> {
    for _ in 0..reader.u32()? {
        skip(reader)?;
    }
    Ok(())
}

fn skip(reader: &mut Reader<'_>, bytes: usize) -> Result<(), DecodeError> {
    reader.bytes(bytes).map(drop)
}

fn action(reader: &mut Reader<'_>) -> Result<(), DecodeError> {
    match reader.u8()? {
        DYNAMIC_ROUTE => {
            list(reader, exchange)?;
            // The amount and the flags.
            skip(reader, 9)
        }
        DYNAMIC_ROUTE_V2 => {
            list(reader, |reader| {
                exchange(reader)?;
                let has_amount = reader.bool()?;
                skip(reader, if has_amount { 8 } else { 0 })
            })?;
            skip(reader, 1)
        }
        LEAST_OUTPUTS => list(reader, |reader| skip(reader, 8)),
        LEAST_PRICES => list(reader, |reader| skip(reader, 9)),
        other => match SIZES.iter().find(|(_, actions)| actions.contains(&other)) {
            Some((bytes, _)) => skip(reader, *bytes),
            None => Err(DecodeError::new(format!("DFlow has a new action {other}"))),
        },
    }
}

/// One of the exchanges of a dynamic route.
fn exchange(reader: &mut Reader<'_>) -> Result<(), DecodeError> {
    match reader.u8()? {
        3 => skip(reader, 8),
        10 | 12 | 17 | 19 => skip(reader, 1),
        0..=21 => Ok(()),
        other => Err(DecodeError::new(format!("DFlow has a new exchange {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMIT: [u8; 12] = [0x88, 0x13, 0, 0, 0, 0, 0, 0, 50, 0, 100, 0];

    /// The parameters with these actions, each with its number first.
    fn swap(actions: &[Vec<u8>]) -> Vec<u8> {
        [&(actions.len() as u32).to_le_bytes()[..], &actions.concat(), &LIMIT].concat()
    }

    /// An action whose content looks like another limit.
    fn action(number: u8, bytes: usize) -> Vec<u8> {
        [&[number][..], &vec![1; bytes]].concat()
    }

    #[test]
    fn the_limit_is_after_all_actions() {
        assert_eq!(limit(&swap(&[])), Ok((5_000, 50)));
        for (bytes, numbers) in SIZES {
            for number in numbers {
                let data = swap(&[action(*number, bytes), action(35, 8)]);
                assert_eq!(limit(&data), Ok((5_000, 50)), "{number}");
            }
        }
        let known: usize = SIZES.iter().map(|(_, numbers)| numbers.len()).sum();
        assert_eq!(known, 77);
        // What follows the limit changes nothing.
        let longer = [swap(&[action(2, 9)]), vec![9; 12]].concat();
        assert_eq!(limit(&longer), Ok((5_000, 50)));
    }

    #[test]
    fn actions_can_contain_lists() {
        let two = [2, 0, 0, 0];
        let route = |exchanges: &[u8]| [&[31, 2, 0, 0, 0], exchanges, &[1; 9]].concat();
        for (number, bytes) in [(0, 0), (3, 8), (9, 0), (10, 1), (11, 0), (12, 1), (17, 1), (19, 1), (21, 0)] {
            let exchange = [&[number][..], &vec![1; bytes]].concat();
            let data = swap(&[route(&[&exchange[..], &[21]].concat())]);
            assert_eq!(limit(&data), Ok((5_000, 50)), "{number}");
        }
        let with_amounts = [&[89][..], &two, &[0, 1], &[1; 8], &[19, 1, 0], &[3]].concat();
        let least_outputs = [&[48][..], &two, &[1; 16]].concat();
        let least_prices = [&[49][..], &two, &[1; 18]].concat();
        assert_eq!(limit(&swap(&[with_amounts, least_outputs, least_prices, action(45, 0)])), Ok((5_000, 50)));
    }

    #[test]
    fn a_swap_that_is_not_understood_has_no_limit() {
        for number in [43, 50, 51, 57, 61, 72, 73, 77, 78, 90, 255] {
            let error = limit(&swap(&[action(number, 9)])).unwrap_err();
            assert_eq!(error.0, format!("DFlow has a new action {number}"));
        }
        let error = limit(&swap(&[[&[31, 1, 0, 0, 0, 22][..], &[1; 9]].concat()])).unwrap_err();
        assert_eq!(error.0, "DFlow has a new exchange 22");
        let whole = swap(&[action(2, 9)]);
        for length in 0..whole.len() - 2 {
            assert!(limit(&whole[..length]).is_err(), "{length}");
        }
        // A length that no transaction can have.
        assert!(limit(&[255; 40]).is_err());
    }
}
