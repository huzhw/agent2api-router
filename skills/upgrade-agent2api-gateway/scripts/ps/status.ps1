# ----------------------------------------------------------------------------
# Phase 1 (read-only): snapshot of the laptop gateway and of the latest release.
#
# Changes nothing on disk. Talks to the laptop only through GET requests
# (/health, /api/panel/status, /api/accounts, /api/plugins, GitHub metadata
# and the published checksum file).
# ----------------------------------------------------------------------------
param([string]$CfgJsonPath)
. (Join-Path $PSScriptRoot 'invoke-remote.ps1')

function Invoke-StatusBody {
    param($a)
    $port = [int]$a.port
    $r = [ordered]@{}
    $r.ok = $true
    $r.computer = $env:COMPUTERNAME

    $svc = Get-Service -Name ([string]$a.service)
    $r.serviceStatus = [string]$svc.Status
    $r.startType = [string]$svc.StartType
    $r.listenPid = Get-ListenPid -Port $port

    $exePath = Join-Path ([string]$a.appDir) 'agent2api-server.exe'
    $r.exeSha = ''
    $r.exeSize = 0
    if (Test-Path -LiteralPath $exePath) {
        $r.exeSha = Get-Sha256 -Path $exePath
        $r.exeSize = (Get-Item -LiteralPath $exePath).Length
    }
    $uiPath = Join-Path ([string]$a.appDir) 'ui'
    $r.uiFileCount = 0
    if (Test-Path -LiteralPath $uiPath) {
        $r.uiFileCount = @(Get-ChildItem -LiteralPath $uiPath -Recurse -File).Count
    }

    $key = Read-GatewayKey -KeyFile ([string]$a.keyFile) -KeyName ([string]$a.keyName)
    $r.keyFound = ($key -ne '')
    $r.panelVersion = ''
    $r.accountCount = 0
    $r.packs = @()
    $r.pendingPacks = @()
    $r.hostReady = $false
    $r.apiError = ''
    if ($r.listenPid -gt 0) {
        try {
            $r.panelVersion = Get-PanelVersion -Port $port
        } catch {
            $r.apiError = [string]$_.Exception.Message
        }
        if (($key -ne '') -and ($r.apiError -eq '')) {
            try {
                $r.accountCount = Get-AccountCount -Port $port -Key $key
                $state = Get-PluginState -Port $port -Key $key
                $r.hostReady = [bool]$state.hostReady
                $r.pendingPacks = @($state.pending)
                $r.packs = @($state.packs)
            } catch {
                $r.apiError = [string]$_.Exception.Message
            }
        }
    }

    $r.backups = @()
    foreach ($dir in @(Get-GatewayBackupDirs -BackupsRoot ([string]$a.backupsRoot))) {
        $r.backups += [string]$dir.Name
    }
    $r.freeGB = 0
    try { $r.freeGB = Get-FreeGB -Path ([string]$a.backupsRoot) } catch { $r.freeGB = 0 }
    $r.routerHealthOk = Get-RouterHealthOk -Port ([int]$a.routerPort)

    $r.release = $null
    $r.releaseError = ''
    try {
        $r.release = Get-ReleaseInfo -Repo ([string]$a.releaseRepo) -AssetName ([string]$a.assetName) -WantVersion ([string]$a.wantVersion)
    } catch {
        $r.releaseError = [string]$_.Exception.Message
    }
    return [PSCustomObject]$r
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    try {
        $result = Invoke-LaptopPhase -CfgJsonPath $CfgJsonPath -PhaseName 'status' -Body ${function:Invoke-StatusBody}
        Emit-PhaseResult -Result $result
    } catch {
        Emit-PhaseFailure -PhaseName 'status' -Message ([string]$_.Exception.Message)
    }
}
