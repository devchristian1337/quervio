//! Running the script of a Query Tab: Batch by Batch, streaming Result Sets,
//! Messages and row counts in the order the Server sends them.

use std::sync::Arc;
use std::time::Instant;

use mssql_tds::connection::tds_client::{
    BatchErrorMode, ExecuteOptions, ResultSet, StatementResult,
};
use mssql_tds::core::CancelHandle;
use mssql_tds::error::Error as DriverError;
use serde::Serialize;

use crate::batch;
use crate::results::{
    ColumnKind, ResultColumn, ResultLimits, ResultSet as StoredResultSet, RowChunk, SharedResults,
};
use crate::session::{Session, int};

/// Cancels a running Execution from another task.
#[derive(Clone, Default)]
pub struct CancelToken {
    pub(crate) handle: Arc<CancelHandle>,
    cancelled: Arc<std::sync::atomic::AtomicBool>,
    timed_out: Arc<std::sync::atomic::AtomicBool>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.cancelled
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.handle.cancel();
    }

    /// Cancels because the execution timeout expired, which the Messages say.
    pub fn time_out(&self) {
        // The reason first: whoever sees the token cancelled reads why.
        self.timed_out
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.cancelled
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.handle.cancel();
    }

    /// Whether both cancel the same Execution.
    pub fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.cancelled, &other.cancelled)
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::SeqCst)
    }
    pub fn cancellation_message(&self) -> &'static str {
        self.message()
    }
    pub fn is_timed_out(&self) -> bool {
        self.timed_out.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn message(&self) -> &'static str {
        if self.timed_out.load(std::sync::atomic::Ordering::SeqCst) {
            TIMED_OUT
        } else {
            CANCELLED
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Succeeded,
    Failed,
    Cancelled,
}

/// What an Execution reports, in order.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ExecutionEvent {
    #[serde(rename_all = "camelCase")]
    SessionClosed { reason: String },
    #[serde(rename_all = "camelCase")]
    SessionChanged {
        server: crate::session::ServerInfo,
        connection_id: Option<String>,
        connection_name: String,
    },
    #[serde(rename_all = "camelCase")]
    Plan { xml: String },
    #[serde(rename_all = "camelCase")]
    BatchStarted { batch: usize, first_line: u32 },
    /// A Message: `PRINT` output, a low-severity `RAISERROR`, or an error.
    #[serde(rename_all = "camelCase")]
    Message {
        text: String,
        is_error: bool,
        /// SSMS-style header for errors, e.g. `Msg 208, Level 16, State 1, Line 3`.
        header: Option<String>,
        /// One-based line in the editor the Message points at.
        line: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    RowsAffected { count: u64 },
    #[serde(rename_all = "camelCase")]
    ResultSetStarted {
        index: usize,
        columns: Vec<ResultColumn>,
    },
    /// Rows read so far, sent a few times a second while a Result Set streams.
    #[serde(rename_all = "camelCase")]
    ResultSetRows { index: usize, rows: u64 },
    #[serde(rename_all = "camelCase")]
    ResultSetFinished { index: usize, rows: u64 },
    #[serde(rename_all = "camelCase")]
    Finished {
        outcome: Outcome,
        elapsed_ms: u64,
        database: String,
        open_transactions: i64,
    },
}

const CANCELLED: &str = "Query was cancelled by user.";
const TIMED_OUT: &str =
    "Execution Timeout Expired. The query ran longer than the timeout set in Settings > Query.";

/// Why a tab whose Session is lost cannot go on.
pub const SESSION_LOST: &str = "The connection to the Server was lost, and with it the Session's temporary tables and any open transaction. Reconnect to continue in a new Session.";

/// The SET options under which the Server does not run statements. Each is
/// turned off in a batch of its own, as SHOWPLAN requires.
const NOT_EXECUTING: [&str; 6] = [
    "PARSEONLY",
    "NOEXEC",
    "FMTONLY",
    "SHOWPLAN_XML",
    "SHOWPLAN_ALL",
    "SHOWPLAN_TEXT",
];

/// See `Session::settle`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settled {
    pub open_transactions: i64,
    /// The connection is gone and cannot come back as the same Session.
    pub lost: bool,
}

/// How often streaming Result Sets report their row count.
const PROGRESS_EVERY: std::time::Duration = std::time::Duration::from_millis(250);

/// Rows decoded before they are added to the Result Set under one lock.
const CHUNK_ROWS: usize = 256;

