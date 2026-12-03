param(
    [Parameter(Mandatory=$true)][string]$ManagerExe,
    [Parameter(Mandatory=$true)][string]$BackendExe,
    [Parameter(Mandatory=$true)][string]$DataDir
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$manager = (Resolve-Path -LiteralPath $ManagerExe).Path
$backend = (Resolve-Path -LiteralPath $BackendExe).Path
if(-not [IO.Path]::IsPathFullyQualified($DataDir)) { throw '启动检查的资料目录需要绝对路径。' }
$data = [IO.Path]::GetFullPath($DataDir)
if(Get-Process -Name 'code-reader-manager' -ErrorAction SilentlyContinue) {
    throw '请先关闭已打开的管理器，避免把单实例转发误判为启动成功。'
}
$logs = Join-Path $root '.tools/manager-tests'
New-Item -ItemType Directory -Path $logs -Force | Out-Null
$id = [Guid]::NewGuid().ToString('N')
$stderr = Join-Path $logs ($id + '.stderr.txt')
$stdout = Join-Path $logs ($id + '.stdout.txt')
$started = [DateTime]::UtcNow
$arguments = '--startup-check --data-dir "' + $data + '" --backend "' + $backend + '"'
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
$record = [ordered]@{ManagerExe=$manager;BackendExe=$backend;ExitCode=$process.ExitCode;StartedUtc=$started.ToString('o');Result=$result}
$version = (Get-Content -LiteralPath (Join-Path $root 'desktop/tauri.conf.json') -Raw | ConvertFrom-Json).version
$record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $root ('artifacts/manager-startup-smoke-' + $version + '.json')) -Encoding UTF8
$result | ConvertTo-Json -Depth 4
