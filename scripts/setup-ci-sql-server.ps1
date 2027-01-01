# Installs SQL Server 2022 Developer with SQL Server Agent as the default
# instance, from Microsoft's download, and lets the current Windows user
# administer it. For the Windows authentication tests, on disposable CI machines
# only. Developer is free for development and test; running this accepts its
# license terms, as the Linux containers of the other tests do.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Run this only on a disposable CI machine.' }

$source = 'https://download.microsoft.com/download/3/8/d/38de7036-2433-4207-8eae-06e247e17b25/SQLServer2022-DEV-x64-ENU'
$folder = Join-Path $env:RUNNER_TEMP 'sql-server'
[IO.Directory]::CreateDirectory($folder) | Out-Null
foreach ($extension in 'exe', 'box') {
    & curl.exe --fail --silent --show-error --location --retry 3 --output (Join-Path $folder "setup.$extension") "$source.$extension"
    if ($LASTEXITCODE -ne 0) { throw "Could not download the SQL Server .$extension file." }
}
function Assert-Microsoft([string]$file) {
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {
        throw "$file is not signed by Microsoft."
    }
}
Assert-Microsoft (Join-Path $folder 'setup.exe')
$extract = Start-Process -FilePath (Join-Path $folder 'setup.exe') -ArgumentList '/qs', "/x:$folder\media" -Wait -PassThru
if ($extract.ExitCode -ne 0) { throw "Extraction failed with exit code $($extract.ExitCode)." }
Assert-Microsoft (Join-Path $folder 'media/setup.exe')

$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$install = Start-Process -FilePath (Join-Path $folder 'media/setup.exe') -Wait -PassThru -NoNewWindow -ArgumentList @(
    '/Q', '/ACTION=Install', '/IACCEPTSQLSERVERLICENSETERMS', '/UPDATEENABLED=0', '/SUPPRESSPRIVACYSTATEMENTNOTICE',
    '/FEATURES=SQLENGINE', '/INSTANCENAME=MSSQLSERVER', "/SQLSYSADMINACCOUNTS=`"$user`"", '/TCPENABLED=1',
    '/SQLSVCACCOUNT="NT SERVICE\MSSQLSERVER"', '/AGTSVCACCOUNT="NT SERVICE\SQLSERVERAGENT"', '/AGTSVCSTARTUPTYPE=Automatic'
)
# 3010: installed, a restart is suggested.
if ($install.ExitCode -notin 0, 3010) {
    Get-ChildItem 'C:\Program Files\Microsoft SQL Server\160\Setup Bootstrap\Log\Summary.txt' -ErrorAction SilentlyContinue | Get-Content -TotalCount 60
    throw "SQL Server setup failed with exit code $($install.ExitCode)."
}
foreach ($service in 'MSSQLSERVER', 'SQLSERVERAGENT') {
    Start-Service -Name $service
    (Get-Service -Name $service).WaitForStatus('Running', [TimeSpan]::FromSeconds(60))
}
Get-Service MSSQLSERVER, SQLSERVERAGENT | Format-Table -AutoSize Name, Status
