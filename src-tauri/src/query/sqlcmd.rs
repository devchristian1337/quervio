//! Running a reviewed SQLCMD script, step by step, on a Query Tab's Session.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::ops::ControlFlow;
use std::process::Stdio;
use std::time::Duration;

use quervio_core::connection::Authentication;
use quervio_core::execution::{CancelToken, ExecutionEvent, Outcome};
use quervio_core::results::{Headers, SharedResults};
use quervio_core::session::Session;
use quervio_core::sqlcmd::{SourceLine, Step};
use tokio::sync::mpsc::UnboundedSender;

use super::{ExecuteOptions, QueryState, SessionTarget};
use crate::explorer::{CommandResult, ExplorerState, message};

/// Whether the script goes on after a step.
type Flow = ControlFlow<()>;
const GO_ON: Flow = ControlFlow::Continue(());
const STOP: Flow = ControlFlow::Break(());

/// The files of `:out` and `:error`; none writes only to the Messages.
#[derive(Default)]
struct Redirects {
    output: Option<BufWriter<File>>,
    errors: Option<BufWriter<File>>,
}

impl Redirects {
    /// Sends output (or errors) to `path` from here on.
    fn redirect(&mut self, path: &str, error: bool) -> CommandResult<()> {
        let to_messages = ["stdout", "stderr"]
            .iter()
            .any(|name| path.eq_ignore_ascii_case(name));
        let writer = if to_messages {
            None
        } else {
            Some(BufWriter::new(File::create(path).map_err(message)?))
        };
        let current = if error {
            &mut self.errors
        } else {
            &mut self.output
        };
        if let Some(mut previous) = std::mem::replace(current, writer) {
            previous.flush().map_err(message)?;
        }
        Ok(())
    }

    /// Errors go to the output file unless they have one of their own.
    fn write(&mut self, text: &str, is_error: bool) -> std::io::Result<()> {
        let errors = if is_error { self.errors.as_mut() } else { None };
        match errors.or(self.output.as_mut()) {
            Some(writer) => writeln!(writer, "{text}"),
            None => Ok(()),
        }
    }

    fn flush(&mut self) -> CommandResult<()> {
        for writer in [&mut self.output, &mut self.errors].into_iter().flatten() {
            writer.flush().map_err(message)?;
        }
        Ok(())
    }
}

pub(super) struct SqlcmdRun<'a> {
    explorer: &'a ExplorerState,
    state: &'a QueryState,
    tab_id: &'a str,
    options: &'a ExecuteOptions,
    cancel: &'a CancelToken,
    results: &'a SharedResults,
    session: &'a mut Session,
    events: UnboundedSender<ExecutionEvent>,
    redirects: Redirects,
    exit_on_error: bool,
    /// The connection to the Server is gone.
    lost: bool,
    outcome: Outcome,
}

impl<'a> SqlcmdRun<'a> {
    pub(super) fn new(
        explorer: &'a ExplorerState,
        run: &'a super::Run<'_>,
        session: &'a mut Session,
        options: &'a ExecuteOptions,
        events: UnboundedSender<ExecutionEvent>,
    ) -> Self {
        Self {
            explorer,
            state: run.registration.state,
            tab_id: &run.registration.tab_id,
            options,
            cancel: &run.registration.cancel,
            results: &run.results,
            session,
            events,
            redirects: Redirects::default(),
            exit_on_error: false,
            lost: false,
            outcome: Outcome::Succeeded,
        }
    }

    /// Runs the steps in order. What stops them is told in the Messages.
    pub(super) async fn run(mut self, steps: Vec<Step>) -> Outcome {
        if let Err(error) = self.run_steps(steps).await {
            self.outcome = Outcome::Failed;
            self.tell(error, true);
        }
        self.outcome
    }

    async fn run_steps(&mut self, steps: Vec<Step>) -> CommandResult<()> {
        for step in steps {
            if self.cancel.is_cancelled() {
                self.outcome = Outcome::Cancelled;
                break;
            }
            let flow = match step {
                Step::Sql { sql, lines, repeat } => self.run_sql(&sql, &lines, repeat).await?,
                Step::Shell(command) => self.run_shell(&command).await?,
                Step::Connect {
                    server,
                    user,
                    password,
                    timeout,
                } => self.connect(server, user, password, timeout).await?,
                Step::Output { path, error } => {
                    self.redirects.redirect(&path, error)?;
                    GO_ON
                }
                Step::OnError { exit } => {
                    self.exit_on_error = exit;
                    GO_ON
                }
                Step::Exit(sql) => {
                    self.run_exit(&sql).await?;
                    STOP
                }
                Step::Quit => STOP,
            };
            if flow.is_break() {
                break;
            }
        }
        self.redirects.flush()
    }

