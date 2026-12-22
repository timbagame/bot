//! Dates and durations.

use chrono::{DateTime, Datelike, Local, TimeZone, Timelike};

/// `10s`, `45m`, `1h 20m` or `3d`. A negative duration is zero.
pub fn duration(seconds: i64) -> String {
    let seconds = seconds.max(0);
    let (minutes, hours) = (seconds / 60, seconds / 3600);
    match (minutes, hours) {
        (0, _) => format!("{seconds}s"),
        (_, 0) => format!("{minutes}m"),
        (_, 24..) => format!("{}d", hours / 24),
        _ if minutes % 60 == 0 => format!("{hours}h"),
        _ => format!("{hours}h {}m", minutes % 60),
    }
}

/// `19/12/25, 00:02`, in the time zone of the bot.
pub fn date(ms: i64) -> String {
    date_in(&Local, ms)
}

pub(super) fn date_in(zone: &impl TimeZone, ms: i64) -> String {
    text(zone, ms, |at| {
        let year = at.year().rem_euclid(100);
        format!("{:02}/{:02}/{year:02}, {:02}:{:02}", at.day(), at.month(), at.hour(), at.minute())
    })
}

/// `19 Dec 00:02`, in the time zone of the bot.
pub fn short_date(ms: i64) -> String {
    short_date_in(&Local, ms)
}

pub(super) fn short_date_in(zone: &impl TimeZone, ms: i64) -> String {
    text(zone, ms, |at| {
        // British English shortens every month to three letters, except September.
        let month = match at.month() {
            1 => "Jan",
            2 => "Feb",
            3 => "Mar",
            4 => "Apr",
            5 => "May",
            6 => "Jun",
            7 => "Jul",
            8 => "Aug",
            9 => "Sept",
            10 => "Oct",
            11 => "Nov",
            _ => "Dec",
        };
        format!("{:02} {month} {:02}:{:02}", at.day(), at.hour(), at.minute())
    })
}

fn text<Z: TimeZone>(zone: &Z, ms: i64, write: impl FnOnce(DateTime<Z>) -> String) -> String {
    zone.timestamp_millis_opt(ms).single().map_or_else(|| "Invalid Date".into(), write)
}
