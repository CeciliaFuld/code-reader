param(
    [Parameter(Mandatory=$true)][string]$ManagerExe,
    [Parameter(Mandatory=$true)][string]$BackendExe,
    [Parameter(Mandatory=$true)][string]$Vsix
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -LiteralPath (Join-Path $root 'desktop/tauri.conf.json') -Raw | ConvertFrom-Json).version
$managerVersion = (Get-Item -LiteralPath (Resolve-Path -LiteralPath $ManagerExe).Path).VersionInfo.FileVersion
if(-not $managerVersion -or [version]$managerVersion -ne [version]$version) {
    throw '管理器 EXE 版本与发布清单不一致，请等待本轮构建完成后打包。'
}
$bundle = Join-Path $root ('artifacts/code-reader-desktop-' + $version)
New-Item -ItemType Directory -Path $bundle -Force | Out-Null
$files = [ordered]@{
    'code-reader-manager.exe' = (Resolve-Path -LiteralPath $ManagerExe).Path
    'code-reader-backend.exe' = (Resolve-Path -LiteralPath $BackendExe).Path
    'code-reader.vsix' = (Resolve-Path -LiteralPath $Vsix).Path
    'README.md' = Join-Path $root 'README.md'
    'LICENSE' = Join-Path $root 'LICENSE'
    'CHANGELOG.md' = Join-Path $root 'CHANGELOG.md'
    'THIRD_PARTY_NOTICES.md' = Join-Path $root 'THIRD_PARTY_NOTICES.md'
    'THIRD_PARTY_LICENSES.txt' = Join-Path $root 'THIRD_PARTY_LICENSES.txt'
    'code-reader.ico' = Join-Path $root 'desktop/icons/pixel-character.ico'
    'scripts/create-shortcut.ps1' = Join-Path $root 'scripts/create-shortcut.ps1'
}
foreach($name in @('architecture.md','architecture.svg','architecture.png','architecture.mmd','configuration.md','manual-test.md')) {
    $files['docs/' + $name] = Join-Path $root ('docs/' + $name)
}
foreach($name in $files.Keys) {
    $source = (Resolve-Path -LiteralPath $files[$name]).Path
    $destination = Join-Path $bundle $name
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
    if($source -ne $destination) { Copy-Item -LiteralPath $source -Destination $destination -Force }
}
$checksums = foreach($name in $files.Keys) {
    $hash = (Get-FileHash -LiteralPath (Join-Path $bundle $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    $hash + '  ' + $name
}
[IO.File]::WriteAllText((Join-Path $bundle 'SHA256SUMS.txt'), (($checksums -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))

# 只归档白名单；即使目录曾运行过，也不会带入其资料库、缓存或日志。
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = Join-Path $root ('artifacts/code-reader-desktop-win32-x64-' + $version + '.zip')
$stream = [IO.File]::Open($zip, [IO.FileMode]::Create)
try {
    $archive = New-Object IO.Compression.ZipArchive($stream, [IO.Compression.ZipArchiveMode]::Create, $true)
    try {
        foreach($name in @($files.Keys) + @('SHA256SUMS.txt')) {
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, (Join-Path $bundle $name), $name, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    } finally { $archive.Dispose() }
} finally { $stream.Dispose() }
Get-FileHash -LiteralPath $zip -Algorithm SHA256