    async fn run_sql(
        &mut self,
        sql: &str,
        lines: &[SourceLine],
        repeat: u32,
    ) -> CommandResult<Flow> {
        for _ in 0..repeat {
            let mut write_error = None;
            let Self {
                session,
                redirects,
                events,
                results,
                lost,
                ..
            } = self;
            let outcome = session
                .execute_append(
                    sql,
                    0,
                    self.cancel,
                    results,
                    self.options.limits(),
                    |mut event| {
                        let written = match &mut event {
                            ExecutionEvent::Finished { .. } => return,
                            // Told once, after the final Finished.
                            ExecutionEvent::SessionClosed { .. } => {
                                *lost = true;
                                return;
                            }
                            ExecutionEvent::Message {
                                text,
                                is_error,
                                header,
                                line,
                            } => {
                                place_in_source(header, line, lines);
                                redirects.write(text, *is_error)
                            }
                            ExecutionEvent::ResultSetFinished { index, .. } => {
                                write_result_set(redirects, results, *index)
                            }
                            _ => Ok(()),
                        };
                        if let Err(error) = written {
                            write_error = Some(message(error));
                        }
                        let _ = events.send(event);
                    },
                )
                .await;
            if let Some(error) = write_error {
                return Err(error);
            }
            match outcome {
                Outcome::Succeeded => {}
                Outcome::Cancelled => {
                    self.outcome = outcome;
                    return Ok(STOP);
                }
                Outcome::Failed => {
                    self.outcome = outcome;
                    if self.exit_on_error || self.lost {
                        return Ok(STOP);
                    }
                }
            }
        }
        Ok(GO_ON)
    }

    /// `:exit(query)`: the query runs, and nothing after it.
    async fn run_exit(&mut self, sql: &str) -> CommandResult<()> {
        if sql.trim().is_empty() {
            return Ok(());
        }
        let mut write_error = None;
        let Self {
            session,
            redirects,
            events,
            ..
        } = self;
        let exited = session
            .command_controlled(sql, self.cancel, |text| {
                if let Err(error) = redirects.write(&text, false) {
                    write_error = Some(message(error));
                }
                let _ = events.send(super::sqlcmd_message(text, false));
            })
            .await;
        if let Some(error) = write_error {
            return Err(error);
        }
        match exited {
            Ok(()) => Ok(()),
            Err(_) if self.cancel.is_cancelled() => {
                self.report_cancelled();
                Ok(())
            }
            Err(error) => Err(message(error)),
        }
    }

    async fn run_shell(&mut self, command: &str) -> CommandResult<Flow> {
        let mut process = crate::platform::local_shell(command);
        process
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let child = process.spawn().map_err(message)?;
        let pid = child.id();
        let _registration = pid.map(crate::processes::Registration::new);
        // Kept until the whole tree is stopped: dropping it kills only the shell.
        let output = child.wait_with_output();
        tokio::pin!(output);
        let output = tokio::select! {
            output = &mut output => output.map_err(message)?,
            () = cancelled(self.cancel) => {
                if let Some(pid) = pid {
                    crate::processes::terminate_tree(pid).await;
                }
                self.report_cancelled();
                return Ok(STOP);
            }
        };
        for (bytes, is_error) in [(&output.stdout, false), (&output.stderr, true)] {
            if !bytes.is_empty() {
                let text = String::from_utf8_lossy(bytes).into_owned();
                self.redirects.write(&text, is_error).map_err(message)?;
                self.tell(text, is_error);
            }
        }
        if !output.status.success() {
            self.outcome = Outcome::Failed;
            if self.exit_on_error {
                return Ok(STOP);
            }
        }
        Ok(GO_ON)
    }

