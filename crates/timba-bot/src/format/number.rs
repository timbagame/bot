//! Numbers as JavaScript writes them.

/// Rounds a decimal without a sign to exactly `digits` places. A half goes up, away from zero.
pub(super) fn round(decimal: &str, digits: usize) -> String {
    let (whole, fraction) = decimal.split_once('.').unwrap_or((decimal, ""));
    let places = fraction.bytes().chain(std::iter::repeat(b'0')).take(digits);
    let mut kept: Vec<char> = whole.bytes().chain(places).map(char::from).collect();
    let mut carry = fraction.as_bytes().get(digits).is_some_and(|digit| *digit >= b'5');
    for digit in kept.iter_mut().rev() {
        if !carry {
            break;
        }
        carry = *digit == '9';
        *digit = if carry { '0' } else { char::from(*digit as u8 + 1) };
    }
    if carry {
        kept.insert(0, '1');
    }
    if digits > 0 {
        kept.insert(kept.len() - digits, '.');
    }
    kept.into_iter().collect()
}

/// The fewest digits that name a positive number, and the power of ten of the first one.
fn shortest(size: f64) -> (String, i32) {
    let scientific = format!("{size:e}");
    let (digits, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits = digits.replace('.', "");
    // No number has more digits than this.
    let exact = format!("{size:.800e}").replace('.', "");
    let rest = exact.get(digits.len()..).unwrap_or_default().split('e').next().unwrap_or_default();
    let digits = match exact.get(..digits.len()) {
        // Two texts are equally close to the number. JavaScript takes the even one.
        Some(lower) if rest.trim_end_matches('0') == "5" => {
            if lower.ends_with(['0', '2', '4', '6', '8']) {
                lower.into()
            } else {
                round(&format!("{lower}.5"), 0)
            }
        }
        _ => digits,
    };
    (digits, exponent.parse().unwrap_or(0))
}

/// Every digit of a number without a sign, as a decimal without an exponent.
fn positional(size: f64) -> String {
    let (digits, exponent) = shortest(size);
    let zeros = |count: i32| "0".repeat(count.try_into().unwrap_or(0));
    match digits.split_at_checked((exponent + 1).max(0) as usize) {
        Some(("", _)) => format!("0.{}{digits}", zeros(-exponent - 1)),
        Some((whole, "")) => whole.into(),
        Some((whole, fraction)) => format!("{whole}.{fraction}"),
        None => format!("{digits}{}", zeros(exponent + 1 - digits.len() as i32)),
    }
}

/// `String(value)`.
pub fn number(value: f64) -> String {
    let sign = if value < 0.0 { "-" } else { "" };
    let size = value.abs();
    if value.is_nan() {
        "NaN".into()
    } else if size.is_infinite() {
        format!("{sign}Infinity")
    } else if size == 0.0 || (1e-6..1e21).contains(&size) {
        format!("{sign}{}", positional(size))
    } else {
        let (digits, exponent) = shortest(size);
        let (first, others) = digits.split_at_checked(1).unwrap_or((&digits, ""));
        let point = if others.is_empty() { "" } else { "." };
        format!("{sign}{first}{point}{others}e{exponent:+}")
    }
}

/// `value.toFixed(digits)`. Rounds the exact binary value, so `1.005` gives `1.00`.
pub fn to_fixed(value: f64, digits: usize) -> String {
    let size = value.abs();
    if value.is_nan() || size >= 1e21 {
        return number(value);
    }
    // No number has more decimal places than this.
    let exact = format!("{size:.1074}");
    let sign = if value < 0.0 { "-" } else { "" };
    format!("{sign}{}", round(&exact, digits))
}

/// Puts a comma between the thousands of a whole number.
pub(super) fn group(whole: &str) -> String {
    let mut grouped = String::with_capacity(whole.len() * 4 / 3);
    for (index, digit) in whole.chars().enumerate() {
        if index > 0 && (whole.len() - index) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    grouped
}

/// `value.toLocaleString("en-US")` of an integer.
pub fn grouped(value: u64) -> String {
    group(&value.to_string())
}

/// `value.toLocaleString("en-US", { minimumFractionDigits: min, maximumFractionDigits: max })`.
/// Rounds the shortest decimal that names the number, so `1.005` gives `1.01`.
pub fn localized(value: f64, min: usize, max: usize) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    let sign = if value.is_sign_negative() { "-" } else { "" };
    if value.is_infinite() {
        return format!("{sign}∞");
    }
    let rounded = round(&positional(value.abs()), max);
    let (whole, fraction) = rounded.split_once('.').unwrap_or((&rounded, ""));
    let needed = fraction.trim_end_matches('0').len().max(min);
    let point = if needed > 0 { "." } else { "" };
    format!("{sign}{}{point}{}", group(whole), fraction.get(..needed).unwrap_or(fraction))
}
