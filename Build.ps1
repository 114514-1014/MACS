# Builds the MACS v1.0.0 Windows x64 archive using only local, verified inputs.
# Does not start the app, contact a registry or access a MACS user profile.
[CmdletBinding(DefaultParameterSetName='SDK')]
param(
    [Parameter(ParameterSetName='SDK')][string]$NodeExe = (Join-Path $PSScriptRoot 'vendor\node.exe'),
    [Parameter(ParameterSetName='SDK')][string]$WebView2Package = (Join-Path $PSScriptRoot 'vendor\Microsoft.Web.WebView2.1.0.2535.41.nupkg'),
    [Parameter(Mandatory=$true,ParameterSetName='Local')][string]$RuntimeFolder,
    [switch]$RunTests
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not [Environment]::Is64BitOperatingSystem -or !$env:WINDIR) {throw 'Windows x64 is required.'}
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$utf8 = [System.Text.UTF8Encoding]::new($false)
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $csc -PathType Leaf)) {throw 'The .NET Framework x64 C# compiler is missing.'}
function Confirm-RuntimeHash([string]$File, [string]$Expected) {
    if (!(Test-Path -LiteralPath $File -PathType Leaf)) {throw "Missing input file $File. See README.md."}
    if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Expected) {throw "Unexpected runtime file $File"}
}
$libs = @(
  @('lib/net462/Microsoft.Web.WebView2.Core.dll','a1e096c6842b9f443679f47e321379d15e1f93c77fd0b6d32b9eb0e93e25ac89'),
  @('lib/net462/Microsoft.Web.WebView2.WinForms.dll','b12d2c15e93a0fc29a731bec998e7ddf073b3ae2454f3afdd9934bbe6a223d4a'),
  @('runtimes/win-x64/native/WebView2Loader.dll','e2004ecd9ddebd1bb7edfff5fa62781fe037eca4282c2be3483dc6f78779899c')
)
if ($PSCmdlet.ParameterSetName -eq 'Local') {
    $NodeExe = Join-Path $RuntimeFolder 'node\node.exe'
} else {
    Confirm-RuntimeHash $WebView2Package 'c9c5518e4d7efa9079ad87bafb64f3c8e8edca0e95d34df878034b880a7af56b'
}
$nodeHash='ba4e6d110e8c1592a1ecd390f6b05f3da124b13871a5be62b341a07a853c6c32'
Confirm-RuntimeHash $NodeExe $nodeHash
$cfg=Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'app\config.json') -Encoding utf8 | ConvertFrom-Json
if ($cfg.clientMode -ne 'on-demand' -or $cfg.members.Count -ne 4 -or
    ($cfg.members.kind -join ',') -ne 'codex,dsh,mcode,kimi') {throw 'Check the on-demand provider catalog.'}
