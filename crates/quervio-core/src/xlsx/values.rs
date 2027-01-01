use chrono::{NaiveDate, NaiveTime, Timelike};

/// Only fixed-point SQL literals with at most 15 significant digits are
/// portable Excel numbers. Keep the original decimal scale in the style.
pub(super) fn number_scale(value: &str) -> Option<usize> {
    let unsigned = value.strip_prefix('-').unwrap_or(value);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    if whole.is_empty()
        || (whole.len() > 1 && whole.starts_with('0'))
        || fraction.len() > 15
        || unsigned.ends_with('.')
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
        || whole.trim_start_matches('0').len() + fraction.len() > 15
        || (value.starts_with('-') && whole == "0" && fraction.bytes().all(|b| b == b'0'))
    {
        return None;
    }
    Some(fraction.len())
}

/// Excel's 1900 calendar includes a fictitious leap day. Never discard an
/// offset or sub-millisecond digits when turning a SQL date/time into a serial.
pub(super) fn temporal(value: &str) -> Option<(usize, f64)> {
    let (days, clock, base) = if value.as_bytes().get(4) == Some(&b'-') {
        let (date, rest) = value.split_at_checked(10)?;
        let date = NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
        let epoch = NaiveDate::from_ymd_opt(1899, 12, 31)?;
        let days = (date - epoch).num_days();
        if days < 1 {
            return None;
        }
        let days = days + i64::from(days >= 60);
        if rest.is_empty() {
            return Some((8, days as f64));
        }
        (days, rest.strip_prefix(' ')?, 10)
    } else {
        (0, value, 14)
    };
    let time = NaiveTime::parse_from_str(clock, "%H:%M:%S%.f").ok()?;
    let nanos = time.nanosecond();
    if nanos >= 1_000_000_000 || nanos % 1_000_000 != 0 || (days >= 1_000_000 && nanos != 0) {
        return None;
    }
    let millis = time.num_seconds_from_midnight() * 1000 + nanos / 1_000_000;
    let serial = days as f64 + f64::from(millis) / 86_400_000.0;
    Some((base + if clock.contains('.') { 2 } else { 0 }, serial))
}
