# How Quervio works

What the app does in detail: query tabs and Sessions, recovery, the management
tools and the Microsoft components. The [README](../README.md) is the short
version; states and transitions are in [state-machines.md](state-machines.md).

## Query tabs and Sessions

Query tabs keep the display name and authenticated login of their actual Session.
Editing or deleting a Saved Connection leaves existing Sessions and their display
context unchanged. The database picker reads the tab's original destination over
a separate metadata connection, keeping SQL password context only in Rust memory
until the tab closes. It does not run discovery queries on the query Session.
Closing a tab while it connects also closes any Session that finishes opening
after the tab has gone; an automatic Execution is skipped in that case.

Closing a tab while it executes cancels the Execution, waits up to ten seconds for
it to stop, and then asks about any transaction it left open. Closing Quervio asks
first when queries are still running. When the connection is lost together with an
open transaction or a temporary table, the tab becomes disconnected: its SQL and
results stay, and **Reconnect** in the query toolbar opens a new Session on its
Saved Connection without running anything. Execute waits for a database
chosen just before, and does not run the script if that switch fails.

## Query tab recovery

Saving a `.sql` file writes the text captured when Save was requested. The
editor stays usable: changes made while saving remain marked as unsaved. Save
requests for a tab run in order, including Save As. Closing a tab after choosing Save
keeps it open if more edits were made during the save or transaction prompt.

Open query tabs, including unsaved SQL, are saved after a 500 ms editing pause
and before closing or restarting. Saves run in order. The app data directory
holds the current `tabs.json` and the previous distinct valid `tabs.json.bak`;
both are written through flushed temporary files. A damaged or missing current
snapshot falls back to the backup, with a notification that recent edits may
be missing. A removed Saved Connection keeps its SQL in a disconnected tab.

Save failures show a warning with Retry. Closing or updating after a failed save
requires choosing whether to keep working or continue without recovery. If
neither snapshot can be restored, the recovery files are preserved and new
snapshots are not written until recovery succeeds; save new SQL explicitly to
files. Recovery restores editor text and tab options, not running SQL sessions,
open transactions, temporary tables or query results. Edits made just before an
abrupt process termination can still be newer than the last completed save.

## Connection dialog

Connection tests belong to the dialog values and opening that requested them.
Changing the fields clears the result; late responses from previous tests or a
closed dialog cannot replace the current result.

## Command search

**Search commands** in the top bar (Ctrl+Shift+P, configurable in Settings →
Shortcuts) searches quick actions, management tools, open tabs and saved
connections. Use the arrow keys and Enter to select, or Esc to return to the
previous control. Choosing a saved connection opens a new query on it.

## First launch

On first launch, a short spotlight tour introduces connections, Object Explorer,
query tabs, command search, Tools and Settings. Navigate with Next/Back or the
arrow keys; Esc or Close ends it. Finishing or dismissing the tour records a local
`quervio.tour.seen` flag in the app's WebView storage so it stays closed on later
launches. It follows the selected theme and reduced-motion preference, keeps
keyboard focus inside the tour and blocks workspace shortcuts while open.

## Keyboard

On Windows, WebView2's browser shortcuts (page search, reload, print, zoom and
DevTools) are disabled. Quervio commands, Monaco editing shortcuts and ordinary
text editing keep their own keyboard handling.

## Management workbench

The **Tools** menu opens independent tabs for Activity Monitor, execution plans,
Query Store, Extended Events/Profiler, table/view designers, relationship diagrams,
backup/restore, SQL Server Agent, visual maintenance flows, transfers, security,
auditing and encryption. Object Explorer also links these tools to their server
or database. Query tabs keep their dedicated Rust sessions.

- The query toolbar selects estimated/actual plans and SQLCMD mode. Plans support
  `.sqlplan` files, operator properties, warnings, estimated/actual rows and zoom.
- IntelliSense uses SQL Tools Service, once you download it, with catalog completion
  and snippets as a fallback. Templates can be edited, imported and exported. Metadata is invalidated
  after schema operations and Object Explorer refreshes.
- SQLCMD expands variables/includes before confirmation and retains source file
  and line information. Reading include files requires separate consent before
  any path is resolved or opened, including network paths, mapped drives, links
  and nested includes. The final review includes local commands, output paths
  and server switches. Local commands require that explicit confirmation.
  Destructive Statements of the expanded script need the same confirmation as
  in a normal query on Production, and after any `:connect`, which may reach
  another server. A declined review discards its preview. Variable names ignore
  case, as in sqlcmd.
- Administrative SQL previews are tied to the opened destination session, expire
  after five minutes and can be used once. Microsoft operations also validate the
  destination and approved arguments. Long operations can be cancelled.
