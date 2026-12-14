param(
    [Parameter(Mandatory=$true)][string]$ManagerExe,
    [Parameter(Mandatory=$true)][string]$BackendExe,
    [Parameter(Mandatory=$true)][string]$DataDir
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
function Quote-Arg([string]$Value) {
    # Windows 命令行按 CommandLineToArgvW 规则解析：引号前的反斜杠要成对翻倍；
    # 值末尾的反斜杠紧邻闭合引号，也必须翻倍，否则 \" 会被当成转义引号吞掉后续参数。
    $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}
$manager = (Resolve-Path -LiteralPath $ManagerExe).Path
$backend = (Resolve-Path -LiteralPath $BackendExe).Path
$managerVersion = (Get-Item -LiteralPath $manager).VersionInfo.FileVersion
if(-not $managerVersion -or [version]$managerVersion -lt [version]'0.2.6') {
    throw '独立隐藏诊断需要 0.2.6 或更新的管理器，旧版本可能转发到已有窗口。'
}
if(-not [IO.Path]::IsPathFullyQualified($DataDir)) { throw '启动检查的资料目录需要绝对路径。' }
$data = [IO.Path]::GetFullPath($DataDir)
$logs = Join-Path $root '.tools/manager-tests'
New-Item -ItemType Directory -Path $logs -Force | Out-Null
$id = [Guid]::NewGuid().ToString('N')
$stderr = Join-Path $logs ($id + '.stderr.txt')
$stdout = Join-Path $logs ($id + '.stdout.txt')
$started = [DateTime]::UtcNow
$arguments = '--startup-check --data-dir ' + (Quote-Arg $data) + ' --backend ' + (Quote-Arg $backend)
$process = Start-Process -FilePath $manager -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardError $stderr -RedirectStandardOutput $stdout
if(-not $process.WaitForExit(35000)) {
    # 只结束本次检查窗口，保留可能已被其他客户端共用的后台。
    $process.Kill()
    throw ('启动检查超时；日志：' + $stderr)
}
if($process.ExitCode -ne 0) {
    $stream = [IO.File]::Open($stderr,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite)
    $reader = [IO.StreamReader]::new($stream,[Text.Encoding]::UTF8)
    try{$detail = $reader.ReadToEnd()}finally{$reader.Dispose()}
    throw ('启动检查失败，退出码 ' + $process.ExitCode + "`n" + $detail)
}
$resultPath = Join-Path $data 'manager-startup-check.json'
if(-not (Test-Path -LiteralPath $resultPath) -or (Get-Item -LiteralPath $resultPath).LastWriteTimeUtc -lt $started) {
    throw '程序退出但没有本次界面完成记录，不能判定启动成功。'
}
$result = Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json
if(-not $result.nativeWindowCreated -or -not $result.frontendExecuted -or -not $result.knowledgePageLoaded -or -not $result.backendConnected -or $result.error) {
    throw '原生窗口、前端执行或后台连接未全部通过。'
}
if($result.processId -ne $process.Id -or -not $result.catalogRpcPassed -or -not $result.usageRpcPassed) {
    throw '完成记录不是本次独立进程，或模型目录/额度原生 RPC 未通过。'
}
$record = [ordered]@{ManagerExe=$manager;BackendExe=$backend;ExitCode=$process.ExitCode;StartedUtc=$started.ToString('o');Result=$result}
$version = (Get-Content -LiteralPath (Join-Path $root 'desktop/tauri.conf.json') -Raw | ConvertFrom-Json).version
$record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $root ('artifacts/manager-startup-smoke-' + $version + '.json')) -Encoding UTF8
$result | ConvertTo-Json -Depth 4
