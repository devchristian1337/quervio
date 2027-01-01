# Compatibility verification

A successful build and the browser tests with `?mock` do not certify operations on
SQL Server. Always record the actual server version, client system, authentication
and features tested.

## Automatic checks

The [Checks](../.github/workflows/ci.yml) workflow starts on pushes to `main`, pull
requests and manual runs (the only way for a branch without a pull request). It runs:

- Windows x64 and Linux x64: frontend tests, frontend build, Rust tests, build of
  the desktop executable, browser tests with mocks and the Microsoft bridge self-test.
- SQL Server Developer 2019, 2022 and 2025 in separate Linux x64 containers:
  SQL authentication, actual version, and the driver, catalog, execution and
  management tests of the Rust core. Then the published Linux bridge extracts,
  previews and publishes a `.dacpac`, and exports and imports a `.bacpac`, with
  the data compared, spatial and `hierarchyid` columns included.
- SQL Server 2022 Developer with Agent, installed on a disposable Windows machine:
  Windows authentication in the same core suites, in the `.dacpac` and `.bacpac`
  tools of the Windows bridge, and in the real desktop app, which connects, browses,
  queries, cancels, commits and rolls back, and creates, runs and deletes an Agent job.
- Linux x64: the lists and texts in `licenses/` match what the builds contain.

Packaging and the native Linux x64/ARM64 tests remain in the manual
[Linux packages](../.github/workflows/linux.yml) workflow. `Checks` publishes
neither packages nor releases. The package workflows inspect every finished package
with `scripts/check-packages.mjs`: no component that may not be distributed, only
reviewed NuGet versions, and every license text. The browser tests use the Chrome or Edge already
installed, in CI as well as locally, or the browser given by `QUERVIO_BROWSER`.
Locally three files run at a time; in CI one, in two separate jobs per system,
because on GitHub's runners three were as fast as one and less stable. Both
workflows keep only the compiled Rust dependencies in the GitHub cache: Quervio's
own code is always recompiled.

## Repeating the SQL tests locally

You need Node 24+, Rust and Docker with the Linux engine running and `docker` in
the PATH. Each command creates a container with a unique name, a random port on
`127.0.0.1` and a temporary password, runs the suites and removes only the container
it created. It does not read the saved connections, and it overrides in the process
the three `QUERVIO_TEST_*` parameters that could otherwise come from the `.env`
file. It does not use the existing container of `docker-compose.yml`.
The Windows test on detecting a missing local instance is excluded: it
intentionally contacts `localhost` and not the configured dedicated server.

Run one version at a time:

```powershell
node scripts/test-sql-compatibility.mjs --version 2019
```

```powershell
node scripts/test-sql-compatibility.mjs --version 2022
```

```powershell
node scripts/test-sql-compatibility.mjs --version 2025
```

Add `--bridge` and the path of a published Microsoft bridge to also test the
`.dacpac` and `.bacpac` tools.

The reports are written to `target/sql-compatibility/<version>-<timestamp>/`:

- `server.json`: version, update level, edition, engine type, observed
  authentication and client platform.
- `run.json`: overall result, times, requested image, actual image ID and the
  result of the server check, if it ran.

A successful `server.json` is not enough: the whole run must end with exit code
zero and `run.json` must report `passed`. In CI the reports are the artifacts
`sql-compatibility-2019`, `sql-compatibility-2022` and `sql-compatibility-2025`.
The `*-latest` tags verify the current updates; the image ID in the report
identifies the bytes actually tested. Do not include passwords, tokens or `.env`
files in the reports.

## Evidence matrix

Configuring an automatic row is not the same as passing it. For new rows, record
the link to the first successful CI run or keep the corresponding `run.json`. The
[historical evidence of 2026-10-30](validation/management-tools-2026-10-30.md)
remains valid only for the environments and features specified there.

The README lists the tested versions and the environments still to be verified
from this table: update it together with the matrix.

