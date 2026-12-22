# 校准力·铭方AI 改名收尾脚本（关闭 AI 会话后双击 改名收尾.bat 运行）
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$parent = Split-Path $root -Parent
$oldName = Split-Path $root -Leaf
$newName = '校准力·铭方AI'

Write-Host "== 第1步：停止 bot =="
$stopBat = Join-Path $root 'stop_bot.bat'
if (Test-Path $stopBat) { & $stopBat 2>$null | Out-Null }
Start-Sleep -Seconds 3

Write-Host "== 第2步：重命名根目录 =="
if ($oldName -eq $newName) {
  Write-Host '目录已经是新名字，跳过'
} else {
  try {
    Rename-Item -LiteralPath $root -NewName $newName
    $root = Join-Path $parent $newName
    Write-Host "OK: $root"
  } catch {
    Write-Host "改名失败：$_"
    Write-Host '请关闭所有打开了该目录的窗口（资源管理器/cmd/编辑器/终端）后重新运行本脚本；若仍失败，重启电脑后立即运行本脚本。'
    Read-Host '按回车退出'
    exit 1
  }
}

Write-Host "== 第3步：注册计划任务（新路径 IdmonAI-Mail-*） =="
$node = 'C:\nvm4w\nodejs\node.exe'
$t1 = New-ScheduledTaskAction -Execute $node -Argument 'tools/mail_daily.mjs --live' -WorkingDirectory $root
$tr1 = New-ScheduledTaskTrigger -Daily -At ([datetime]'2026-12-16 09:00')
$s1 = New-ScheduledTaskSettingsSet -ExecutionTimeLimit '1:15:00' -StartWhenAvailable
Register-ScheduledTask -TaskName 'IdmonAI-Mail-0900' -Action $t1 -Trigger $tr1 -Settings $s1 -Force | Out-Null

$t2 = New-ScheduledTaskAction -Execute $node -Argument 'tools/mail_daily.mjs --poll --live' -WorkingDirectory $root
$tr2 = New-ScheduledTaskTrigger -Once -At ([datetime]'2026-12-16 18:00') -RepetitionInterval (New-TimeSpan -Hours 2) -RepetitionDuration (New-TimeSpan -Days 3650)
$s2 = New-ScheduledTaskSettingsSet -ExecutionTimeLimit '0:45:00' -StartWhenAvailable
Register-ScheduledTask -TaskName 'IdmonAI-Mail-Poll' -Action $t2 -Trigger $tr2 -Settings $s2 -Force | Out-Null

Write-Host "== 第4步：删除旧计划任务 CUBIC-Workshop-Mail-* =="
Unregister-ScheduledTask -TaskName 'CUBIC-Workshop-Mail-0900' -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'CUBIC-Workshop-Mail-Poll' -Confirm:$false -ErrorAction SilentlyContinue

Write-Host "== 第5步：启动 bot =="
Start-Process -FilePath (Join-Path $root 'run_bot.bat') -WorkingDirectory $root
Write-Host ''
Write-Host '全部完成：目录已改名、bot 已在新路径启动、计划任务已切换为 IdmonAI-Mail-*。'
Read-Host '按回车关闭窗口'