//! Turning driver values into the text the results grid shows, the way the
//! SSMS grid shows them.

use mssql_tds::datatypes::column_values::{
    ColumnValues, SqlDateTime, SqlDateTime2, SqlDateTimeOffset, SqlSmallDateTime, SqlTime,
};
use mssql_tds::datatypes::sql_string::EncodingType;

/// `SqlTime::time_nanoseconds` actually holds 100 ns ticks, whatever the
/// column scale (see the driver decoder's `scale_time_value`).
const TICKS_PER_SECOND: u64 = 10_000_000;

/// Days from 0001-01-01 to 1900-01-01, the epoch of `datetime` and `smalldatetime`.
const DAYS_TO_1900: i64 = 693_595;

/// Appends the display text of `value` to `out`; `None` for SQL NULL.
pub fn write_value(value: &ColumnValues, out: &mut String) -> Option<()> {
    use std::fmt::Write;
    match value {
        ColumnValues::Null => return None,
        ColumnValues::TinyInt(v) => write!(out, "{v}"),
        ColumnValues::SmallInt(v) => write!(out, "{v}"),
        ColumnValues::Int(v) => write!(out, "{v}"),
        ColumnValues::BigInt(v) => write!(out, "{v}"),
        ColumnValues::Real(v) => write!(out, "{v}"),
        ColumnValues::Float(v) => write!(out, "{v}"),
        ColumnValues::Decimal(v) | ColumnValues::Numeric(v) => write!(out, "{v}"),
        ColumnValues::Bit(v) => write!(out, "{}", u8::from(*v)),
        ColumnValues::String(v) => write!(out, "{}", v.to_utf8_string()),
        ColumnValues::Money(v) => {
            let scaled = (i64::from(v.msb_part) << 32) | i64::from(v.lsb_part as u32);
            write_money(i128::from(scaled), out);
            Ok(())
        }
        ColumnValues::SmallMoney(v) => {
            write_money(i128::from(v.int_val), out);
            Ok(())
        }
        ColumnValues::Date(v) => {
            write_date(i64::from(v.get_days()), out);
            Ok(())
        }
        ColumnValues::DateTime(v) => {
            write_datetime(v, out);
            Ok(())
        }
        ColumnValues::SmallDateTime(v) => {
            write_smalldatetime(v, out);
            Ok(())
        }
        ColumnValues::DateTime2(v) => {
            write_datetime2(v, out);
            Ok(())
        }
        ColumnValues::DateTimeOffset(v) => {
            write_datetimeoffset(v, out);
            Ok(())
        }
        ColumnValues::Time(v) => {
            write_time(v, out);
            Ok(())
        }
        ColumnValues::Uuid(v) => {
            let mut buffer = [0; 36];
            out.push_str(v.hyphenated().encode_upper(&mut buffer));
            Ok(())
        }
        ColumnValues::Bytes(bytes) => {
            write_hex(bytes, out);
            Ok(())
        }
        ColumnValues::Xml(v) => write!(out, "{}", v.as_string()),
        ColumnValues::Json(v) => write!(out, "{}", v.as_string()),
        ColumnValues::Vector(v) => match v.as_f32() {
            Some(values) => write!(out, "{values:?}"),
            None => write!(out, "{v:?}"),
        },
    }
    .ok()
}

/// Binary as SSMS shows it: `0x` and two uppercase hex digits per byte.
pub(crate) fn write_hex(bytes: &[u8], out: &mut String) {
    const DIGITS: &[u8; 16] = b"0123456789ABCDEF";
    out.reserve(2 + bytes.len() * 2);
    out.push_str("0x");
    for &byte in bytes {
        out.push(DIGITS[usize::from(byte >> 4)] as char);
        out.push(DIGITS[usize::from(byte & 0xF)] as char);
    }
}

/// Decodes a character value in its wire encoding straight onto `out`,
/// without the `String` per cell that `SqlString::to_utf8_string` makes.
/// Malformed input becomes U+FFFD instead of panicking.
pub(crate) fn write_text(bytes: &[u8], encoding: EncodingType, out: &mut String) {
    let Some(resolved) = encoding.resolved_encoding() else {
        out.push_str(&String::from_utf8_lossy(bytes));
        return;
    };
    match resolved.as_encoding_rs() {
        Some(encoding) => {
            // An encoding_rs decoder lives on the stack; ResolvedDecoder boxes one.
            let mut decoder = encoding.new_decoder_without_bom_handling();
            if let Some(needed) = decoder.max_utf8_buffer_length(bytes.len()) {
                out.reserve(needed);
            }
            let _ = decoder.decode_to_string(bytes, out, true);
        }
        // The OEM code pages (CP437, CP850) have no encoding_rs codec.
        None => out.push_str(&resolved.decode_without_bom_handling(bytes).0),
    }
}

