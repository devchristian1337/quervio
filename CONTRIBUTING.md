# Contributing to Quervio

How to build, run, test and package Quervio. For what the app does see
[docs/features.md](docs/features.md); for the words the code uses,
[GLOSSARY.md](GLOSSARY.md). Read the relevant
[architecture decision](docs/adr) before changing the driver, results,
credentials, installer or formatter, and [docs/state-machines.md](docs/state-machines.md)
before changing tabs, Sessions, Executions or transactions.

## Layout

| Path | What lives there |
|---|---|
| `crates/quervio-core` | Domain logic with no Tauri dependency: Server access (`mssql-tds`), Batch splitting, Destructive Statement detection, scripting, Result Set storage |
| `src-tauri` | Thin Tauri shell: commands, events, window |
| `src` | React + TypeScript frontend (shadcn/ui, Tailwind, Monaco, Glide Data Grid, Zustand) |

## Develop

Requires Rust (MSVC on Windows, native GNU toolchain on Linux), Node 24+ and pnpm.

```bash
pnpm install
pnpm tauri dev
```

## Test

Automatic Windows/Linux checks and the isolated SQL Server 2019/2022/2025 test
matrix are described in [Compatibility verification](docs/compatibility.md).
The matrix records actual server versions; configured jobs alone are not
compatibility evidence.

In CI, browser tests start Vite with fresh dependency optimization. The Monaco
worker is pre-bundled at startup so opening the editor cannot discover it late
and trigger a full-page reload during another interaction. Command palette tests
also check that the document is not replaced during each scenario.

```bash
cargo test --workspace
pnpm test
```

CI also checks the format and the lints, on Windows and Linux. The rules are in
`[workspace.lints]` of `Cargo.toml` and in `clippy.toml`:

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
```

CI pins the Rust version of this check, so that a new clippy does not fail an
unrelated change: raise it in `.github/workflows/ci.yml`, with what it then asks for.

Integration tests run against SQL Server 2022 in Docker. Copy `.env.example` to `.env` and set a unique local `QUERVIO_TEST_PASSWORD` first, then:

```bash
docker compose up -d --wait
cargo test --workspace -- --ignored --skip linux_keyring_round_trip_and_profile_isolation
```

The Linux keyring integration runs separately on a private bus with
`bash scripts/test-linux-keyring.sh`; see [Linux support](docs/linux.md).

### Browser and helper tests

```powershell
node node_modules/vitest/vitest.mjs run
node node_modules/@playwright/test/cli.js test
.\src-tauri\resources\microsoft\Quervio.MicrosoftBridge.exe --self-test
```

Browser tests use the explicitly labelled `?mock` development server. They verify
tool rendering, previews, preserved drafts, polling suspension, plan rendering and
desktop layout; they do not certify server operations. The helper self-test checks
CSV/Excel round trips, NULL versus empty strings, Unicode, decimal(38), binary
conversion, formula rejection/text cells, the text of SQL values shared with the
results grid and DACPAC snapshot/hash consistency
without connecting to SQL Server. `scripts/test-sql-compatibility.mjs --bridge
<published bridge>` also extracts, publishes, exports and imports real packages on
its disposable SQL Server.

SQL integration tests remain opt-in and use only `QUERVIO_TEST_*` settings. The
new management tests cover metadata, non-executing estimated plans, untruncated
plan XML and stopping administrative batches after errors. SQL Server 2012–2025,
Kerberos, Azure SQL/Managed Instance, restore and encryption
must be validated on corresponding dedicated environments; compilation and mock
tests alone are not a compatibility certification.

### Performance measurements

Three examples time the core in release mode: a synthetic Result Set of a million
rows, Format Document as scripts grow, and login, queries and streaming on the test
SQL Server (read-only, `QUERVIO_TEST_*` settings):

```bash
cargo run --release -p quervio-core --example bench_results
cargo run --release -p quervio-core --example bench_format
cargo run --release -p quervio-core --example bench_server
```

### README pictures

The README pictures in `docs/media` come from the same mock server, with the demo
database of `src/dev/showcase-mock.ts` (`/?mock&data=showcase`): no server, Saved
Connection or profile is involved. `pnpm media` draws all of them again, four
screenshots and a GIF; the GIF needs [FFmpeg](https://ffmpeg.org) on the `PATH`, or
its path in `QUERVIO_FFMPEG`.

## Microsoft bridge

The management tools use an optional .NET helper; what it does and how it
handles credentials is in [Microsoft components](docs/features.md#microsoft-components).

Build it with the .NET 10 SDK:

```powershell
.\scripts\build-microsoft.ps1
```

This publishes to `src-tauri/resources/microsoft`, which is detected in development
and included by the Tauri resource mapping when present. The installer user does
not need a .NET SDK.

### Licenses of what ships

Read the license of a component before adding it or changing its version: some
Microsoft packages may not be redistributed, and it can change between versions of
the same one. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) records the
decisions. Then write the lists and texts again, from the crates, npm packages and
NuGet packages that the builds really contain:

```powershell
node scripts/generate-notices.mjs
```

`Checks` fails if they are out of date. The packaging inspects every finished
package with `scripts/check-packages.mjs`, which fails on a forbidden component, a
NuGet package or version nobody reviewed, or a missing license text.

## Build the installer

This section describes Windows. On Linux use `bash scripts/pack-linux.sh`, with
`--flatpak` to also create a Flatpak bundle after installing its build runtime;
see [Linux support](docs/linux.md).

Quervio installs and updates itself with [Velopack](https://docs.velopack.io) ([ADR 0005](docs/adr/0005-installer-velopack.md)). With the .NET SDK installed and the Microsoft bridge built (`scripts/build-microsoft.ps1`):

```powershell
.\scripts\pack-velopack.ps1
```

Produces an unsigned `Quervio.App-win-Setup.exe` and the update packages under `target/velopack/releases`. Add `-Publish` to upload them as the GitHub Release `v<version>` (it uses `gh auth token`); installed copies find it from Settings › About, and check once at start-up. The version comes from `src-tauri/tauri.conf.json`.

A public release carries the Windows and Linux files together: `-Publish -Draft` adds the Windows files to a draft release, which the Linux workflow completes before the draft is published. See [Linux support](docs/linux.md#publishing-releases).

`pnpm tauri build` still produces the old NSIS installer under `target/release/bundle/nsis`, which cannot update itself.

## Verification records

- [Compatibility verification](docs/compatibility.md): SQL Server versions and
  what each run covered.
- [Linux support](docs/linux.md#verification-performed--4-november-2026): packages and native tests.
- [Test infrastructure and coverage](docs/qa/e2e-testing.md).
- [Management tools, 2026-10-30](docs/validation/management-tools-2026-10-30.md):
  the SQL of the tools executed on SQL Server 2022.
