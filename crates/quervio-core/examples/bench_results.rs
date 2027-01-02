//! Times the operations on a large Result Set, without a Server:
//! `cargo run --release -p quervio-core --example bench_results [rows]`.

#![expect(clippy::unwrap_used, reason = "a benchmark ends at the first error")]

use std::hint::black_box;
use std::io::Write;
use std::time::Instant;

use mssql_tds::datatypes::row_writer::RowWriter;
use mssql_tds::datatypes::sql_string::EncodingType;
use quervio_core::results::{
    ColumnKind, Headers, ResultColumn, ResultSet, RowChunk, SearchDirection, SortDirection,
};

fn time<T>(name: &str, runs: usize, mut run: impl FnMut() -> T) {
    let mut times: Vec<f64> = (0..runs)
        .map(|_| {
            let started = Instant::now();
            black_box(run());
            started.elapsed().as_secs_f64() * 1000.0
        })
        .collect();
    times.sort_by(f64::total_cmp);
    println!("{name:<34} {:>10.3} ms", times[runs / 2]);
}

fn columns() -> Vec<ResultColumn> {
    [
        ("Id", ColumnKind::Number),
        ("Customer", ColumnKind::Text),
        ("City", ColumnKind::Text),
        ("Amount", ColumnKind::Number),
        ("Created", ColumnKind::Date),
        ("Notes", ColumnKind::Text),
    ]
    .into_iter()
    .map(|(name, kind)| ResultColumn {
        name: name.into(),
        kind,
    })
    .collect()
}

fn fill(rows: usize) -> ResultSet {
    const CITIES: [&str; 6] = ["Milano", "Roma", "Forlì", "Torino", "Napoli", "Cefalù"];
    let mut set = ResultSet::new(columns());
    let mut chunk = RowChunk::new(6, 2 * 1024 * 1024);
    let utf16 = |text: &str| {
        text.encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<u8>>()
    };
    let mut seed = 0x2545_f491_4f6c_dd1du64;
    for row in 0..rows {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let mut text = |column: usize, value: &str| {
            chunk.write_string(column, utf16(value).into(), EncodingType::Utf16);
        };
        text(0, &row.to_string());
        text(1, &format!("Customer {:08}", seed % 100_000_000));
        text(2, CITIES[(seed >> 20) as usize % CITIES.len()]);
        text(3, &format!("{}.{:02}", (seed >> 8) % 1_000_000, seed % 100));
        text(
            4,
            &format!(
                "20{:02}-{:02}-{:02} 10:20:30.123",
                seed % 30,
                seed % 12 + 1,
                seed % 28 + 1
            ),
        );
        if seed.is_multiple_of(5) {
            chunk.write_null(5);
        } else {
            text(5, "Ordinary note, with a comma and some words");
        }
        chunk.end_row();
        if chunk.rows() >= 256 {
            set.append(&mut chunk);
        }
    }
    set.append(&mut chunk);
    set
}

fn main() {
    let rows = std::env::args()
        .nth(1)
        .and_then(|n| n.parse().ok())
        .unwrap_or(1_000_000);
    println!("{rows} rows x 6 columns");
    time("fill (decode + append)", 3, || fill(rows).row_count());
    let mut set = fill(rows);
    time("window 200 rows, middle", 101, || {
        set.window(rows / 2, 200, 500).len()
    });
    time("find, no match (ASCII)", 3, || {
        set.find_cell("zzzz-missing", None, SearchDirection::Forwards)
    });
    time("find, no match (accented)", 3, || {
        set.find_cell("perché", None, SearchDirection::Forwards)
    });
    time("find, last row", 3, || {
        set.find_cell(&(rows - 1).to_string(), None, SearchDirection::Forwards)
    });
    for (name, column) in [
        ("number", 0),
        ("text", 1),
        ("text, few values", 2),
        ("decimal", 3),
        ("date", 4),
    ] {
        time(&format!("sort {name}"), 3, || {
            set.sorted(Some((column, SortDirection::Ascending)))
        });
    }
    time("export CSV (to memory)", 3, || {
        let mut out = Vec::new();
        set.write_csv(&mut out).unwrap();
        out.len()
    });
    time("export CSV (buffered sink)", 3, || {
        let mut out = std::io::BufWriter::new(std::io::sink());
        set.write_csv(&mut out).unwrap();
        out.flush()
    });
    time("export Excel (to memory)", 3, || {
        let mut out = std::io::Cursor::new(Vec::new());
        set.write_xlsx(&mut out).map(|()| out.into_inner().len())
    });
    time("copy text", 3, || {
        set.copy_text(0..rows, 0..6, Headers::Included).len()
    });
    time("copy Markdown", 3, || set.markdown(0..rows, 0..6).len());
    set.sort(Some((1, SortDirection::Descending)));
    time("sorted: find, no match", 3, || {
        set.find_cell("zzzz-missing", None, SearchDirection::Forwards)
    });
    time("sorted: copy text", 3, || {
        set.copy_text(0..rows, 0..6, Headers::Included).len()
    });

    let script: String = (0..20_000)
        .map(|i| format!("UPDATE dbo.Orders SET Total = {i} WHERE Id = {i}; -- note\n"))
        .collect();
    time("guard check, 20k statements", 5, || {
        quervio_core::guard::check(&script, 0).findings.len()
    });
    let style = quervio_core::sql_format::Style {
        uppercase_keywords: true,
        indent: quervio_core::sql_format::Indent::Four,
    };
    let batch: String = (0..40)
        .map(|i| format!("select a.id,b.name from dbo.orders a join dbo.customers b on a.cid=b.id where a.id={i} order by b.name;\n"))
        .collect();
    let format = |sql: &str| quervio_core::sql_format::format_batch(sql, style).unwrap();
    time("format, first statement", 1, || format("select 1 as a;\n"));
    time("format, 40 statements", 3, || format(&batch));
}