- Maintenance flows generate SQL Server Agent jobs, including schedules and
  success/failure routing. They run with Quervio closed. They are Quervio flows,
  not SSIS Maintenance Plans.
- CSV/Excel export is available from the results grid and the transfer wizard.
- In a focused results grid, Ctrl+F opens Find in Results. Enter and Shift+Enter
  find the next or previous match in the retained result, without running SQL again.
- Right-click a result column header to freeze it and the columns to its left.
  Unfreeze Columns restores normal horizontal scrolling.
  Copy, Copy with Headers and Copy as Markdown include only the selected rows
  or columns, including separate Ctrl+click selections, in their displayed order.
  Copy all as Markdown and file exports use the whole Result set.
  Large exports stream on the backend. Truncated cell values cannot be exported
  as complete data. Both Excel exports freeze and filter the header, alternate
  row shading and size columns to fit (12–60 characters, wrapping long text).
  The grid measures the whole result in Rust. The transfer wizard samples up
  to 512 rows within a bounded memory budget while streaming from SQL Server.
  SQL numbers and dates use native Excel formats when safe. Text identifiers,
  formula-like text, numbers beyond 15 digits or decimal places, dates before
  1900, offsets and sub-millisecond timestamps remain literal text to preserve
  precision. The grid writes the workbook without the Microsoft bridge.
  Exports from the grid and from the transfer wizard write each SQL value with
  the text the grid shows. The Rust tests and the helper self-test check this on
  the same cases, in `crates/quervio-core/src/format/cases.json`.
  CSV rejects formula-like text in cells and column names (including formulas
  hidden behind leading whitespace), rather than changing exported values.
  Signed numeric literals remain supported. Use XLSX for formula-like text.
- Import supports CSV, Excel and installed 64-bit ODBC drivers, column mapping,
  source preview, conversion checks and one destination transaction. Quervio CSV
  exports use `\N` for NULL and escape leading backslashes; enable the corresponding
  import option when reading those exports.
- DacFx 170.2.70 handles `.dacpac`/`.bacpac`; SMO scripts structure/data and dependencies.
  DACPAC preview and publish hash and load the same immutable byte snapshot;
  publish rejects a snapshot that differs from the approved hash.
  SQL Server Audit, TDE and certificate-backed Always Encrypted have dedicated tools.
  Microsoft Entra interactive authentication is available for saved connections.

Server capabilities are detected per connection/database. Features depend on
server version, edition, platform and permissions; Query Store requires SQL Server
2016 or later. Monitoring is suspended for inactive tabs and hidden windows.
Server-side backup, `.xel` and audit paths are distinct from local import/export
paths. Azure SQL Database restore/retention use Azure Resource Manager and require
an Azure SQL resource ID and a suitably authorized Entra identity.

## Microsoft components

The core SQL editor remains Rust/TDS. Advanced Microsoft operations use an optional
local, self-contained .NET 10 helper. The Linux packages and the Windows installer
include it; to build it see [Microsoft bridge](../CONTRIBUTING.md#microsoft-bridge).
**Tools → Microsoft Components** can also select an existing published helper.
Credentials and Entra
tokens are passed over standard input, never process arguments. Entra token caching
uses the Windows-protected Azure Identity cache.

Some of its components are under Microsoft's own license terms. The first tool or
Microsoft Entra sign-in that needs the helper shows them, and the helper does not
start until you accept them. Everything else works without accepting. A later
version asks again only if the terms change.

SQL Tools Service is not in the packages, because it contains components that
Quervio may not distribute ([third-party notices](../THIRD_PARTY_NOTICES.md)). The
first time the editor could use it, Quervio offers the download, about 90 MB from
Microsoft's release on GitHub, at a fixed version and checked against its SHA-256
before extraction. It starts only if you choose it, there or in **Tools → Microsoft
Components**. Without it, the editor keeps catalog completion and snippets, and
loses semantic suggestions, hover, parameter help and error checking.

Migrating existing Always Encrypted columns additionally requires Microsoft's
`SqlServer` PowerShell module, version 22 or later. The helper reports the missing
dependency instead of attempting a server-side `ALTER COLUMN` that would not
perform client-side encryption. Certificate/PFX and TDE certificate backup paths
are explicit operations. Existing key protectors are retained during CMK rotation.

**Microsoft Query** is a separate, parameterized SqlClient tool for Always Encrypted
and Entra queries. Each invocation owns a short-lived session; any transaction
left open is rolled back on close. Ordinary query tabs retain their existing
persistent sessions, transactions and temporary tables.