impl Session {
    /// Runs `script`, whose first line is line `base_line` (zero-based) of the
    /// editor: the whole text, or the selection. Every Batch runs even when
    /// an earlier one failed, as in SSMS; cancelling stops everything.
    pub async fn execute(
        &mut self,
        script: &str,
        base_line: u32,
        cancel: &CancelToken,
        results: &SharedResults,
        limits: ResultLimits,
        emit: impl FnMut(ExecutionEvent),
    ) -> Outcome {
        self.execute_append(script, base_line, cancel, results, limits, false, emit)
            .await
    }

    pub async fn execute_append(
        &mut self,
        script: &str,
        base_line: u32,
        cancel: &CancelToken,
        results: &SharedResults,
        limits: ResultLimits,
        append: bool,
        mut emit: impl FnMut(ExecutionEvent),
    ) -> Outcome {
        let started = Instant::now();
        if !append {
            results.write().unwrap().clear();
        }
        let mut outcome = Outcome::Succeeded;
        let mut result_sets = results.read().unwrap().len();

        'batches: for (index, batch) in batch::split(script).iter().enumerate() {
            if cancel.is_cancelled() {
                outcome = Outcome::Cancelled;
                emit(message(cancel.message(), cancel.message() == TIMED_OUT));
                break;
            }
            let line_offset = base_line + batch.first_line;
            for _ in 0..batch.repeat {
                emit(ExecutionEvent::BatchStarted {
                    batch: index,
                    first_line: line_offset,
                });
                let options = ExecuteOptions {
                    cancel: Some(&cancel.handle),
                    on_error: BatchErrorMode::Continue,
                    ..Default::default()
                };
                let mut step = self.client.execute(batch.text.clone(), options).await;
                loop {
                    // The driver buffers INFO apart from errors. For a failed
                    // statement they usually follow the error ("The statement
                    // has been terminated."), so drain them after it.
                    if !matches!(step, Err(DriverError::SqlServerError { .. })) {
                        self.drain_messages(&mut emit);
                    }
                    match step {
                        Ok(StatementResult::End) => break,
                        Ok(StatementResult::NoRows { rows_affected }) => {
                            if let Some(count) = rows_affected {
                                emit(ExecutionEvent::RowsAffected { count });
                            }
                        }
                        Ok(StatementResult::Rows) => {
                            let is_plan = is_plan_result(
                                self.client
                                    .get_metadata()
                                    .iter()
                                    .map(|c| c.column_name.as_str()),
                            );
                            if is_plan {
                                loop {
                                    match self.client.next_row().await {
                                        Ok(Some(row)) => {
                                            for value in row {
                                                let mut xml = String::new();
                                                if crate::format::write_value(&value, &mut xml)
                                                    .is_some()
                                                {
                                                    emit(ExecutionEvent::Plan { xml });
                                                }
                                            }
                                        }
                                        Ok(None) => break,
                                        Err(error) => {
                                            step = Err(error);
                                            break;
                                        }
                                    }
                                }
                                if step.is_err() {
                                    continue;
                                }
                                step = self.client.advance().await;
                                continue;
                            }
                            let columns: Vec<_> = self
                                .client
                                .get_metadata()
                                .iter()
                                .map(|column| ResultColumn {
                                    name: column.column_name.clone(),
                                    kind: column_kind(column.data_type),
                                })
                                .collect();
                            let width = columns.len();
                            let mut chunk = RowChunk::new(width, limits.max_cell_bytes);
                            results
                                .write()
                                .unwrap()
                                .push(StoredResultSet::new(columns.clone()));
                            emit(ExecutionEvent::ResultSetStarted {
                                index: result_sets,
                                columns,
                            });
                            let mut rows = 0u64;
                            let mut limited = false;
                            let mut last_progress = Instant::now();
                            let read = if limits.max_rows == 0 {
                                let mut next = RowChunk::new(width, limits.max_cell_bytes);
                                match self.client.next_row_into(&mut next).await {
                                    Ok(true) => {
                                        limited = true;
                                        Ok(())
                                    }
                                    Ok(false) => Ok(()),
                                    Err(error) => Err(error),
                                }
                            } else {
                                loop {
                                    // Decodes straight into display text: no row of
                                    // ColumnValues, no String per cell.
                                    match self.client.next_row_into(&mut chunk).await {
                                        Ok(true) => {
                                            rows += 1;
                                            if rows as usize >= limits.max_rows {
                                                // Exactly max_rows rows is a complete result:
                                                // stop only when the Server has another row.
                                                let mut next =
                                                    RowChunk::new(width, limits.max_cell_bytes);
                                                match self.client.next_row_into(&mut next).await {
                                                    Ok(true) => {
                                                        limited = true;
                                                        break Ok(());
                                                    }
                                                    Ok(false) => break Ok(()),
                                                    Err(error) => break Err(error),
                                                }
                                            }
                                            let progress = rows.is_multiple_of(1024)
                                                && last_progress.elapsed() >= PROGRESS_EVERY;
                                            // The grid may read up to the reported count,
                                            // so the rows go in before it is reported.
                                            if progress || chunk.rows() >= CHUNK_ROWS {
                                                results.write().unwrap()[result_sets]
                                                    .append(&mut chunk);
                                            }
                                            if progress {
                                                last_progress = Instant::now();
                                                emit(ExecutionEvent::ResultSetRows {
                                                    index: result_sets,
                                                    rows,
                                                });
                                            }
                                        }
                                        Ok(false) => break Ok(()),
                                        Err(error) => break Err(error),
                                    }
                                }
                            };
                            chunk.discard_partial_row();
                            results.write().unwrap()[result_sets].append(&mut chunk);
                            if limited {
                                // Stop the Server too: reading on would only be thrown away.
                                let _ = self.client.cancel_query(0).await;
                                emit(ExecutionEvent::ResultSetFinished {
                                    index: result_sets,
                                    rows,
                                });
                                emit(message(
                                    &format!(
                                        "Stopped at the limit of {} rows per result set; the rest of the query was cancelled.",
                                        limits.max_rows
                                    ),
                                    true,
                                ));
                                outcome = Outcome::Cancelled;
                                break 'batches;
                            }
                            emit(ExecutionEvent::ResultSetFinished {
                                index: result_sets,
                                rows,
                            });
                            emit(ExecutionEvent::RowsAffected { count: rows });
                            result_sets += 1;
                            if let Err(error) = read {
                                // An error inside a row set is handled like any other.
                                step = Err(error);
                                continue;
                            }
                        }
                        Err(DriverError::OperationCancelledError(_)) => {
                            let _ = self.client.close_query().await;
                            self.drain_messages(&mut emit);
                            emit(message(cancel.message(), cancel.message() == TIMED_OUT));
                            outcome = Outcome::Cancelled;
                            break 'batches;
                        }
                        Err(DriverError::SqlServerError { diagnostics }) => {
                            outcome = Outcome::Failed;
                            for error in diagnostics.errors {
                                let line = error.line_number.and_then(|l| u32::try_from(l).ok());
                                let editor_line = line.map(|l| l + line_offset);
                                emit(ExecutionEvent::Message {
                                    text: error.message,
                                    is_error: true,
                                    header: Some(format!(
                                        "Msg {}, Level {}, State {}, Line {}",
                                        error.number,
                                        error.class,
                                        error.state,
                                        editor_line.unwrap_or(0)
                                    )),
                                    line: editor_line,
                                });
                            }
                            self.drain_messages(&mut emit);
                            if !self.client.has_open_batch() {
                                break;
                            }
                        }
                        Err(other) => {
                            // Transport or protocol failure: nothing after it can run.
                            let _ = self.client.close_query().await;
                            emit(message(&other.to_string(), true));
                            outcome = Outcome::Failed;
                            break 'batches;
                        }
                    }
                    step = self.client.advance().await;
                }
            }
        }

