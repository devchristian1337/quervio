# Quervio on WinGet

Windows users install Quervio with:

```powershell
winget install devchristian1337.Quervio
```

WinGet is only for the first installation: after that, Quervio updates itself with
Velopack ([ADR 0005](../../docs/adr/0005-installer-velopack.md)). The manifest
installs `Quervio.App-win-Setup.exe` with `--silent`, per user, and recognizes the
installation from the `Quervio.App` entry in Installed apps, which Velopack updates
with every version.

## First submission

`0.1.35/` contains the manifest (schema 1.28.0) of the first submission,
[microsoft/winget-pkgs#473334](https://github.com/microsoft/winget-pkgs/pull/473334).
After approval the source of the manifest is winget-pkgs, and that folder can be
removed.

The submission started with `wingetcreate submit`, which created the fork
`devchristian1337/winget-pkgs`; wingetcreate 1.12.13 accepts manifests up to schema
1.12.0, so schema 1.28.0 was applied afterwards on the pull request branch.
Microsoft's review usually takes a few days: the installer is not signed, so it can
receive additional checks.

To test the manifest locally, `winget install --manifest` requires the
`LocalManifestFiles` setting, which is enabled from an administrator terminal:

```powershell
winget settings --enable LocalManifestFiles
winget install --manifest packaging\winget\0.1.35
winget settings --disable LocalManifestFiles
```

WinGet policy 1.5.1 requires a public privacy policy: `PrivacyUrl` points to
[PRIVACY.md](../../PRIVACY.md) on the `main` branch. Update that file when the
services contacted, the data saved or the handling of credentials change.

## Later versions

The [WinGet](../../.github/workflows/winget.yml) workflow starts when a draft
release is published and opens the pull request for the new version from the fork,
reusing the previous manifest with the new URL and SHA256. It requires:

- the package already present in winget-pkgs (first submission approved);
- the fork `devchristian1337/winget-pkgs`;
- the repository secret `WINGET_TOKEN`: a classic GitHub token with the scopes
  `public_repo` and `workflow`, registered with `gh secret set WINGET_TOKEN --repo devchristian1337/quervio`,
  which reads it from standard input. Without `workflow`, syncing the fork fails
  with error 422 when winget-pkgs has changed its own workflows.

Manifests up to 0.1.47 in winget-pkgs state `License: Proprietary`, and the tool
that creates the pull request (komac) takes `License` from the previous manifest.
For this reason, after the submission, the workflow writes into the pull request
the license GitHub recognizes for this repository, if it is different. It does the
same with `PackageUrl`, which points to the website, and with the descriptions: change
them in the workflow.

To submit an already published release again: Actions › WinGet › Run workflow,
with the tag (for example `v0.1.36`).
