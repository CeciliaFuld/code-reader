param([string]$ManagerExe,[string]$DataDir,[string]$BackendExe,[string]$ShortcutPath)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
function Quote-Arg([string]$Value) {
    # 快捷方式的 Arguments 仍按 Windows 命令行解析。引号前的反斜杠成对翻倍；
    # 值末尾的反斜杠紧邻闭合引号，也必须翻倍，否则 \" 会被当成转义引号吞掉后续参数。
    $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}
if(-not $ManagerExe) {
    $portable = Join-Path $root 'code-reader-manager.exe'
    if(Test-Path -LiteralPath $portable) { $ManagerExe = $portable }
    else {
        $version = (Get-Content -LiteralPath (Join-Path $root 'desktop/tauri.conf.json') -Raw | ConvertFrom-Json).version
        $ManagerExe = Join-Path $root ('artifacts/code-reader-desktop-' + $version + '/code-reader-manager.exe')
    }
}
$target = (Resolve-Path -LiteralPath $ManagerExe).Path
if([IO.Path]::GetFileName($target) -ne 'code-reader-manager.exe') { throw '请选择 Code Reader 管理器程序。' }
if(-not $ShortcutPath) {
    $desktop = [Environment]::GetFolderPath('Desktop')
    if(-not $desktop) { throw '找不到当前用户的桌面目录。' }
    $ShortcutPath = Join-Path $desktop 'Code Reader 代码伴读.lnk'
}
if([IO.Path]::GetExtension($ShortcutPath) -ne '.lnk') { throw '快捷方式必须使用 .lnk 扩展名。' }
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
if((Test-Path -LiteralPath $shortcutPath) -and [IO.Path]::GetFileName($shortcut.TargetPath) -ne 'code-reader-manager.exe') {
    throw '桌面存在同名的其他快捷方式，已保留。'
}
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = Split-Path -Parent $target
$shortcut.Arguments = ''
if($DataDir) {
    if($DataDir -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)') { throw '资料目录需要绝对路径。' }
    if(-not $BackendExe) { $BackendExe = Join-Path $shortcut.WorkingDirectory 'code-reader-backend.exe' }
    $backend = (Resolve-Path -LiteralPath $BackendExe).Path
    if([IO.Path]::GetFileName($backend) -ne 'code-reader-backend.exe') { throw '请选择 Code Reader 后台程序。' }
    # 明确指定两条路径时，管理器可跳过不可访问的默认引导目录。
    $shortcut.Arguments = '--data-dir ' + (Quote-Arg $DataDir) + ' --backend ' + (Quote-Arg $backend)
}
$shortcut.Description = 'Code Reader 项目内代码伴读 · 知识、对话与 AI 管理器'
$icon = Join-Path $shortcut.WorkingDirectory 'code-reader.ico'
if(Test-Path -LiteralPath $icon) { $shortcut.IconLocation = $icon + ',0' }
elseif(-not $shortcut.IconLocation) { $shortcut.IconLocation = $target + ',0' }
$shortcut.Save()
$saved = $shell.CreateShortcut($shortcutPath)
if($saved.TargetPath -ne $target) { throw '快捷方式保存后的目标与预期不符。' }
[pscustomobject]@{Shortcut=$shortcutPath;Target=$saved.TargetPath;Arguments=$saved.Arguments;WorkingDirectory=$saved.WorkingDirectory;Icon=$saved.IconLocation}