/// `money` and `smallmoney` are integers scaled by 10⁴; SSMS shows 4 decimals.
fn write_money(scaled: i128, out: &mut String) {
    use std::fmt::Write;
    let sign = if scaled < 0 { "-" } else { "" };
    let abs = scaled.unsigned_abs();
    let _ = write!(out, "{sign}{}.{:04}", abs / 10_000, abs % 10_000);
}

/// Proleptic Gregorian date from days since 0001-01-01 (Howard Hinnant's algorithm).
fn civil_from_days(days_since_0001: i64) -> (i64, u32, u32) {
    // Shift to days since 0000-03-01.
    let z = days_since_0001 + 306;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn write_date(days_since_0001: i64, out: &mut String) {
    use std::fmt::Write;
    let (year, month, day) = civil_from_days(days_since_0001);
    let _ = write!(out, "{year:04}-{month:02}-{day:02}");
}

fn write_clock(seconds: u64, out: &mut String) {
    use std::fmt::Write;
    let _ = write!(
        out,
        "{:02}:{:02}:{:02}",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60
    );
}

fn write_time(time: &SqlTime, out: &mut String) {
    use std::fmt::Write;
    let ticks = time.time_nanoseconds;
    write_clock(ticks / TICKS_PER_SECOND, out);
    if time.scale > 0 {
        let fraction = ticks % TICKS_PER_SECOND / 10u64.pow(7 - u32::from(time.scale.min(7)));
        let _ = write!(out, ".{fraction:0width$}", width = usize::from(time.scale));
    }
}

fn write_datetime(value: &SqlDateTime, out: &mut String) {
    use std::fmt::Write;
    write_date(i64::from(value.days) + DAYS_TO_1900, out);
    out.push(' ');
    // Ticks are 1/300 s; SSMS rounds to milliseconds.
    let millis = (u64::from(value.time) * 10 + 1) / 3;
    write_clock(millis / 1000, out);
    let _ = write!(out, ".{:03}", millis % 1000);
}

fn write_smalldatetime(value: &SqlSmallDateTime, out: &mut String) {
    write_date(i64::from(value.days) + DAYS_TO_1900, out);
    out.push(' ');
    write_clock(u64::from(value.time) * 60, out);
}

fn write_datetime2(value: &SqlDateTime2, out: &mut String) {
    write_date(i64::from(value.days), out);
    out.push(' ');
    write_time(&value.time, out);
}

fn write_datetimeoffset(value: &SqlDateTimeOffset, out: &mut String) {
    use std::fmt::Write;
    // The wire value is UTC; SSMS shows local time with its offset.
    let ticks_per_second = i128::from(TICKS_PER_SECOND);
    let offset = i128::from(value.offset) * 60 * ticks_per_second;
    let day = 86_400 * ticks_per_second;
    let utc =
        i128::from(value.datetime2.days) * day + i128::from(value.datetime2.time.time_nanoseconds);
    let local = utc + offset;
    let local = SqlDateTime2 {
        days: local.div_euclid(day) as u32,
        time: SqlTime {
            time_nanoseconds: local.rem_euclid(day) as u64,
            scale: value.datetime2.time.scale,
        },
    };
    write_datetime2(&local, out);
    let sign = if value.offset < 0 { '-' } else { '+' };
    let minutes = value.offset.unsigned_abs();
    let _ = write!(out, " {sign}{:02}:{:02}", minutes / 60, minutes % 60);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(value: ColumnValues) -> Option<String> {
        let mut out = String::new();
        write_value(&value, &mut out).map(|()| out)
    }

    #[test]
    fn dates_follow_the_gregorian_calendar() {
        let date = |days| {
            let mut out = String::new();
            write_date(days, &mut out);
            out
        };
        assert_eq!(date(0), "0001-01-01");
        assert_eq!(date(DAYS_TO_1900), "1900-01-01");
        assert_eq!(date(DAYS_TO_1900 + 59), "1900-03-01");
        assert_eq!(date(730_178), "2000-02-29");
        assert_eq!(date(730_179), "2000-03-01");
        assert_eq!(date(3_652_058), "9999-12-31");
    }

    #[test]
    fn simple_values() {
        assert_eq!(text(ColumnValues::Null), None);
        assert_eq!(text(ColumnValues::Bit(true)).as_deref(), Some("1"));
        assert_eq!(text(ColumnValues::Int(-5)).as_deref(), Some("-5"));
        assert_eq!(
            text(ColumnValues::Bytes(vec![0, 171, 255])).as_deref(),
            Some("0x00ABFF")
        );
    }

    /// The Microsoft bridge reads the same cases in its self-test: a table
    /// exported from Tools and one exported from the grid hold the same text.
    #[test]
    fn values_read_as_in_the_cases_shared_with_the_bridge() {
        use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Timelike};
        use mssql_tds::datatypes::column_values::{SqlDate, SqlMoney, SqlSmallMoney};
        use mssql_tds::datatypes::decoder::DecimalParts;
        use mssql_tds::datatypes::sql_string::SqlString;

        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Case {
            r#type: String,
            #[serde(default)]
            scale: u8,
            #[serde(default)]
            value: String,
            #[serde(default)]
            days: i32,
            #[serde(default)]
            ticks: u32,
            text: String,
        }

        fn days_since(epoch: i32, date: NaiveDate) -> u32 {
            (date - NaiveDate::from_ymd_opt(epoch, 1, 1).unwrap()).num_days() as u32
        }
        fn time(time: NaiveTime, scale: u8) -> SqlTime {
            let seconds = u64::from(time.num_seconds_from_midnight());
            let ticks = seconds * TICKS_PER_SECOND + u64::from(time.nanosecond()) / 100;
            SqlTime {
                time_nanoseconds: ticks,
                scale,
            }
        }
        fn datetime2(value: NaiveDateTime, scale: u8) -> SqlDateTime2 {
            SqlDateTime2 {
                days: days_since(1, value.date()),
                time: time(value.time(), scale),
            }
        }

        let cases: Vec<Case> = serde_json::from_str(include_str!("format/cases.json")).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let v = case.value.as_str();
            let value = match case.r#type.as_str() {
                "bit" => ColumnValues::Bit(v == "1"),
                "tinyint" => ColumnValues::TinyInt(v.parse().unwrap()),
                "smallint" => ColumnValues::SmallInt(v.parse().unwrap()),
                "int" => ColumnValues::Int(v.parse().unwrap()),
                "bigint" => ColumnValues::BigInt(v.parse().unwrap()),
                "decimal" => {
                    ColumnValues::Decimal(DecimalParts::from_string(v, 38, case.scale).unwrap())
                }
                "money" => {
                    let scaled: i64 = v.parse().unwrap();
                    ColumnValues::Money(SqlMoney::from((scaled as i32, (scaled >> 32) as i32)))
                }
                "smallmoney" => {
                    ColumnValues::SmallMoney(SqlSmallMoney::from(v.parse::<i32>().unwrap()))
                }
                "float" => ColumnValues::Float(v.parse().unwrap()),
                "real" => ColumnValues::Real(v.parse().unwrap()),
                "date" => {
                    ColumnValues::Date(SqlDate::create(days_since(1, v.parse().unwrap())).unwrap())
                }
                "smalldatetime" => {
                    let value: NaiveDateTime = v.parse().unwrap();
                    ColumnValues::SmallDateTime(SqlSmallDateTime {
                        days: days_since(1900, value.date()) as u16,
                        time: (value.num_seconds_from_midnight() / 60) as u16,
                    })
                }
                "datetime" => ColumnValues::DateTime(SqlDateTime {
                    days: case.days,
                    time: case.ticks,
                }),
                "datetime2" => ColumnValues::DateTime2(datetime2(v.parse().unwrap(), case.scale)),
                "datetimeoffset" => {
                    let value = DateTime::parse_from_rfc3339(v).unwrap();
                    ColumnValues::DateTimeOffset(SqlDateTimeOffset {
                        datetime2: datetime2(value.naive_utc(), case.scale),
                        offset: (value.offset().local_minus_utc() / 60) as i16,
                    })
                }
                "time" => ColumnValues::Time(time(v.parse().unwrap(), case.scale)),
                "uniqueidentifier" => ColumnValues::Uuid(v.parse().unwrap()),
                "varbinary" => ColumnValues::Bytes(
                    (0..v.len())
                        .step_by(2)
                        .map(|at| u8::from_str_radix(&v[at..at + 2], 16).unwrap())
                        .collect(),
                ),
                "nvarchar" => ColumnValues::String(SqlString::from_utf8_string(v.into())),
                other => panic!("no such type in the cases: {other}"),
            };
            assert_eq!(
                text(value).as_deref(),
                Some(case.text.as_str()),
                "{} {v}",
                case.r#type
            );
        }
    }

    #[test]
    fn money_has_four_decimals() {
        let mut out = String::new();
        write_money(15_000_000, &mut out);
        assert_eq!(out, "1500.0000");
        out.clear();
        write_money(-5, &mut out);
        assert_eq!(out, "-0.0005");
    }

    #[test]
    fn times_keep_their_scale() {
        let mut out = String::new();
        write_time(
            &SqlTime {
                time_nanoseconds: (13 * 3600 + 5 * 60 + 9) * TICKS_PER_SECOND + 1_234_000,
                scale: 4,
            },
            &mut out,
        );
        assert_eq!(out, "13:05:09.1234");
    }
}
