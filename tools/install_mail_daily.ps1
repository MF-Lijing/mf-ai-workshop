$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$name = 'IdmonAI-Mail-0900'
$node = (Get-Command node.exe).Source
$argsLine = 'tools/mail_daily.mjs --live'
if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'mail_daily.mjs'))) { throw 'Missing mail_daily.mjs' }
$action = New-ScheduledTaskAction -Execute $node -WorkingDirectory $root -Argument $argsLine
$trigger = New-ScheduledTaskTrigger -Daily -At '09:00'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 75) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
if (!(Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $name)) {
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings | Out-Null
}
$task = Get-ScheduledTask -TaskPath '\' -TaskName $name
$next = (Get-ScheduledTaskInfo -InputObject $task).NextRunTime
if ($task.Actions.Execute -ne $node -or $task.Actions.Arguments -ne $argsLine -or $task.Actions.WorkingDirectory -ne $root -or $task.Triggers.DaysInterval -ne 1 -or $next.ToString('HH:mm') -ne '09:00' -or $task.State -eq 'Disabled') {
    throw 'Unexpected task configuration. Check Task Scheduler.'
}
Write-Output "$name $($task.State) next=$($next.ToString('yyyy-MM-dd HH:mm'))"
