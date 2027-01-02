//! Times login, small queries and streaming against the test SQL Server
//! (QUERVIO_TEST_* or `.env`). Reads only; creates nothing on the Server:
//! `cargo run --release -p quervio-core --example bench_server`.

#![expect(clippy::unwrap_used, reason = "a benchmark ends at the first error")]

use std::time::Instant;

use quervio_core::execution::CancelToken;
use quervio_core::results::{ResultLimits, SharedResults};
use quervio_core::session::Session;

#[path = "../tests/common/mod.rs"]
mod common;

fn report(name: &str, mut times: Vec<f64>) {
    times.sort_by(f64::total_cmp);
    println!("{name:<34} {:>10.3} ms", times[times.len() / 2]);
}

async fn run(session: &mut Session, name: &str, runs: usize, script: &str) {
    let mut times = Vec::new();
    let mut rows = 0;
    for _ in 0..runs {
        let results = SharedResults::default();
        let started = Instant::now();
        let limits = ResultLimits::default();
        session
            .execute(script, 0, &CancelToken::new(), &results, limits, |_| {})
            .await;
        times.push(started.elapsed().as_secs_f64() * 1000.0);
        rows = (0..results.len())
            .filter_map(|set| results.get(set))
            .map(|set| set.read().unwrap().row_count())
            .sum();
    }
    report(&format!("{name} ({rows} rows)"), times);
}

#[tokio::main]
async fn main() {
    let connection = common::saved_connection();
    let open = || Session::open(&connection, common::password(), "Quervio - Bench");
    let mut times = Vec::new();
    for _ in 0..10 {
        let started = Instant::now();
        let session = open().await.expect("login");
        times.push(started.elapsed().as_secs_f64() * 1000.0);
        let _ = session.close().await;
    }
    report("login", times);

    let mut session = open().await.expect("login");
    run(&mut session, "SELECT 1", 50, "SELECT 1").await;
    let source = "sys.all_columns a CROSS JOIN sys.all_columns b";
    run(
        &mut session,
        "ints",
        3,
        &format!("SELECT TOP (1000000) a.object_id, b.column_id, a.max_length FROM {source}"),
    )
    .await;
    run(&mut session, "mixed", 3, &format!(
        "SELECT TOP (1000000) a.object_id, a.name, b.name, CAST(a.max_length * 1.25 AS decimal(18,4)), SYSDATETIME(), NEWID(), CASE WHEN b.column_id % 5 = 0 THEN NULL ELSE N'Ordinary note, with a comma' END FROM {source}"
    )).await;

    let mut times = Vec::new();
    let mut count = 0;
    for _ in 0..10 {
        let started = Instant::now();
        count = quervio_core::catalog::databases(&mut session)
            .await
            .expect("databases")
            .len();
        times.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    report(&format!("catalog: databases ({count})"), times);
    let _ = session.close().await;
}
