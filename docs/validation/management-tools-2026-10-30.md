# Verification — 2026-10-30

A record of that day, kept as written. For the SQL Server versions tested since,
see [Compatibility verification](../compatibility.md).

The TypeScript check, the production build, 96 frontend unit tests, eight browser
tests, the 84 tests of the Rust workspace suite, the 28 SQL integration tests and
the Microsoft helper's nine self-tests pass. The SQL integration tests run against
the SQL Server 2022 container from [`docker-compose.yml`](../../docker-compose.yml), started with
`MSSQL_AGENT_ENABLED=true` for the Agent checks.

On 2026-10-28, on that container, the SQL the management tools generate was
executed for real: table and foreign-key designers, backup/restore chains with
STOPAT and MOVE, maintenance jobs run through SQL Server Agent, Query Store
forcing, Extended Events, logins/users/roles/permissions, SQL Server Audit, TDE
and every read the tools issue. The helper's SMO scripting, DacFx extract/publish/bacpac, CSV/Excel/
ODBC import and export round trips, Microsoft Query and cancellation were run
the same way. The desktop app was also driven by hand against that server.

Not covered: Windows and Entra authentication, Azure SQL, SQL Server versions
other than 2022, URL backups, and Always Encrypted operations that create
certificates in the Windows store. SQL Tools Service needs the component
installed by `.\scripts\install-sqltools.ps1`. Published Microsoft binaries and
SDK installations are local build artifacts and are intentionally not tracked in Git.
