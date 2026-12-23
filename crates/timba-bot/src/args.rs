//! Arguments of commands and replies to prompts.

use timba_runtime::env::js_trim;

/// Nothing that people type here needs a larger number. Up to here, a number is also exact as a
/// floating point number.
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

/// A whole number such as `12` or `-3`. Refuses everything else, for example `12 players`.
pub fn whole_number(text: &str) -> Option<i64> {
    let number = js_trim(text).parse::<i64>().ok()?;
    (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&number).then_some(number)
}

/// The number of players after the amount in `/cf 10 3` and `/cf 10 TIMBA 3`, or the default.
/// Text that is not a number counts as missing. The error is for the user.
pub fn players(
    args: &[&str],
    has_token: bool,
    default: u32,
    range: std::ops::RangeInclusive<u32>,
) -> Result<u32, String> {
    let argument = args.get(if has_token { 3 } else { 2 }).map(|argument| js_trim(argument));
    let is_number = |text: &&str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let players = match argument.filter(is_number) {
        // A number that is too long for the type is also above the range.
        Some(number) => number.parse().unwrap_or(u32::MAX),
        None => default,
    };
    if range.contains(&players) {
        Ok(players)
    } else {
        Err(format!("Players must be between {}-{}.", range.start(), range.end()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_whole_number_has_nothing_around_it() {
        for (text, number) in [("12", 12), (" -3\n", -3), ("+5", 5), ("007", 7), ("9007199254740991", MAX_SAFE_INTEGER)]
        {
            assert_eq!(whole_number(text), Some(number), "{text}");
        }
        assert_eq!(whole_number("-9007199254740991"), Some(-MAX_SAFE_INTEGER));
        for text in [
            "",
            " ",
            "+",
            "-",
            "1.5",
            "1e3",
            "3x",
            "3 4",
            "0x10",
            "٣",
            "9007199254740992",
            "-9007199254740992",
            "99999999999999999999",
        ] {
            assert_eq!(whole_number(text), None, "{text}");
        }
    }

    #[test]
    fn players_come_after_the_amount_and_the_token() {
        let read = |args: &str, has_token| players(&args.split(' ').collect::<Vec<_>>(), has_token, 2, 2..=100);
        assert_eq!(read("/cf 10", false), Ok(2));
        assert_eq!(read("/cf 10 3", false), Ok(3));
        assert_eq!(read("/cf 10 TIMBA", true), Ok(2));
        assert_eq!(read("/cf 10 TIMBA 4", true), Ok(4));
        assert_eq!(read("/cf 10 100", false), Ok(100));
        for ignored in ["/cf 10 4x", "/cf 10 3.5", "/cf 10 -5", "/cf 10 +5", "/cf 10 @bob", "/cf 10 "] {
            assert_eq!(read(ignored, false), Ok(2), "{ignored}");
        }
        for refused in ["/cf 10 1", "/cf 10 0", "/cf 10 101", "/cf 10 99999999999999999999"] {
            assert_eq!(read(refused, false), Err("Players must be between 2-100.".into()), "{refused}");
        }
        assert_eq!(players(&["/cf", "10"], false, 200, 2..=100), Err("Players must be between 2-100.".into()));
    }
}
