//! Times Format Document as scripts grow:
//! `cargo run --release -p quervio-core --example bench_format`.

#![expect(clippy::unwrap_used, reason = "a benchmark ends at the first error")]

use std::time::Instant;

use quervio_core::sql_format::{Indent, Style, format_batch};

fn main() {
    let style = Style {
        uppercase_keywords: true,
        indent: Indent::Four,
    };
    format_batch("select 1 as a;\n", style).unwrap();
    for statements in [1, 10, 40, 80, 160, 320] {
        let sql: String = (0..statements)
            .map(|i| format!("select a.id,b.name from dbo.orders a join dbo.customers b on a.cid=b.id where a.id={i} order by b.name;\n"))
            .collect();
        let started = Instant::now();
        let formatted = format_batch(&sql, style).unwrap();
        println!(
            "{statements:>5} statements {:>10.1} ms ({} bytes)",
            started.elapsed().as_secs_f64() * 1000.0,
            formatted.text.len()
        );
    }
}
