param(
    [Parameter(Mandatory=$true)][string]$ManagerExe,
    [Parameter(Mandatory=$true)][string]$BackendExe,
    [Parameter(Mandatory=$true)][string]$Vsix
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

function Read-JsonVersion([string]$Path, [string]$Label) {
    if(-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw ($Label + ' 缺失：' + $Path) }
    try { $json = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { throw ($Label + ' 无法解析：' + $Path + '（' + $_.Exception.Message + '）') }
    if(-not $json.version) { throw ($Label + ' 缺少 version 字段：' + $Path) }
    return ([string]$json.version).Trim()
}

function Assert-VersionEqual([string]$Label, [string]$Actual, [string]$Expected) {
    if(-not $Actual) { throw ($Label + ' 缺少版本号，无法确认与发布清单一致。') }
    $Actual = $Actual.Trim()
    $Expected = $Expected.Trim()
    try {
        $actualVersion = [version]$Actual
        $expectedVersion = [version]$Expected
    } catch {
        throw ($Label + ' 版本格式无法解析：' + $Actual + '（发布清单 ' + $Expected + '）。')
    }
    if($actualVersion -ne $expectedVersion) {
        throw ($Label + ' 版本为 ' + $Actual + '，与发布清单 ' + $Expected + ' 不一致，请等待本轮构建完成后打包。')
    }
}

function Resolve-ExistingFile([string]$Path, [string]$Label) {
    if(-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw ($Label + ' 不存在：' + $Path) }
    return (Resolve-Path -LiteralPath $Path).Path
}

# 所有版本校验都在创建目录、复制文件之前完成；任何一项不一致都不写产物。
$version = Read-JsonVersion (Join-Path $root 'desktop/tauri.conf.json') '桌面清单 desktop/tauri.conf.json'
Assert-VersionEqual '根 package.json' (Read-JsonVersion (Join-Path $root 'package.json') '根 package.json') $version
Assert-VersionEqual '扩展 package.json' (Read-JsonVersion (Join-Path $root 'extension/package.json') '扩展 package.json') $version

$managerPath = Resolve-ExistingFile $ManagerExe '管理器 EXE'
$managerVersion = (Get-Item -LiteralPath $managerPath).VersionInfo.FileVersion
Assert-VersionEqual '管理器 EXE FileVersion' $managerVersion $version

# 后台 EXE 用 --version 自报版本；只读输出，不接触资料目录，外层给它 10 秒上限。
$backendPath = Resolve-ExistingFile $BackendExe '后台 EXE'
try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $backendPath
    $psi.Arguments = '--version'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $backendProcess = [System.Diagnostics.Process]::Start($psi)
} catch {
    throw ('后台 EXE 无法执行 --version 检查（' + $backendPath + '）：' + $_.Exception.Message)
}
try {
    if(-not $backendProcess.WaitForExit(10000)) {
        try { $backendProcess.Kill() } catch {}
        throw ('后台 EXE --version 检查超时（10 秒），无法确认版本：' + $backendPath)
    }
    $backendExit = $backendProcess.ExitCode
    $backendOutput = ($backendProcess.StandardOutput.ReadToEnd() + "`n" + $backendProcess.StandardError.ReadToEnd()).Trim()
} finally { $backendProcess.Dispose() }
if($backendExit -ne 0) {
    throw ('后台 EXE --version 退出码为 ' + $backendExit + '，无法确认版本；输出：' + $backendOutput)
}
$backendMatch = [regex]::Match($backendOutput, '(?m)^\s*code-reader-backend\s+v?(\S+)\s*$')
if(-not $backendMatch.Success) {
    throw ('后台 EXE --version 输出无法识别（期望 code-reader-backend X.Y.Z）；实际输出：' + $backendOutput + '（' + $backendPath + '）')
}
Assert-VersionEqual '后台 EXE --version 输出' $backendMatch.Groups[1].Value $version

# VSIX 是 zip；按扩展目录内的 package.json 核对版本，兼容大小写与前后斜杠写法。
$vsixPath = Resolve-ExistingFile $Vsix 'VSIX'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$vsixVersion = $null
try {
    $vsixArchive = [IO.Compression.ZipFile]::OpenRead($vsixPath)
    try {
        $vsixEntries = @($vsixArchive.Entries | Where-Object { ($_.FullName -replace '\\','/') -match '^(?:.*/)?extension/package\.json$' })
        if($vsixEntries.Count -eq 0) {
            $vsixEntries = @($vsixArchive.Entries | Where-Object { ($_.FullName -replace '\\','/') -match '^/?package\.json$' })
        }
        if($vsixEntries.Count -eq 0) { throw '压缩包内找不到 extension/package.json' }
        $reader = New-Object System.IO.StreamReader($vsixEntries[0].Open(), [Text.Encoding]::UTF8)
        try { $vsixText = $reader.ReadToEnd() } finally { $reader.Dispose() }
        try { $vsixJson = $vsixText | ConvertFrom-Json }
        catch { throw ('extension/package.json 不是有效的 JSON：' + $_.Exception.Message) }
        if(-not $vsixJson.version) { throw 'extension/package.json 缺少 version 字段' }
        $vsixVersion = [string]$vsixJson.version
    } finally { $vsixArchive.Dispose() }
} catch {
    throw ('VSIX 版本读取失败（' + $vsixPath + '）：' + $_.Exception.Message)
}
Assert-VersionEqual 'VSIX 内 extension/package.json' $vsixVersion $version

$bundle = Join-Path $root ('artifacts/code-reader-desktop-' + $version)
New-Item -ItemType Directory -Path $bundle -Force | Out-Null
$files = [ordered]@{
    'code-reader-manager.exe' = $managerPath
    'code-reader-backend.exe' = $backendPath
    'code-reader.vsix' = $vsixPath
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