$files = @(Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'files.json') -Encoding utf8 | ConvertFrom-Json | ForEach-Object {$_})
$outRoot=Join-Path $PSScriptRoot 'out'
if ((Test-Path -LiteralPath $outRoot) -and ((Get-Item -Force -LiteralPath $outRoot).Attributes -band [IO.FileAttributes]::ReparsePoint)) {throw 'Choose a regular output directory.'}
$out=Join-Path $outRoot ('build-'+[Guid]::NewGuid().ToString('N').Substring(0,10))
$stage=Join-Path $out 'MACS'
if (Test-Path -LiteralPath $out) {throw 'Expected an unused destination.'}
[void][IO.Directory]::CreateDirectory((Join-Path $stage 'node'))
Copy-Item -LiteralPath $NodeExe -Destination (Join-Path $stage 'node\node.exe')
Confirm-RuntimeHash (Join-Path $stage 'node\node.exe') $nodeHash
$package=$null
try {
    if ($PSCmdlet.ParameterSetName -eq 'SDK') {
        $package=[IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $WebView2Package).ProviderPath)
    }
    foreach ($lib in $libs) {
        $name=[IO.Path]::GetFileName($lib[0])
        $dest=Join-Path $stage $name
        if ($package) {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($package.GetEntry($lib[0]),$dest,$false)
        } else {
            Copy-Item -LiteralPath (Join-Path $RuntimeFolder $name) -Destination $dest
        }
        Confirm-RuntimeHash $dest $lib[1]
    }
} finally { if ($package) {$package.Dispose()} }
foreach ($rel in $files) {
    if ($rel -notmatch '^(app/|licenses/|[^/]+\.txt$)' -or $rel -match '\\|\.\.|:|(^|/)(data|workspace|logs|node_modules|clients|\.git|\.codex|\.env)(/|$)|\.(log|dpapi)$') {
        throw "Refusing unexpected path $rel"
    }
    $file=Join-Path $PSScriptRoot $rel
    $dest=Join-Path $stage $rel
    if ((Get-Item -Force -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint) {throw "Not a regular file $rel"}
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
    [IO.File]::Copy($file,$dest,$false)
}
$icon=Join-Path $PSScriptRoot 'macs-icon.ico'
$hostSource=Join-Path $PSScriptRoot '_macs_webview.cs'
& $csc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ "/win32icon:$icon" "/out:$stage\MACS.exe" /reference:System.dll /reference:System.Core.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll "/reference:$stage\Microsoft.Web.WebView2.Core.dll" "/reference:$stage\Microsoft.Web.WebView2.WinForms.dll" $hostSource
if ($LASTEXITCODE -ne 0) {throw 'C# compilation failed.'}
if ($RunTests) {
    & (Join-Path $stage 'node\node.exe') (Join-Path $PSScriptRoot 'connection-tests.cjs') $stage
    if ($LASTEXITCODE -ne 0) {throw 'Offline connection tests failed.'}
    $testExe=Join-Path $out 'StorageTests.exe'
    & $csc /nologo /codepage:65001 /target:exe /platform:x64 /main:StorageTests "/out:$testExe" /reference:System.dll /reference:System.Core.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll "/reference:$stage\Microsoft.Web.WebView2.Core.dll" "/reference:$stage\Microsoft.Web.WebView2.WinForms.dll" $hostSource (Join-Path $PSScriptRoot 'StorageTests.cs')
    if ($LASTEXITCODE -ne 0) {throw 'Storage test compile failed.'}
    & $testExe
    if ($LASTEXITCODE -ne 0) {throw 'Storage selection tests failed.'}
    & (Join-Path $stage 'node\node.exe') (Join-Path $PSScriptRoot 'installer-tests.cjs')
    if ($LASTEXITCODE -ne 0) {throw 'Offline installer tests failed.'}
    & (Join-Path $stage 'node\node.exe') (Join-Path $PSScriptRoot 'startup-tests.cjs') $stage
    if ($LASTEXITCODE -ne 0) {throw 'Offline startup tests failed.'}
    & (Join-Path $stage 'node\node.exe') (Join-Path $PSScriptRoot 'attachment-tests.cjs') $stage
    if ($LASTEXITCODE -ne 0) {throw 'Offline attachment tests failed.'}
}
$paths=@('MACS.exe','node/node.exe') + @($libs | ForEach-Object {[IO.Path]::GetFileName($_[0])}) + $files
$hashes=@{}
$lines=foreach ($rel in ($paths | Sort-Object)) {
    $hashes[$rel]=(Get-FileHash -LiteralPath (Join-Path $stage $rel) -Algorithm SHA256).Hash.ToLowerInvariant()
    $hashes[$rel]+'  '+$rel
}
$checksum=Join-Path $stage 'SHA256SUMS.txt'
[IO.File]::WriteAllLines($checksum,[string[]]$lines,$utf8)
$hashes['SHA256SUMS.txt']=(Get-FileHash -LiteralPath $checksum).Hash
$archive=Join-Path $out 'MACS-v1.0.0-win-x64.zip'
$package=[IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create,[System.Text.Encoding]::UTF8)
try {
    foreach ($rel in ($hashes.Keys | Sort-Object)) {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($package,(Join-Path $stage $rel),$rel,[IO.Compression.CompressionLevel]::Optimal)
    }
} finally { $package.Dispose() }
$zip=[IO.Compression.ZipFile]::OpenRead($archive)
try {
    if ($zip.Entries.Count -ne $hashes.Count) {throw 'Archive count mismatch.'}
    foreach ($entry in $zip.Entries) {
        $key=$entry.FullName.Replace('\','/')
        $stream=$entry.Open()
        try {
            if (!$hashes.ContainsKey($key) -or (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash -ne $hashes[$key]) {throw "ZIP verification failed for $key"}
        } finally { $stream.Dispose() }
        $hashes.Remove($key)
    }
    if ($hashes.Count -ne 0) {throw 'Incomplete ZIP.'}
} finally { $zip.Dispose() }
$sha=(Get-FileHash -LiteralPath $archive).Hash.ToLowerInvariant()
[IO.File]::WriteAllText($archive+'.sha256',$sha+'  '+[IO.Path]::GetFileName($archive)+[Environment]::NewLine,$utf8)
Write-Output "Verified $($paths.Count+1) files. ZIP $archive"
Write-Output "SHA256 $sha"
