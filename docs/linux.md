# Linux support

Quervio is publicly distributed for the main desktop distributions without
needing a different build for each version. It is not possible to guarantee
every version of Linux: architecture, kernel, graphics runtime and libraries
all matter. The decision is described in [ADR 0007](adr/0007-linux-support.md).

## Installation

Download the package for your architecture, **Intel/AMD x64** or **ARM64**,
from the
[latest public release](https://github.com/devchristian1337/quervio/releases/latest).
The public files are named `Quervio-linux-x64.*` and `Quervio-linux-arm64.*`; the
checksums are in the release files `SHA256SUMS-linux-x64.txt` and
`SHA256SUMS-linux-arm64.txt`. ARM64 packages are published from release 0.1.34 onwards.

The recommended format for an unspecified distribution is Flatpak. Flatpak must
be installed on the system; open the `.flatpak` file with the software manager.
From the download folder you can also use the following command (on ARM64 the
file is `Quervio-linux-arm64.flatpak`):

```bash
flatpak install --user ./Quervio-linux-x64.flatpak
```

Once the installation is complete, start **Quervio** from the application menu.
The package points to the Flathub repository from which to install the GNOME 50
runtime; you do not need the GNOME desktop. Node, Rust and a .NET SDK are not needed.
The bundle is distributed on GitHub Releases, not in the Flathub catalog.
Its description, screenshots and links for the software manager are in
`packaging/linux/com.quervio.app.metainfo.xml`.

Alternatively, open the DEB/RPM with the distribution's package manager.
The AppImage is a portable file that you make executable; it runs on X11 or
Wayland and requires compatible base libraries. To update on Linux, install the
package from the new release: saved connections stay in the user data folder.

## Formats

| Format | Use | System dependencies |
| --- | --- | --- |
| Flatpak | Coverage across distributions, including those with older system libraries | Working Flatpak, GNOME 50 runtime, desktop and keyring |
| AppImage | One executable file with no installer | glibc at least as recent as the build machine's, desktop and keyring; FUSE or extraction |
| DEB | Ubuntu/Debian and derivatives | WebKitGTK 4.1 and dependencies resolved by the package manager |
| RPM | Distributions with RPM packages | WebKitGTK 4.1 and dependencies resolved by the package manager |

Each architecture needs its own package. Releases distribute x86_64 (64-bit
Intel/AMD) and aarch64 (ARM64), built and tested natively by the workflow for
each architecture. No 32-bit or native musl builds are planned. Flatpak can use
its own runtime even on a host with different libraries, as long as Flatpak
itself is supported.

The `.github/workflows/linux.yml` workflow, started manually, builds on
Ubuntu 22.04 for both architectures. The glibc of this base is 2.35.
A local build on Ubuntu 24.04 can instead require glibc 2.39: the AppImage
does not remove this constraint. Without parameters the workflow keeps the
verification artifacts. When `release_tag` is given, it builds that tag and
uploads the verified packages to the draft GitHub release; publication happens
after the Windows packages are complete too.

Release 0.1.33 uses the local build verified on Ubuntu 24.04 x64, with the
packages uploaded directly to the release. From 0.1.34 onwards the public
packages, x64 and ARM64, are produced and uploaded by the workflow.
Flatpak uses its own GNOME 50 runtime and is the preferred format on systems
with older base libraries. Local native packages must not be described as builds
produced on the workflow's Ubuntu 22.04 base.

## Requirements and features

- SQL Server does not need to be installed on the Linux PC: the Server can be
  remote, including on Windows. Query tabs still use dedicated Rust Sessions,
  with transactions, temporary tables and cancellation.
- The passwords of saved connections are in the Secret Service keyring of the
  desktop session (GNOME Keyring, or KWallet with the service enabled). The
  service must be running and unlocked. Passwords are not written in plain text,
  and Windows DPAPI files cannot be imported as Linux passwords.
- The Microsoft .NET 10 bridge for Linux is included by the packaging; SQL Tools
  Service, for IntelliSense, is not. Quervio offers to download it from Microsoft's
  release the first time the editor could use it, at a fixed version and with its
  SHA-256 checked, and works without it
  ([what changes](features.md#microsoft-components)). The end user does not need a .NET SDK. The native .NET libraries
  require ICU, OpenSSL, Kerberos and libsecret; the Flatpak runtime or the system
  must provide them. ODBC requires a driver and unixODBC for the same architecture.
- Integrated authentication on Linux depends on Kerberos and the user's tickets.
  Entra requires a browser and the protected keyring. These configurations
  require dedicated tests, beyond compilation.
- Creating and rotating Always Encrypted keys and migrating columns use the
  Windows certificate store: they remain Windows features. The bridge returns an
  explicit message on Linux.
- SQLCMD uses `/bin/sh` for confirmed local commands. Windows command syntax is
  not translated into Linux shell syntax. The consents for includes and local
  commands and the administrative confirmations are still required.
- The initial Linux packages are updated by installing the new version.
  Automatic Velopack updates remain available on Windows.

Flatpak includes the app's resources and the Microsoft bridge, while the
GNOME runtime is installed separately. The sandbox allows access to the network,
the desktop, the keyring and the home folder to open/save scripts and files. ODBC
drivers and Kerberos configurations needed inside the sandbox require specific
setup. The app's confirmations are not bypassed.

## Build

Use native Linux, a VM or WSL with the Linux tools, and avoid reusing
`node_modules` and `target` built for Windows. You need Rust stable, Node 24+,
pnpm 10, the .NET 10 SDK and the Tauri dependencies for Linux.

On Ubuntu, the build prerequisites are:

```bash
sudo apt-get install build-essential curl pkg-config libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf libssl-dev libdbus-1-dev libkrb5-dev libicu-dev libsecret-1-0 libodbc2
```

From the repository root:

```bash
bash scripts/pack-linux.sh
```

The script installs the frontend dependencies from the lockfile, publishes and
verifies the Linux bridge and generates AppImage, DEB and RPM under `target/release/bundle` (or in the
configured `CARGO_TARGET_DIR`). It does not modify Git and publishes nothing. The
download of SQL Tools Service in the app requires Bash, curl, tar and sha256sum.

Compilation and packaging are separate: `scripts/bundle-linux.sh` can recreate
the packages from an already compiled release executable, preparing the resources
and verifying the bridge again without recompiling Rust.

To add Flatpak you need `flatpak`, `flatpak-builder`, `dpkg-deb`, `desktop-file-edit`,
`appstreamcli` with its `compose` command (`appstream-compose` on Ubuntu) and the GNOME 50
runtime/SDK available from the Flathub remote configured for the user:

```bash
flatpak remote-add --user --if-not-exists flathub https://flathub.org/repo/flathub.flatpakrepo
```

```bash
flatpak install --user flathub org.gnome.Platform//50 org.gnome.Sdk//50
```

Then:

```bash
bash scripts/pack-linux.sh --flatpak
```

If the native packages are already built, this is enough:

```bash
bash scripts/pack-flatpak.sh
```

The bundle is in `target/flatpak`, together with the local repository. It is not
a publication on Flathub.

## Publishing releases

Windows and Linux share version, commit and GitHub release. Prepare the commit
with the four versions aligned as described in `AGENTS.md`, push, create and
publish the annotated tag `v<version>` on that commit, and then a draft release on
that tag: a draft does not create the tag, and the workflow checks it out. The
notes are in `docs/releases/v<version>.md`. The manual **Prepare release** workflow
does all of this from the `main` commit and starts the two package workflows; it
does not publish the draft. Otherwise start the **Linux packages** workflow with
that tag in `release_tag`: it builds and tests AppImage and Flatpak for x64 and
ARM64 and uploads all four formats for each architecture, with separate checksums.
The public names are prepared by `scripts/stage-linux-release.sh`, so the
`releases/latest/download` links in the README stay valid in later releases.

The workflow runs the Rust tests only on ARM64: on x64 **Checks** already runs them.
Before the draft is published, Checks must therefore be green on the tag's commit.

For Windows, `scripts/pack-velopack.ps1 -Publish -Draft` prepares Velopack,
downloads the previous version for the delta and adds the files to the same draft
without exposing an incomplete release. Without a Windows PC, the
**Windows packages** workflow runs it, with the same `release_tag`; if the result
is red, do not publish the draft, even if it already contains the files. After
verifying both Linux architectures, the Windows assets and the tag's commit,
publish the draft as the latest stable release. The Linux workflow refuses to
upload to a release that is already published. Do not publish future releases with
the Windows assets alone.

## Verification

The normal tests are still `cargo test --locked --workspace`, `pnpm test` and
`pnpm build`. The SQL integrations use only the `QUERVIO_TEST_*` settings
described in [CONTRIBUTING.md](../CONTRIBUTING.md#test).

The real keyring test is started like this, with GNOME Keyring and
dbus-run-session installed:

```bash
bash scripts/test-linux-keyring.sh
```

The script creates a temporary D-Bus bus and temporary XDG folders: it does not
read the saved connections or the keyring of the user's desktop.

The Unix process tests verify that cancelling a shell also terminates its
descendants. The bridge self-test verifies formats and offline operations; it does
not certify SQL Server, Entra, Kerberos or the ODBC drivers.

A native test of the already built AppImage, without `?mock`, also needs
`tauri-driver` 2.1.0, `WebKitWebDriver` (Ubuntu package `webkit2gtk-driver`),
Xvfb, `unsquashfs` (package `squashfs-tools`) and GNOME Keyring:

```bash
bash scripts/test-linux-native.sh
```

The test starts the package with real WebKitGTK in a temporary Xvfb display and a
temporary XDG profile. It verifies rendering, opaque background, Tauri calls,
the included Microsoft bridge, which must refuse to run before its terms are
accepted, saving/deleting a test saved connection in the keyring and reading/writing
Unicode SQL files. It checks that SQL Tools Service is not in the package, then
downloads it as the app does, so it needs the network. It does not open SQL Sessions and
does not use the user's data or passwords. The screenshot and the report are in
`target/linux-smoke/appimage`, or in the configured `CARGO_TARGET_DIR`.

With the Flatpak installed for the user, the same test can run in the sandbox,
again with temporary data and a temporary keyring:

```bash
QUERVIO_NATIVE_FORMAT=flatpak bash scripts/test-linux-native.sh
```

The test grants access to its own temporary folder to the test process only; the
permissions of the distributed package are not changed.
The Flatpak report is in `target/linux-smoke/flatpak`.

Both formats also run on Wayland, in a headless GNOME compositor without
XWayland (Ubuntu packages `mutter` and `python3-gi`):

```bash
QUERVIO_NATIVE_DISPLAY=wayland bash scripts/test-linux-native.sh
```

The report goes to `target/linux-smoke/appimage-wayland` or `flatpak-wayland`. The
release workflow runs both formats on X11 and on Wayland. This mode covers the
clipboard, not the mouse: file dialogs, drag and drop and scaling were checked by
hand, as recorded in [compatibility](compatibility.md#linux-packages-on-wayland).

## Verification performed — 4 November 2026

Initial local tests of the port, version 0.1.32, on Ubuntu 24.04 x86_64 in WSL2.
Later public builds are verified per architecture by the
[Linux workflow](https://github.com/devchristian1337/quervio/actions/workflows/linux.yml).

| Check | Result |
| --- | --- |
| Rust suite on Windows | 87 tests passed |
| Rust suite on Linux | 85 tests passed |
| Real Linux keyring on a private bus | Passed: read back, replacement, deletion and profile separation |
| Frontend | 104 tests passed; TypeScript/Vite build passed |
| Relevant browser UI | 11 tests passed; one initial loading timeout passed when repeated |
| .NET bridge on Linux | 9 self-tests passed, also after the resources were prepared |
| SQL Server 2022, dedicated temporary Linux instance | 27 integration tests passed: catalog, executions, cancellation, transactions, precision and administrative protections |
| SQL Tools Service on Linux | Real test passed: document changes and diagnostics |
| Packaged AppImage | WebKitGTK/Xvfb startup, IPC, included resources, bridge, keyring, Unicode files and real SQL login/catalog passed |
| Flatpak with GNOME 50 runtime | Same native tests in the sandbox and real SQL login/catalog passed |
| Packages | AppImage, DEB, RPM and Flatpak generated; the Flatpak installed and tested |

The test of quick local instance detection through the registry is compiled only
on Windows: on Linux the normal TCP connection is attempted.
No production database or saved connection of the user was used.

The initial local tests do not cover ARM64 or Ubuntu 22.04; the evidence for those
is in the release workflow. Wayland was tested later, on
[31 December 2026](compatibility.md#linux-packages-on-wayland). Still to be
verified: other distributions, GPUs, Entra, Kerberos and specific ODBC drivers. The SQL
tests cover SQL Server 2022 with SQL login and the lab certificate; they do not
certify every SQL Server version or configuration. The local packages are built on
Ubuntu 24.04; on hosts with older libraries use Flatpak.
