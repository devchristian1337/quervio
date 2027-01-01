# Third-party notices

Quervio's own code is under the [MIT License](LICENSE). Its packages also contain
the components below, each under its own license. The full texts are in
[`licenses/`](licenses), which every package includes.

## Microsoft components with their own terms

These are in the Microsoft bridge, the helper behind the advanced tools. They are
**not** under the MIT License. Microsoft allows an application to distribute them
if its users, and whoever passes it on, agree to terms that protect them as much as
Microsoft's. So Quervio shows
[these terms](licenses/microsoft/END_USER_TERMS.txt) before the bridge first runs,
and the bridge does not start until they are accepted.

| Component | Version | In | License |
| --- | --- | --- | --- |
| SQL Server Data-Tier Application Framework (DacFx) | 170.2.70 | Windows, Linux | [Microsoft terms](licenses/microsoft/DacFx.txt), section 3: distributable code |
| Microsoft.Data.SqlClient.SNI | 6.0.3 | Windows | [Microsoft terms](licenses/microsoft/SqlClient-SNI.txt), section 3: distributable code |
| .NET runtime: `coreclr.dll` and `Microsoft.DiaSymReader.Native.amd64.dll` | 10.0 | Windows | [.NET Library License](licenses/microsoft/dotnet-library.txt), section 3: distributable code |

**If you redistribute Quervio** with the bridge, those terms apply to you too: keep
the license texts, require your users to accept terms at least as protective, and
note that Microsoft asks distributors to indemnify it against claims about their
application. To avoid all this, leave out the `microsoft` folder: the rest of
Quervio works without it.

Microsoft is not the publisher of Quervio and does not endorse it.

## Microsoft components under open source licenses

| Component | Version | License |
| --- | --- | --- |
| .NET runtime, apart from the two files above | 10.0 | [MIT](licenses/dotnet-runtime-LICENSE.txt), with [its own notices](licenses/dotnet-runtime-THIRD-PARTY-NOTICES.txt) |
| Microsoft.Data.SqlClient | 6.1.8 | MIT |
| SQL Management Objects (SMO) | 181.37.1 | MIT |
| Microsoft.SqlServer.TransactSql.ScriptDom | 170.128.0 | MIT |
| Microsoft.Identity.Client.NativeInterop | 0.20.8 | [MIT](licenses/microsoft/NativeInterop.txt) |
| WebView2 loader, in the Windows executable | | [BSD 3-Clause](licenses/microsoft/WebView2-SDK.txt) |
| mssql-tds, in the executable | | MIT |

## Everything else

- [Rust crates in the executable](licenses/rust-crates.txt), Velopack included. Its
  updater and installer are under the same MIT License.
- [npm packages in the interface](licenses/npm-packages.txt), including Monaco
  Editor and its notices. Its Codicons font is under CC BY 4.0. Animate UI is under
  the MIT License with the Commons Clause, which allows its use in an application.
- [NuGet packages in the Microsoft bridge](licenses/nuget-packages.txt).
- Fonts: [Inter](licenses/Inter-LICENSE.txt) and
  [JetBrains Mono](licenses/JetBrainsMono-OFL.txt), both under the SIL Open Font
  License 1.1, unmodified.

Some interface components started as copies and were changed for Quervio. All are
published under the MIT License:

- [shadcn/ui](https://github.com/shadcn-ui/ui), copyright 2023 shadcn
- [Hirael](https://github.com/MohammadShehadeh/hirael) server card, Mohammad Shehadeh
- [Bjork UI](https://github.com/isaiahbjork/ui) live line, copyright 2026 Isaiah Bjork
- [Origin UI](https://github.com/cosscom/ui) copy button, and the
  [Ark UI](https://github.com/chakra-ui/ark) toast examples
- from [21st.dev](https://21st.dev): FlexNative tooltip (felipemenezes098),
  Interfaces select (jshguo) and GlowingKeyboard (LegionWebDev)
- [JolyUI](https://github.com/Johuniq/jolyui) tabs and
  [Obsidian UI](https://github.com/Atharvsinh-codez/ObsidianUI) gooey loader

The AppImage also carries system libraries of Ubuntu 22.04, such as GTK and
WebKitGTK (LGPL), with only their symbols removed and their search path changed.
Their copyright files are in `usr/share/doc` inside it, and their source is in the
[Ubuntu archive](https://packages.ubuntu.com/jammy/). The other Linux packages use
the libraries of the system or of the Flatpak runtime.

## Not in the packages

| Component | Why | What changes |
| --- | --- | --- |
| Microsoft.SqlServer.Types (with `SqlServerSpatial*.dll`) | Version 170.1000.7 is an evaluation release whose term ended on 30 September 2022, without a right to redistribute it. Version 160.1000.6 allows only the files of a list that its package does not contain | DacFx stays at 170.2.70, the last release that does not need version 170 |
| Microsoft.Identity.Client.NativeInterop before 0.20.8 | Terms without a right to redistribute it; 0.20.8 moved to the MIT License | Nothing |
| Microsoft.Build | Its package points to terms that now describe several licenses. Only the MSBuild tasks of DacFx use it | Nothing |
| SQL Tools Service | Its download contains Microsoft.SqlServer.Types 170 | Quervio downloads it from Microsoft's release, if you choose to, for IntelliSense |

Every release checks its finished packages with
[`scripts/check-packages.mjs`](scripts/check-packages.mjs), which fails if one of
these is present, or a NuGet package whose license was not reviewed.
