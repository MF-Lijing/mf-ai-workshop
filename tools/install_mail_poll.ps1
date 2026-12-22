param([ValidateRange(15,1440)][int]$Minutes=120)
$ErrorActionPreference='Stop'
$name='IdmonAI-Mail-Poll'
$root=Split-Path -Parent $PSScriptRoot
$daily=Get-ScheduledTask -TaskName 'IdmonAI-Mail-0900' -ErrorAction Stop
if ($daily.Actions.WorkingDirectory -ne $root) { throw 'Daily task path mismatch' }
$action=New-ScheduledTaskAction -Execute $daily.Actions.Execute -WorkingDirectory $root -Argument 'tools/mail_daily.mjs --poll --live'
$trigger=New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddDays(1) -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
$trigger.StartBoundary=(Get-Date).Date.AddMinutes(([math]::Floor((Get-Date).TimeOfDay.TotalMinutes/$Minutes)+1)*$Minutes).ToString('s')
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 45) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$prior=Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $name
if ($prior -and ($prior.Actions.WorkingDirectory -ne $root -or $prior.Actions.Arguments -ne $action.Arguments)) { throw 'Existing task mismatch' }
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $daily.Principal -Force -ErrorAction Stop | Out-Null
$task=Get-ScheduledTask -TaskName $name -ErrorAction Stop
$next=($task | Get-ScheduledTaskInfo).NextRunTime
if ([Xml.XmlConvert]::ToTimeSpan($task.Triggers.Repetition.Interval).TotalMinutes -ne $Minutes -or $task.State -eq 'Disabled') { throw 'Check scheduling settings' }
Write-Output "$name $($task.State) every $Minutes minutes; next=$next"