    /// `:connect`: the tab's Session moves to another server.
    async fn connect(
        &mut self,
        server: String,
        user: Option<String>,
        password: Option<String>,
        timeout: Option<u32>,
    ) -> CommandResult<Flow> {
        // A target switch closes the old connection, exactly as :connect specifies.
        if self.session.open_transactions().await.map_err(message)? != 0 {
            return Err("End the open transaction before SQLCMD :connect changes servers.".into());
        }
        let mut connection = self.explorer.connection_from_server(&server)?;
        let known_target = connection.server.eq_ignore_ascii_case(&server);
        connection.server = server;
        let (authentication, password) = match user {
            Some(user_name) => (Authentication::Sql { user_name }, password),
            None => (Authentication::Windows, None),
        };
        connection.authentication = authentication;
        let revision = self.state.revision(self.tab_id);
        let target = SessionTarget::new(connection.clone(), password.clone());
        let opening =
            Session::open_with_timeout(&connection, password, "Quervio - SQLCMD", timeout);
        let mut next = tokio::select! {
            next = opening => next.map_err(message)?,
            () = cancelled(self.cancel) => {
                self.report_cancelled();
                return Ok(STOP);
            }
        };
        // Everything that can fail comes before the switch: the tab is on one
        // server or the other, never on the new one under the old one's name
        // and Environment.
        let info = match next.server_info().await {
            Ok(info) => info,
            Err(error) => {
                let _ = next.close().await;
                return Err(message(error));
            }
        };
        if !self
            .state
            .switch_target(self.tab_id, revision, target, Some(connection.environment))
            .await
        {
            let _ = next.close().await;
            self.outcome = Outcome::Cancelled;
            return Ok(STOP);
        }
        *self.session = next;
        let _ = self.events.send(ExecutionEvent::SessionChanged {
            server: info,
            connection_id: known_target.then(|| connection.id.clone()),
            connection_name: connection.display_name().to_string(),
        });
        self.tell(
            "SQLCMD changed the server for this Query Tab.".into(),
            false,
        );
        Ok(GO_ON)
    }

    fn report_cancelled(&mut self) {
        self.outcome = Outcome::Cancelled;
        self.tell(
            self.cancel.cancellation_message().into(),
            self.cancel.is_timed_out(),
        );
    }

    /// A Message of the script itself, not of the Server.
    fn tell(&self, text: String, is_error: bool) {
        // The tab may have been closed meanwhile; nobody to tell then.
        let _ = self.events.send(super::sqlcmd_message(text, is_error));
    }
}

/// Returns once `cancel` is cancelled.
async fn cancelled(cancel: &CancelToken) {
    while !cancel.is_cancelled() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Counts a Message's line in the editor or, for a `:r` include, in that file,
/// where the editor has no line to go to.
fn place_in_source(header: &mut Option<String>, line: &mut Option<u32>, lines: &[SourceLine]) {
    let Some(source) = line
        .and_then(|line| line.checked_sub(1))
        .and_then(|line| lines.get(line as usize))
    else {
        return;
    };
    *header = Some(super::sqlcmd_header(header.as_deref(), source));
    *line = Some(if source.file.is_some() {
        0
    } else {
        source.line
    });
}

/// A finished Result Set in the `:out` file, as a copy with headers.
fn write_result_set(
    redirects: &mut Redirects,
    results: &SharedResults,
    index: usize,
) -> std::io::Result<()> {
    if redirects.output.is_none() {
        return Ok(());
    }
    let Some(set) = results.get(index) else {
        return Ok(());
    };
    let text = {
        let set = set.read().expect("lock poisoned");
        set.copy_text(
            0..set.row_count(),
            0..set.columns().len(),
            Headers::Included,
        )
    };
    redirects.write(&text, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_point_at_the_editor_or_the_included_file() {
        let lines = [
            SourceLine {
                file: None,
                line: 7,
            },
            SourceLine {
                file: Some("part.sql".into()),
                line: 2,
            },
        ];
        let place = |line| {
            let (mut header, mut line) = (Some("Msg 208, Line 1".to_string()), line);
            place_in_source(&mut header, &mut line, &lines);
            (header.unwrap(), line)
        };
        assert_eq!(place(Some(1)), ("Msg 208, Line 7".into(), Some(7)));
        assert_eq!(
            place(Some(2)),
            ("Msg 208, Line 2 of part.sql".into(), Some(0))
        );
        // A line the script does not have, and a Message without one.
        for line in [Some(0), Some(3), None] {
            assert_eq!(place(line), ("Msg 208, Line 1".into(), line));
        }
    }

    #[test]
    fn errors_follow_the_output_until_they_have_a_file() {
        let dir = std::env::temp_dir().join(format!("quervio-sqlcmd-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (out, err) = (dir.join("out.txt"), dir.join("err.txt"));
        let mut redirects = Redirects::default();
        redirects.write("before any file", true).unwrap();
        redirects.redirect(out.to_str().unwrap(), false).unwrap();
        redirects.write("row", false).unwrap();
        redirects.write("error in out", true).unwrap();
        redirects.redirect(err.to_str().unwrap(), true).unwrap();
        redirects.write("error apart", true).unwrap();
        // Leaving a file writes what it still held.
        redirects.redirect("STDOUT", false).unwrap();
        redirects.write("only in the Messages", false).unwrap();
        assert_eq!(
            std::fs::read_to_string(&out).unwrap(),
            "row\nerror in out\n"
        );
        redirects.flush().unwrap();
        assert_eq!(std::fs::read_to_string(&err).unwrap(), "error apart\n");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
