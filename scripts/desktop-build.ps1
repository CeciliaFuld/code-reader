param(
    [ValidateSet('check','build','stage')][string]$Task = 'build',
    [string]$BackendExe,
    [string]$Vsix,
    [string]$ManagerExe
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

if($Task -eq 'stage') {
    if(-not $ManagerExe) { $ManagerExe = Join-Path $root 'desktop/target/release/code-reader-manager.exe' }
    if(-not $BackendExe -or -not $Vsix) {
        throw '打包需要指定本轮构建的 -BackendExe 和 -Vsix。'
    }
    if([IO.Path]::GetExtension($Vsix) -ne '.vsix') {
        throw '请选择 VS Code 扩展安装包。'
    }
    & (Join-Path $PSScriptRoot 'package-release.ps1') -ManagerExe $ManagerExe -BackendExe $BackendExe -Vsix $Vsix
    return
}

# 优先使用项目内已经准备好的工具链；环境调整仅影响此脚本的子进程。
$tools = Join-Path $root '.tools'
$rust = Join-Path $tools 'rustup/toolchains/stable-x86_64-pc-windows-msvc/bin'
$cargo = if(Test-Path -LiteralPath (Join-Path $rust 'cargo.exe')) {
    $env:RUSTC = Join-Path $rust 'rustc.exe'
    $env:CARGO_HOME = Join-Path $tools 'cargo'
    Join-Path $rust 'cargo.exe'
} else {
    (Get-Command cargo -ErrorAction Stop).Source
}
$env:CARGO_BUILD_JOBS = '2'
$temp = Join-Path $tools 'build-tmp'
New-Item -ItemType Directory -Path $temp -Force | Out-Null
$env:TEMP = $temp
$env:TMP = $temp

# 从普通 PowerShell 启动时，使用已安装的 MSVC 和 Windows SDK。
$programFilesX86 = [Environment]::GetFolderPath('ProgramFilesX86')
$vswhere = Join-Path $programFilesX86 'Microsoft Visual Studio/Installer/vswhere.exe'
if(-not $env:VCToolsInstallDir -and (Test-Path -LiteralPath $vswhere)) {
    $install = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if($install) {
        $msvc = Get-ChildItem -LiteralPath (Join-Path $install 'VC/Tools/MSVC') -Directory |
            Sort-Object Name -Descending | Select-Object -First 1
        $sdkRoot = Join-Path $programFilesX86 'Windows Kits/10'
        $sdk = Get-ChildItem -LiteralPath (Join-Path $sdkRoot 'Lib') -Directory |
            Sort-Object Name -Descending | Select-Object -First 1
        $env:PATH = ((Join-Path $msvc.FullName 'bin/Hostx64/x64'), (Join-Path $sdkRoot ('bin/' + $sdk.Name + '/x64')), $env:PATH) -join ';'
        $headers = @('ucrt', 'shared', 'um', 'winrt') | ForEach-Object { Join-Path $sdkRoot ('Include/' + $sdk.Name + '/' + $_) }
        $env:INCLUDE = (@((Join-Path $msvc.FullName 'include')) + $headers) -join ';'
        $libraries = @('ucrt', 'um') | ForEach-Object { Join-Path $sdk.FullName ($_ + '/x64') }
        $env:LIB = (@((Join-Path $msvc.FullName 'lib/x64')) + $libraries) -join ';'
    }
}
$remap = '--remap-path-prefix=' + $root + '=/code-reader'
if($env:CARGO_ENCODED_RUSTFLAGS) {
    if(($env:CARGO_ENCODED_RUSTFLAGS -split [char]31) -notcontains $remap) { $env:CARGO_ENCODED_RUSTFLAGS += [char]31 + $remap }
}
elseif($env:RUSTFLAGS) { if(-not $env:RUSTFLAGS.Contains($remap)) { $env:RUSTFLAGS += ' "' + $remap + '"' } }
else { $env:CARGO_ENCODED_RUSTFLAGS = $remap }
& $cargo $Task --manifest-path (Join-Path $root 'desktop/Cargo.toml') --release --locked
if($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
