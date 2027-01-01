# Quervio privacy policy

Last updated: 1 January 2027. Applies to Quervio 0.1.35 and later, on Windows
and Linux.

Quervio is a desktop SQL Server client published by
[devchristian1337](https://github.com/devchristian1337) ("the publisher"). It
runs on your computer, needs no Quervio account and has no Quervio server behind
it. **The publisher does not receive your connections, credentials, SQL, query
results or usage data**, and Quervio contains no advertising or analytics code
of its own. Some Microsoft components it uses can send diagnostic data to
Microsoft, as described below.

## Data sent from your computer

Quervio connects to the following services. Each one processes the data it
receives under its own terms, and sees your IP address as any network service
does.

| Service | When | What is sent |
| --- | --- | --- |
| The SQL Server instances you choose, including Azure SQL | When you connect, browse, run queries or use the management tools | Your login or access token, the application name, your computer name, the SQL you run and the data you import. Autocompletion and Object Explorer also read database metadata |
| GitHub (`github.com` and its download hosts) | On Windows, a check for a new version shortly after start-up and when you select **Check for updates**; the download only when you start it. On both systems, the download of SQL Tools Service from Microsoft's release, only after you choose it | Ordinary web requests for public release files. No account, connection or database data |
| Microsoft Entra ID | Only when you use Microsoft Entra authentication or the Azure tools | The sign-in happens in your browser, on Microsoft's page. Quervio receives the resulting tokens, not your Microsoft password |
| Azure Resource Manager (`management.azure.com`) | Only when you use the Azure SQL restore and retention tools | An access token, the Azure resource IDs you enter and the settings of the operation |

SQL you run can make a server contact other systems, for example a backup to a
URL or a linked server. Those transfers are made by the server, as you
instructed it.

### Diagnostic data sent to Microsoft

These components are made by Microsoft and handle their own diagnostic data.
Quervio does not add to it and cannot see it.

- **Microsoft Edge WebView2**, which draws the window on Windows, follows the
  Windows setting *Privacy & security › Diagnostics & feedback*. Some required
  diagnostic data is sent whatever that setting is. See
  [Data and privacy in WebView2](https://learn.microsoft.com/microsoft-edge/webview2/concepts/data-privacy).
- **DacFx**, used for `.dacpac` and `.bacpac` operations, can send anonymous
  usage and diagnostic data. To turn this off, set the environment variable
  `DACFX_TELEMETRY_OPTOUT` to `1` and restart Quervio. See
  [Usage data collection](https://learn.microsoft.com/sql/tools/sqlpackage/sqlpackage#usage-data-collection).
- **The .NET runtime** of the Microsoft bridge, on Windows, can add details to the
  crash reports that Windows Error Reporting sends, following your Windows settings.

### Who processes the data

- GitHub: [GitHub Privacy Statement](https://docs.github.com/site-policy/privacy-policies/github-privacy-statement)
- Microsoft (Entra ID, Azure, WebView2, DacFx, .NET): [Microsoft Privacy Statement](https://privacy.microsoft.com/privacystatement)
- Your SQL Server instances: whoever operates them, such as your organization or
  its hosting provider

The publisher does not sell or share data with anyone else.

## Data kept on your computer

Quervio keeps its files in `%APPDATA%\com.quervio.app` on Windows and
`~/.local/share/com.quervio.app` on Linux. A Flatpak keeps them inside its own
sandbox folder. **Settings › About** shows the exact location.

| Data | Where |
| --- | --- |
| Saved connections: name, server, user name, default database, options. No passwords | `connections.json` |
| Open query tabs, including unsaved SQL, as readable text | `tabs.json` and `tabs.json.bak` |
| Preferences | `settings.json`, and `settings.json.bak` when a file that could not be read was replaced |
| Microsoft Entra account record: account name and identifiers, no tokens | `identity.json`, on Linux in `~/.config/com.quervio.app` |
| Optional components you install or select, and that you accepted the terms of the Microsoft components | `components` |
| Diagram layouts, whether you have seen the tour and whether to offer SQL Tools Service | The WebView's local storage |

Query results are held in memory and are written to disk only when you export
them. Files you save or export stay where you put them.

If you use the SSMS import, Quervio reads the connections SQL Server Management
Studio saved for your user and copies the ones you select.

## Credentials

- **Saved SQL passwords** are encrypted on Windows with DPAPI for your Windows
  user and kept in `secrets.json`; on Linux they are kept in your desktop's
  Secret Service keyring.
- **Microsoft Entra tokens** are kept in the protected token cache of
  Microsoft's identity library: encrypted for your user on Windows, in the
  keyring on Linux.
- **Windows authentication** uses your Windows session. Quervio does not store
  your Windows password.
- Credentials go only to the server or Microsoft service you are signing in to.
  Quervio's own helper processes on your computer receive them over private
  channels, not on the command line.

Connections to SQL Server follow the encryption option you choose for each one.
*Optional* encryption can leave traffic unencrypted, and trusting the server
certificate skips its verification.

## Retention, deletion and your choices

Local data stays until you delete it. The publisher holds none of it, so there
is nothing to request from or delete at the publisher.

- **Delete a connection** in Object Explorer to remove it and its saved password.
- **Close a query tab** to drop its SQL from the recovery files. The previous
  copy, `tabs.json.bak`, can hold it until a later save replaces it.
- **Remove everything:** delete your saved connections, close Quervio, then
  delete the folder above. On Windows also delete
  `%LOCALAPPDATA%\com.quervio.app`, which holds the WebView's storage.
  Uninstalling Quervio does not delete these files.
- **Forget a Microsoft Entra sign-in:** close Quervio, delete `identity.json`
  and, on Windows, the files starting with `Quervio` in
  `%LOCALAPPDATA%\.IdentityService`. You can also revoke sessions from your
  Microsoft account.
- **Update checks** on Windows have no switch in Quervio at present. Blocking
  Quervio's access to GitHub stops them, and the rest of the app keeps working.
- **Azure and Entra features** contact Microsoft only if you use them.

Data held by GitHub, Microsoft or the operator of a SQL Server is kept and
deleted under their policies; contact them for requests about it.

## Changes and contact

Changes to this policy are published in this file, and its
[history](https://github.com/devchristian1337/quervio/commits/main/PRIVACY.md)
shows every version. For questions, open an
[issue](https://github.com/devchristian1337/quervio/issues). Issues are public:
do not include credentials or personal data.
