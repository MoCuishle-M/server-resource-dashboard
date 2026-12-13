# Register the local sync using the signed-in Windows account that owns the VPN session.
param(
    [string]$Runtime = (Join-Path $env:LOCALAPPDATA 'ServerScheduleSync'),
    [string]$Python = (Get-Command python.exe -ErrorAction Stop).Source
)

$ErrorActionPreference = 'Stop'
$script = Join-Path $Runtime 'windows_sync.py'
$action = New-ScheduledTaskAction -Execute $Python -Argument ('"' + $script + '"') -WorkingDirectory $Runtime
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$timer = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(30) -RepetitionInterval (New-TimeSpan -Minutes 30)
$login = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
$task = @{
    TaskName = 'ServerScheduleSync'
    Action = $action
    Trigger = @($timer, $login)
    Principal = $principal
    Settings = $settings
    Description = 'Pull website schedules and push changed snapshots to configured servers.'
    Force = $true
}
Register-ScheduledTask @task