        let settled = self.settle().await;
        emit(ExecutionEvent::Finished {
            outcome,
            elapsed_ms: started.elapsed().as_millis() as u64,
            database: self.client.database().to_string(),
            open_transactions: settled.open_transactions,
        });
        if settled.lost {
            emit(ExecutionEvent::SessionClosed {
                reason: SESSION_LOST.into(),
            });
        }
        outcome
    }

    /// Severity 11+ arrives as an error; these are PRINT and RAISERROR <= 10.
    fn drain_messages(&mut self, emit: &mut impl FnMut(ExecutionEvent)) {
        for info in self.client.take_info_messages() {
            emit(message(&info.message, false));
        }
    }

    /// Where an Execution left the Session: its open transactions, and
    /// whether it is still there at all.
    pub async fn settle(&mut self) -> Settled {
        match self.open_transactions().await {
            Ok(open_transactions) => Settled {
                open_transactions,
                lost: false,
            },
            // The Server rolls back what a lost connection left open.
            Err(_) if self.is_lost().await => Settled {
                open_transactions: 0,
                lost: true,
            },
            Err(_) => Settled {
                open_transactions: i64::from(self.client.has_active_transaction()),
                lost: false,
            },
        }
    }

    /// The Session's open transactions. A script may leave SET NOEXEC,
    /// PARSEONLY, FMTONLY or a SHOWPLAN on: the Server then answers without
    /// running the SELECT, which says nothing about them. Count one then if
    /// the driver, which the Server tells of every BEGIN, COMMIT and
    /// ROLLBACK, knows of any.
    pub async fn open_transactions(&mut self) -> crate::Result<i64> {
        let counted = self.count_transactions().await?;
        Ok(counted.unwrap_or_else(|| i64::from(self.client.has_active_transaction())))
    }

    async fn count_transactions(&mut self) -> crate::Result<Option<i64>> {
        let rows = self.query("SELECT @@TRANCOUNT").await?;
        Ok(rows.first().and_then(|row| int(row, 0).ok()))
    }

    /// Whether the connection is gone for good. The driver reconnects an idle
    /// Session by itself unless that would lose something (an open
    /// transaction, a temporary table), and says so at each request; a Server
    /// that is only unreachable for now gives another error.
    pub async fn is_lost(&mut self) -> bool {
        // The first request may only discover the broken connection.
        for _ in 0..2 {
            let probe = self.client.execute("SELECT 1".to_string(), ()).await;
            if !matches!(
                probe,
                Err(DriverError::ConnectionClosed(_) | DriverError::SessionNotRecoverable(_))
            ) {
                let _ = self.client.close_query().await;
                return false;
            }
        }
        true
    }

    /// Commits or rolls back every open transaction of this Session, nested
    /// ones included, and returns how many remain (0 unless the Server
    /// refused).
    pub async fn end_transactions(&mut self, commit: bool) -> crate::Result<i64> {
        let end = if commit {
            "WHILE @@TRANCOUNT > 0 COMMIT TRANSACTION;"
        } else {
            "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;"
        };
        self.query(end).await?;
        if let Some(remaining) = self.count_transactions().await? {
            return Ok(remaining);
        }
        if self.client.has_active_transaction() {
            // The Session does not run statements (see `open_transactions`),
            // so nothing was ended: the user asked for it, so turn that off.
            for setting in NOT_EXECUTING {
                let _ = self.query(&format!("SET {setting} OFF")).await;
            }
            self.query(end).await?;
        }
        self.open_transactions().await
    }

    /// Makes `database` the current database of this Session.
    pub async fn use_database(&mut self, database: &str) -> crate::Result<()> {
        self.query(&format!("USE {}", crate::catalog::quote_name(database)))
            .await
            .map(|_| ())
    }

    pub fn database(&self) -> &str {
        self.client.database()
    }
}

