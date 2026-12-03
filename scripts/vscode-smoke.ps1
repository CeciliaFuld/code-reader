param([string]$CodeExe='')
$ErrorActionPreference='Stop'
$projectRoot=Split-Path -Parent $PSScriptRoot
$extensionRoot=Join-Path $projectRoot 'extension'
$smokeRoot=Join-Path $extensionRoot 'dist\smoke'
if(-not $CodeExe){
    $shim=(Get-Command code.cmd -ErrorAction Stop).Source
    $CodeExe=Join-Path (Split-Path -Parent (Split-Path -Parent $shim)) 'Code.exe'
}
if(-not(Test-Path -LiteralPath $CodeExe)){throw '指定本机已有的Code.exe路径'}
if(-not(Test-Path -LiteralPath (Join-Path $extensionRoot 'bin\code-reader-backend.exe'))){throw '先运行build.ps1生成后台'}
New-Item -ItemType Directory -Path $smokeRoot,(Join-Path $smokeRoot 'fixture'),(Join-Path $smokeRoot 'extensions') -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $extensionRoot 'test\host-smoke.cjs') -Destination (Join-Path $smokeRoot 'host-test.cjs') -Force
Set-Content -LiteralPath (Join-Path $smokeRoot 'fixture\sample.py') -Value "def add(left, right):`n    return left + right`n`nprint(add(1, 2))`n" -Encoding utf8
# 使用独立profile与空扩展目录，保留日常窗口与已安装扩展的状态。
$arguments=@('--extensionDevelopmentPath="'+$extensionRoot+'"','--extensionTestsPath="'+(Join-Path $smokeRoot 'host-test.cjs')+'"',
    '--user-data-dir="'+(Join-Path $smokeRoot 'profile')+'"','--extensions-dir="'+(Join-Path $smokeRoot 'extensions')+'"',
    '--disable-workspace-trust','--skip-welcome','--skip-release-notes','--new-window','"'+(Join-Path $smokeRoot 'fixture')+'"')
$testProcess=Start-Process -FilePath $CodeExe -ArgumentList $arguments -WindowStyle Hidden -PassThru
if(-not $testProcess.WaitForExit(120000)) { $testProcess.Kill($true); throw 'VSCode smoke超过120秒' }
if($testProcess.ExitCode -ne 0){exit $testProcess.ExitCode}
Get-Content -LiteralPath (Join-Path $smokeRoot 'result.txt') -Raw
