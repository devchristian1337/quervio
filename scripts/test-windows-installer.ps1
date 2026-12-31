# Installs the Setup.exe of pack-velopack.ps1, checks what it installed and
# starts it. Only for disposable machines: it would replace the user's Quervio.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Run this only on a disposable CI machine.' }
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$version = (Get-Content -LiteralPath (Join-Path $root 'src-tauri/tauri.conf.json') -Raw | ConvertFrom-Json).version
$setup = Join-Path $root 'target/velopack/releases/Quervio.App-win-Setup.exe'
$installed = Join-Path $env:LOCALAPPDATA 'Quervio.App/current'

$process = Start-Process -FilePath $setup -ArgumentList '--silent' -PassThru
if (-not $process.WaitForExit(180000)) { throw 'Setup did not finish in three minutes.' }
if ($process.ExitCode -ne 0) { throw "Setup failed with exit code $($process.ExitCode)." }

$exe = Join-Path $installed 'quervio.exe'
$found = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
if ($found -ne $version) { throw "Setup installed version $found instead of $version." }
& (Join-Path $installed 'microsoft/Quervio.MicrosoftBridge.exe') --self-test
if ($LASTEXITCODE -ne 0) { throw 'The installed Microsoft bridge failed its self-test.' }

# Setup may have started it already.
Get-Process -Name quervio -ErrorAction SilentlyContinue | Stop-Process -Force
$app = Start-Process -FilePath $exe -PassThru
try {
    $deadline = (Get-Date).AddSeconds(60)
    do {
        Start-Sleep -Milliseconds 500
        $app.Refresh()
        if ($app.HasExited) { throw "Quervio closed at start with exit code $($app.ExitCode)." }
        if ((Get-Date) -gt $deadline) { throw 'Quervio showed no window in a minute.' }
    } until ($app.MainWindowHandle -ne [IntPtr]::Zero -and $app.MainWindowTitle)
    # The page runs in WebView2, a child process: without it the window is empty.
    $webview = Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe' AND ParentProcessId = $($app.Id)"
    if (-not $webview) { throw 'Quervio opened its window without WebView2.' }
    Start-Sleep -Seconds 5
    $app.Refresh()
    if ($app.HasExited -or -not $app.Responding) { throw 'Quervio stopped responding after its start.' }
    Write-Host "Quervio $found installed and started: '$($app.MainWindowTitle)'."
}
finally {
    Stop-Process -Id $app.Id -Force -ErrorAction SilentlyContinue
}