| Server and authentication | Procedure | Available evidence |
| --- | --- | --- |
| SQL Server 2022, SQL authentication | SQL suite and operational tests listed in the [record](validation/management-tools-2026-10-30.md) | Historical tests documented on 2026-10-30; no new run implied |
| SQL Server 2019, SQL authentication | Isolated runner and dedicated CI job | 2026-11-06: 28 tests passed, version 15.0.4500.2, Windows x64 client; [report](validation/sql-server-2019-2026-11-06.json) |
| SQL Server 2022, SQL authentication, new matrix | Isolated runner and dedicated CI job | 2026-11-06: 28 tests passed, version 16.0.4305.5, Windows x64 client; [report](validation/sql-server-2022-2026-11-06.json) |
| SQL Server 2025, SQL authentication | Isolated runner and dedicated CI job | 2026-11-06: 28 tests passed, version 17.0.5035.5, Windows x64 client; [report](validation/sql-server-2025-2026-11-06.json) |
| SQL Server 2019, 2022 and 2025, SQL authentication, with the bridge's `.dacpac` and `.bacpac` tools | Dedicated CI jobs | 2027-01-01: passed on 15.0.4520.7, 16.0.4335.5 and 17.0.5075.4, Linux x64 client, DacFx 170.2.70 without Microsoft.SqlServer.Types; [run](https://github.com/devchristian1337/quervio/actions/runs/53068014449) |
| SQL Server 2012/2014/2016/2017 | Dedicated environment and the manual procedure below | To be verified |
| SQL Server 2022 on Windows, Windows authentication (NTLM), same computer | Dedicated CI job, with a new database and a new Agent job | 2027-01-01: passed on 16.0.1000.6, Windows x64 client: 28 core tests, `.dacpac` and `.bacpac` with the Windows bridge, 7 desktop tests; [run](https://github.com/devchristian1337/quervio/actions/runs/53070875481). The code under test was 0.1.51 |
| SQL Server on Windows, Windows authentication in a domain (Kerberos, another computer) | Windows client and dedicated instance in the test domain | To be verified |
| Azure SQL Database, SQL/Entra | Dedicated Azure database and test identity | To be verified |
| Azure SQL Managed Instance, SQL/Entra | Dedicated Azure instance and test identity | To be verified |

The automatic matrix covers the Rust core from a Linux client. It does not certify
interactive Entra login, the other bridge tools against those servers, the native
desktop interface, operations with Windows certificates or the administrative functions
the suites do not exercise. Do not run the suites that create/delete databases on
Azure SQL Database or on shared environments.

The three tests of 2026-11-06 were run locally with Quervio 0.1.34 from Windows x64
against Linux x64 containers, using the same procedure configured in CI. For each
version, 6 catalog tests, 1 version and authentication check, 7 driver tests,
11 execution tests and 3 management tests passed. The containers were removed at
the end.

## Linux packages on Wayland

Verified on 31 December 2026, x64 only, in a GNOME Shell 46.0 session (mutter
46.2) on Ubuntu 24.04.5. The session was a real Wayland compositor with a virtual
display, software rendering and virtual mouse and keyboard. It had an empty
profile, a temporary keyring and a disposable SQL Server 2022 container
(16.0.4335.5, SQL authentication).

Two builds were tested: the published 0.1.49 packages, and local packages of the
same version with the fixes below. The published packages do not have the fixes;
release 0.1.50 is the first with them.
The local ones were built on Ubuntu 24.04, not on the workflow's Ubuntu 22.04; the
Flatpak used the GNOME 50 runtime.

| Check | Published 0.1.49 | Local build with the fixes |
| --- | --- | --- |
| Startup as a native Wayland window, maximized | Passed: AppImage and Flatpak | Passed: AppImage and Flatpak |
| Rendering, query and results grid | Passed: AppImage and Flatpak | Passed: AppImage and Flatpak |
| Scaling | AppImage: 125%, 200% drawn correctly | 150%, 200% on 2560×1600, and clicks reach the right cell: AppImage and Flatpak |
| Editor Ctrl+C and Ctrl+V, with Unicode text | AppImage: passed | Passed: AppImage and Flatpak |
| Copy from the results grid, editor menu Copy and Paste | **Failed** in the Flatpak, with and without XWayland, and in the AppImage without XWayland; passed in the AppImage with XWayland | Passed: AppImage and Flatpak |
| Save dialog | **Failed** in the AppImage: it started in the package's own read-only folder | Passed: AppImage; Flatpak inside and outside the home folder |
| Open dialog | AppImage: passed | Flatpak: passed |
| Reordering Maintenance tasks by dragging | **Failed** in the AppImage; not tried in the Flatpak | Passed: AppImage and Flatpak |
| Password in GNOME Keyring, read back after an app and session restart | AppImage: passed, and no plain text in the profile | Passed: AppImage and Flatpak |

Reordering those tasks is the app's only drag and drop feature.

The automatic native test also passed for the local AppImage and Flatpak, on Xvfb
and on Wayland without XWayland ([how to run it](linux.md#verification)).

Not tested: a physical screen, GPU rendering, several monitors, KDE Plasma, Sway
and other desktops, KWallet, input methods, ARM64, DEB and RPM.

## Procedure for Windows Authentication, Entra and additional environments

Use an empty application profile and a dedicated SQL environment, with test data.
For Entra use the interactive flow provided by the app and the permissions of the
test database; do not pass tokens on the command line or in SQL scripts.

1. Create a saved connection with the Test environment and the authentication to
   verify. Record the Quervio version, and the client's system and architecture.
2. Open a query tab and run this read, keeping the result:

   ```sql
   SELECT CONVERT(nvarchar(128), SERVERPROPERTY('ProductVersion')) AS product_version,
          CONVERT(nvarchar(128), SERVERPROPERTY('Edition')) AS edition,
          SERVERPROPERTY('EngineEdition') AS engine_edition,
          CONVERT(nvarchar(128), CONNECTIONPROPERTY('auth_scheme')) AS auth_scheme,
          DB_NAME() AS database_name, @@SPID AS session_id;
   ```

3. Open a second query tab on the same saved connection. Repeat the read and
   verify that `session_id` is different.
4. In the first tab, create a temporary table:

   ```sql
   CREATE TABLE #QuervioCompatibility (id int NOT NULL);
   INSERT INTO #QuervioCompatibility VALUES (1);
   ```

5. In a later execution of the same tab, verify persistence and rollback:

   ```sql
   BEGIN TRANSACTION;
   INSERT INTO #QuervioCompatibility VALUES (2);
   ROLLBACK TRANSACTION;
   SELECT COUNT(*) AS expected_one FROM #QuervioCompatibility;
   ```

6. In the second tab, verify the isolation of the temporary table:

   ```sql
   SELECT OBJECT_ID('tempdb..#QuervioCompatibility') AS expected_null;
   ```

7. In the first tab, run this and cancel it after it starts:

   ```sql
   WAITFOR DELAY '00:00:20';
   ```

8. In the same tab, run `SELECT @@SPID;` again and verify that the Session is still
   usable and keeps the same identifier.
9. Save the test text, restart the app and verify that the tabs are restored and
   that authentication happens again. The SQL Sessions are recreated: transactions
   and temporary tables are not restored.

Note the result and message of every error, distinguishing missing permissions,
features not available on the server and client regressions. Mark a row as verified
only for the operations actually completed; backup, restore, Agent and encryption
require further dedicated tests.