/// A Showplan result set: the single XML column that SET SHOWPLAN_XML and
/// SET STATISTICS XML return. A user column merely named "Showplan…" is data.
fn is_plan_result<'a>(mut names: impl Iterator<Item = &'a str>) -> bool {
    matches!(
        (names.next(), names.next()),
        (Some(name), None) if name.starts_with("Microsoft SQL Server") && name.ends_with("XML Showplan")
    )
}

fn message(text: &str, is_error: bool) -> ExecutionEvent {
    ExecutionEvent::Message {
        text: text.to_string(),
        is_error,
        header: None,
        line: None,
    }
}

/// How the grid sorts and aligns a column of this type.
fn column_kind(data_type: mssql_tds::datatypes::sqldatatypes::TdsDataType) -> ColumnKind {
    use mssql_tds::datatypes::sqldatatypes::TdsDataType as T;
    match data_type {
        T::Int1
        | T::Int2
        | T::Int4
        | T::Int8
        | T::IntN
        | T::Bit
        | T::BitN
        | T::Decimal
        | T::DecimalN
        | T::Numeric
        | T::NumericN
        | T::Flt4
        | T::Flt8
        | T::FltN
        | T::Money
        | T::Money4
        | T::MoneyN => ColumnKind::Number,
        T::DateN
        | T::TimeN
        | T::DateTime2N
        | T::DateTimeOffsetN
        | T::DateTim4
        | T::DateTime
        | T::DateTimeN => ColumnKind::Date,
        T::Binary | T::VarBinary | T::BigBinary | T::BigVarBinary | T::Image => ColumnKind::Binary,
        _ => ColumnKind::Text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_showplan_xml_column_is_a_plan() {
        assert!(is_plan_result(
            ["Microsoft SQL Server 2005 XML Showplan"].into_iter()
        ));
        assert!(!is_plan_result(["ShowplanFlag", "Id"].into_iter()));
        assert!(!is_plan_result(["Showplan"].into_iter()));
        assert!(!is_plan_result(
            ["Microsoft SQL Server 2005 XML Showplan", "Other"].into_iter()
        ));
        assert!(!is_plan_result(std::iter::empty()));
    }
}
