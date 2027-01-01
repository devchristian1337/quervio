# Quervio

An open-source SQL Server client for Linux and Windows, laid out like SSMS and built with Rust and Tauri. SSMS runs only on Windows; Quervio runs natively on Linux too.

**[Website](https://quervio.vercel.app/)** · [SSMS for Linux: what to use instead](https://quervio.vercel.app/ssms-alternative-linux) · [Changelog](https://quervio.vercel.app/changelog)

![Connecting to a server, writing a query with autocomplete, running it and opening its execution plan](docs/media/quervio-demo.gif)

## Download

| System | Packages |
| --- | --- |
| Linux x64 (Intel/AMD) | [Flatpak](https://github.com/devchristian1337/quervio/releases/latest/download/Quervio-linux-x64.flatpak) · [DEB](https://github.com/devchristian1337/quervio/releases/latest/download/Quervio-linux-x64.deb) · [RPM](https://github.com/devchristian1337/quervio/releases/latest/download/Quervio-linux-x64.rpm) · [AppImage](https://github.com/devchristian1337/quervio/releases/latest/download/Quervio-linux-x64.AppImage) |
| Linux ARM64 | [Flatpak](https://github.com/devchristian1337/quervio/releases/latest/download/Quervio-linux-arm64.flatpak) · [DEB](https://github.com/devchristian1337/quervio/releases/latest/download/Quervio-linux-arm64.deb) · [RPM](https://github.com/devchristian1337/quervio/releases/latest/download/Quervio-linux-arm64.rpm) · [AppImage](https://github.com/devchristian1337/quervio/releases/latest/download/Quervio-linux-arm64.AppImage) |
| Windows 11 x64 | [Installer](https://github.com/devchristian1337/quervio/releases/latest/download/Quervio.App-win-Setup.exe) (unsigned) · `winget install devchristian1337.Quervio` |

Not sure which Linux package to take? Use the Flatpak. It runs on its own runtime, downloaded from Flathub, not on your distribution's libraries:

```bash
flatpak install --user ./Quervio-linux-x64.flatpak
```

Checksums for the Linux packages are on the [release page](https://github.com/devchristian1337/quervio/releases/latest). More in the [Linux guide](docs/linux.md#installation).

## Features

- **Queries**: each tab has its own session, so transactions and temporary tables stay in it. Autocomplete (full IntelliSense after a [download from Microsoft](docs/features.md#microsoft-components) you choose), formatting, snippets, SQLCMD mode, and recovery of unsaved tabs.
- **Results**: sort, find, freeze columns, export to CSV, Excel and Markdown.
- **Execution plans**: estimated and actual, with operator properties. Opens and saves `.sqlplan` files.
- **Object Explorer**: browse databases, tables, views, procedures and functions, and script them.
- **Monitoring**: Activity Monitor, Query Store, Extended Events.
- **Administration**: SQL Server Agent jobs, backup and restore, logins and permissions, SQL Server Audit, TDE.
- **Design**: table and view designers, relationship diagrams.
- **Data transfer**: CSV, Excel and ODBC import, `.dacpac` and `.bacpac`.
- **Production check**: on connections marked Production, Quervio asks before `UPDATE` or `DELETE` without `WHERE`, `TRUNCATE`, `DROP` and `ALTER TABLE`.
- **Move from SSMS**: import registered servers from SSMS or from a `.regsrvr` file.

Passwords go to the desktop keyring on Linux and are encrypted with DPAPI on Windows. Quervio needs no account and has no usage tracking of its own; some Microsoft components can send diagnostic data ([privacy policy](PRIVACY.md)).

## Screenshots

The pictures use a made-up demo database.

| Query and results | Execution plan |
| --- | --- |
| [![A query with a join above a grid of 50 rows](docs/media/query-results.png)](docs/media/query-results.png) | [![An execution plan with the properties of an Index Seek](docs/media/execution-plan.png)](docs/media/execution-plan.png) |
| **Object Explorer** | **Activity Monitor** |
| [![A table's columns, keys and indexes beside its CREATE script](docs/media/object-explorer.png)](docs/media/object-explorer.png) | [![Server load charts above the list of sessions](docs/media/activity-monitor.png)](docs/media/activity-monitor.png) |

## Compared with SSMS and the VS Code extension

| | Quervio | SSMS | MSSQL extension for VS Code |
| --- | --- | --- | --- |
| Runs on | Linux, Windows 11 | [Windows only][ssms-windows] | [Windows, macOS, Linux][mssql] |
| Form | Desktop app | Desktop app | Extension inside VS Code |
| Execution plans | Yes | [Yes][ssms-plan] | [Yes][mssql] |
| Backup and restore | Yes | [Yes][ssms-backup] | [Yes][mssql] |
| Activity Monitor | Yes | [Yes][ssms-activity] | Not listed; has a [Query Profiler][mssql] |
| SQL Server Agent jobs | Yes | [Yes][ads] | [No, Microsoft points to SSMS][ads] |
| Schema compare | No | [Yes][compare] | [Yes][compare] |

SSMS remains the tool Microsoft recommends for [full administration][ads]. If you already work in VS Code and do not need Agent jobs, the extension may be enough. Checked against Microsoft's documentation on 31 December 2026.

For DBeaver and Jam SQL Studio too, see the [Azure Data Studio alternatives for Linux](https://quervio.vercel.app/azure-data-studio-alternative-linux).

[ssms-windows]: https://learn.microsoft.com/sql/linux/sql-server-linux-management-overview
[ssms-plan]: https://learn.microsoft.com/sql/relational-databases/performance/display-the-estimated-execution-plan
[ssms-backup]: https://learn.microsoft.com/sql/relational-databases/backup-restore/quickstart-backup-restore-database
[ssms-activity]: https://learn.microsoft.com/sql/relational-databases/performance-monitor/open-activity-monitor-sql-server-management-studio
[mssql]: https://learn.microsoft.com/sql/tools/visual-studio-code-extensions/mssql/mssql-extension-visual-studio-code
[ads]: https://learn.microsoft.com/sql/tools/whats-happening-azure-data-studio
[compare]: https://learn.microsoft.com/sql/tools/sql-database-projects/concepts/schema-comparison

## Known limitations

**Windows installer.** It is not code-signed, so Windows can warn about an unknown publisher.

**Tested SQL Server versions.** 2019 (15.0.4520.7), 2022 (16.0.4335.5) and 2025 (17.0.5075.4): Developer editions in Linux containers, with SQL authentication. These tests cover connecting, browsing, running queries, `.dacpac` and `.bacpac` packages and part of the management code, not every tool. Windows authentication was tested on SQL Server 2022 on Windows (16.0.1000.6), on the same computer, including SQL Server Agent jobs. Details in [compatibility](docs/compatibility.md).

**Not tested:**

- SQL Server 2012, 2014, 2016 and 2017
- Windows authentication in a domain, with Kerberos or from another computer
- Azure SQL Database and Azure SQL Managed Instance, with SQL or Microsoft Entra sign-in
- On Linux: Kerberos, Microsoft Entra, specific ODBC drivers, and distributions other than the Ubuntu used for builds and tests
- On Wayland: desktops other than GNOME, real GPUs and more than one monitor
- DEB and RPM packages: the release workflow builds them but starts only the AppImage and the Flatpak

**Downloads and terms.** IntelliSense needs SQL Tools Service, which Quervio downloads from Microsoft only if you choose to; on Linux it was included up to 0.1.50. The Microsoft tools and Microsoft Entra sign-in ask you once to accept Microsoft's license terms. Details in [Microsoft components](docs/features.md#microsoft-components).

**Linux.**

- Wayland was tested on 31 December 2026 with the x64 Flatpak and AppImage in a GNOME 46 session on Ubuntu 24.04, on a virtual display with software rendering. Details in [compatibility](docs/compatibility.md#linux-packages-on-wayland).
- There is no automatic update: install the newer package. Windows updates itself.
- Saving passwords needs an unlocked Secret Service keyring, such as GNOME Keyring or KWallet.
- Creating and rotating Always Encrypted keys, and encrypting existing columns, work only on Windows.

**Not in Quervio.** There is no macOS version, no schema compare and no AI assistant.

## Documentation

- Guides on the website: [SQL Server Agent jobs from Linux](https://quervio.vercel.app/sql-server-agent-jobs-linux), [restore a .bak file](https://quervio.vercel.app/restore-bak-sql-server-linux), [open a .sqlplan file](https://quervio.vercel.app/open-sqlplan-linux)
- [How Quervio works](docs/features.md): tabs, recovery, management tools, Microsoft components
- [Linux: packages, requirements, builds](docs/linux.md)
- [Compatibility and test evidence](docs/compatibility.md)
- [Contributing](CONTRIBUTING.md): build, run, test, package
- [Architecture decisions](docs/adr), [states and transitions](docs/state-machines.md), [glossary](GLOSSARY.md) (Italian)
- [Release notes](https://github.com/devchristian1337/quervio/releases) and [privacy policy](PRIVACY.md)

## License

[MIT](LICENSE) for Quervio's own code. Bundled fonts, libraries and Microsoft components keep their own licenses: see the [third-party notices](THIRD_PARTY_NOTICES.md).
