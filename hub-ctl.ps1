param(
    [Parameter(Position = 0)]
    [ValidateSet("start", "stop", "restart", "status", "foreground")]
    [string]$Action = "status",
    [string]$BindHost = "127.0.0.1",
    [int]$PortalPort = 8817,
    [int]$WbPort = 8814,
    [int]$QdPort = 8812,
    [int]$TraePort = 8813,
    [switch]$Lan
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
$PyExe     = Join-Path $RootDir ".venv\Scripts\python.exe"
$DataDir   = Join-Path $RootDir "data"
$LogDir    = Join-Path $RootDir "logs"
$PidFile   = Join-Path $DataDir "hub.pid"
$StdoutLog = Join-Path $LogDir "hub.stdout.log"
$StderrLog = Join-Path $LogDir "hub.stderr.log"

if (-not (Test-Path $PyExe)) {
    throw "Python venv not found: $PyExe"
}

New-Item -ItemType Directory -Force -Path $DataDir, $LogDir | Out-Null

function Get-HubProcesses {
    $procs = Get-CimInstance Win32_Process -Filter "Name LIKE 'python%'" -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -match 'hub\.server' -and $_.CommandLine -match "--portal-port\s+$PortalPort"
    }
    return @($procs)
}

function Test-PortListening([int]$Port) {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    return [bool]$conns
}

function Build-ServerArgString {
    $effectiveHost = if ($Lan) { "0.0.0.0" } else { $BindHost }
    $parts = @(
        "-m", "hub.server",
        "--host", $effectiveHost,
        "--wb-port", "$WbPort",
        "--qd-port", "$QdPort",
        "--trae-port", "$TraePort",
        "--portal-port", "$PortalPort"
    )
    if ($Lan) {
        $parts += @("--wb-args=--lan", "--qd-args=--lan", "--trae-args=--lan")
    }
    return ($parts -join " ")
}

function Do-Start {
    $existing = Get-HubProcesses
    if ($existing.Count -gt 0) {
        Write-Host "[hub] Already running (PID $($existing[0].ProcessId))."
        Do-Status
        return
    }

    foreach ($p in @($PortalPort, $WbPort, $QdPort, $TraePort)) {
        if (Test-PortListening $p) {
            throw "Port $p is already in use. Stop the conflicting process or change port."
        }
    }

    if (Test-Path $StdoutLog) { Remove-Item $StdoutLog -Force -ErrorAction SilentlyContinue }
    if (Test-Path $StderrLog) { Remove-Item $StderrLog -Force -ErrorAction SilentlyContinue }

    $argStr = Build-ServerArgString
    $cmdInner = "set `"HUB_DATA_ROOT=$DataDir`" && set `"PYTHONUNBUFFERED=1`" && set `"PYTHONIOENCODING=utf-8`" && `"$PyExe`" $argStr 1>`"$StdoutLog`" 2>`"$StderrLog`""
    $cmdLine = "cmd.exe /c `"$cmdInner`""

    $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
    $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $cmdLine
        CurrentDirectory = $RootDir
        ProcessStartupInformation = $startup
    }
    if ($res.ReturnValue -ne 0) {
        throw "Win32_Process.Create failed with ReturnValue=$($res.ReturnValue)"
    }

    $healthUrl = "http://127.0.0.1:$PortalPort/api/hub/health"
    $deadline = (Get-Date).AddSeconds(35)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2 -ErrorAction Stop
            if ($resp.ok -eq $true) {
                $ready = $true
                break
            }
        } catch {
            Start-Sleep -Milliseconds 500
        }
    }

    $running = Get-HubProcesses
    if (-not $ready -or $running.Count -eq 0) {
        Write-Host "[hub] Failed to start or timed out waiting for $healthUrl"
        if (Test-Path $StdoutLog) { Get-Content $StdoutLog -Tail 30 }
        if (Test-Path $StderrLog) { Get-Content $StderrLog -Tail 30 }
        exit 1
    }

    $mainPid = ($running | Sort-Object ProcessId -Descending | Select-Object -First 1).ProcessId
    Set-Content -Path $PidFile -Value $mainPid -Encoding ASCII

    Write-Host "[hub] Started successfully (PID $($running.ProcessId -join ', '))."
    Do-Status
}

function Do-Stop {
    $running = Get-HubProcesses
    if ($running.Count -eq 0) {
        Write-Host "[hub] Not running."
        if (Test-Path $PidFile) { Remove-Item $PidFile -Force -ErrorAction SilentlyContinue }
        return
    }
    $pids = @($running | ForEach-Object { $_.ProcessId })
    foreach ($id in ($pids | Sort-Object -Descending)) {
        Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 1
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    Write-Host "[hub] Stopped PID(s): $($pids -join ', ')."
}

function Do-Status {
    $running = Get-HubProcesses
    if ($running.Count -gt 0) {
        Write-Host "[hub] Process : RUNNING (PID $($running.ProcessId -join ', '))"
    } else {
        Write-Host "[hub] Process : NOT RUNNING"
    }
    foreach ($pair in @(
        @("portal", $PortalPort),
        @("wb", $WbPort),
        @("qd", $QdPort),
        @("trae", $TraePort)
    )) {
        $name = $pair[0]
        $port = $pair[1]
        $listening = Test-PortListening $port
        Write-Host ("[hub] Port {0,-6} ({1}): {2}" -f $port, $name, $(if ($listening) { "LISTENING" } else { "CLOSED" }))
    }
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$PortalPort/api/hub/health" -TimeoutSec 3 -ErrorAction Stop
        Write-Host ("[hub] Health  : ok={0}, version={1}, engines={2}" -f $health.ok, $health.version, ($health.engines | ConvertTo-Json -Compress))
    } catch {
        Write-Host "[hub] Health  : unreachable ($($_.Exception.Message))"
    }
}

function Do-Foreground {
    $env:HUB_DATA_ROOT = $DataDir
    $env:PYTHONUNBUFFERED = "1"
    $env:PYTHONIOENCODING = "utf-8"
    $effectiveHost = if ($Lan) { "0.0.0.0" } else { $BindHost }
    $argsList = @(
        "-m", "hub.server",
        "--host", $effectiveHost,
        "--wb-port", "$WbPort",
        "--qd-port", "$QdPort",
        "--trae-port", "$TraePort",
        "--portal-port", "$PortalPort"
    )
    if ($Lan) {
        $argsList += @("--wb-args=--lan", "--qd-args=--lan", "--trae-args=--lan")
    }
    Push-Location $RootDir
    try {
        & $PyExe @argsList
    } finally {
        Pop-Location
    }
}

switch ($Action) {
    "start"      { Do-Start }
    "stop"       { Do-Stop }
    "restart"    { Do-Stop; Do-Start }
    "status"     { Do-Status }
    "foreground" { Do-Foreground }
}


