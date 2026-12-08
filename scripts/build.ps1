param([ValidateSet('build','test','check')][string]$Task='build',[switch]$Release,[string]$TestFilter='')
$ErrorActionPreference='Stop'
$projectRoot=Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
$localCargo=Join-Path $projectRoot '.tools\cargo'
$localRustup=Join-Path $projectRoot '.tools\rustup'
if(Test-Path -LiteralPath (Join-Path $localCargo 'bin\cargo.exe')) {
    $env:CARGO_HOME=$localCargo
    $env:RUSTUP_HOME=$localRustup
    $env:PATH=(Join-Path $localCargo 'bin')+';'+$env:PATH
}
if(-not(Get-Command cargo -ErrorAction SilentlyContinue)){throw '未找到Rust。请按README准备工具链；此脚本不安装全局软件。'}
# 构建也限制并发；仅当前进程调整环境，不修改系统PATH或VS配置。
$env:CARGO_BUILD_JOBS='2'
$buildTemp=Join-Path $projectRoot '.tools\build-tmp'
New-Item -ItemType Directory -Path $buildTemp -Force | Out-Null
# MSVC可能使用用户TEMP的8.3别名；项目内临时目录可避免受限宿主的别名权限问题。
$env:TEMP=$buildTemp
$env:TMP=$buildTemp
$vswhere='C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe'
if(Test-Path -LiteralPath $vswhere){
    $install=(& $vswhere -all -products '*' -property installationPath | Select-Object -First 1)
    if($install){
        $msvcRoot=Join-Path $install 'VC\Tools\MSVC'
        if(Test-Path -LiteralPath $msvcRoot){
            $msvc=Get-ChildItem -LiteralPath $msvcRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1
            $sdkRoot='C:\Program Files (x86)\Windows Kits\10'
            $sdk=Get-ChildItem -LiteralPath (Join-Path $sdkRoot 'Lib') -Directory | Sort-Object Name -Descending | Select-Object -First 1
            if($msvc -and $sdk){
                $env:PATH=(Join-Path $msvc.FullName 'bin\Hostx64\x64')+';'+$env:PATH
                $env:INCLUDE=(Join-Path $msvc.FullName 'include')+';'+(Join-Path $sdkRoot ('Include\'+$sdk.Name+'\ucrt'))+';'+(Join-Path $sdkRoot ('Include\'+$sdk.Name+'\shared'))+';'+(Join-Path $sdkRoot ('Include\'+$sdk.Name+'\um'))
                $env:LIB=(Join-Path $msvc.FullName 'lib\x64')+';'+(Join-Path $sdk.FullName 'ucrt\x64')+';'+(Join-Path $sdk.FullName 'um\x64')
            }
        }
    }
}
$cargoArgs=@($Task,'--workspace')
if($Release){
    $cargoArgs+='--release'
    $remap='--remap-path-prefix='+$projectRoot+'=/code-reader'
    if($env:CARGO_ENCODED_RUSTFLAGS){
        if(($env:CARGO_ENCODED_RUSTFLAGS -split [char]31) -notcontains $remap){$env:CARGO_ENCODED_RUSTFLAGS += [char]31 + $remap}
    }
    elseif($env:RUSTFLAGS){if(-not $env:RUSTFLAGS.Contains($remap)){$env:RUSTFLAGS += ' "'+$remap+'"'}}
    else{$env:CARGO_ENCODED_RUSTFLAGS=$remap}
}
$cargoArgs+='--locked'
if($Task -eq 'test' -and $TestFilter){$cargoArgs+=$TestFilter}
& cargo @cargoArgs
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
if($Task -eq 'build'){
    $profile=if($Release){'release'}else{'debug'}
    New-Item -ItemType Directory -Path (Join-Path $projectRoot 'extension\bin') -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $projectRoot ('target\'+$profile+'\code-reader-backend.exe')) -Destination (Join-Path $projectRoot 'extension\bin\code-reader-backend.exe') -Force
    & npm --prefix extension run build
    exit $LASTEXITCODE
}
