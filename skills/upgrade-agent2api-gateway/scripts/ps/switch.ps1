# ----------------------------------------------------------------------------
# Phase 3: stop -> back up database -> replace -> start -> verify, in ONE remote
# call so a dropped WinRM session cannot leave the laptop half upgraded.
#
# Any failure after the service stops restores exe / ui / database from the
# backup taken by the prepare phase and starts the old version again. A failure
# before the stop leaves the service untouched.
# ----------------------------------------------------------------------------
param([string]$CfgJsonPath)
. (Join-Path $PSScriptRoot 'invoke-remote.ps1')

function Invoke-SwitchBody {
    param($a)
    $serviceName = [string]$a.service
    $port = [int]$a.port
    $routerPort = [int]$a.routerPort
    $appDir = [string]$a.appDir
    $dataDir = [string]$a.dataDir
    $staged = [string]$a.stagedDir
    $backupDir = [string]$a.backupDir
    $target = [string]$a.targetVersion
    $stagedExeSha = ([string]$a.stagedExeSha).ToLower()
    $startedAt = Get-Date
    $stage = 'preflight'
    $stopRequested = $false
    $listenPidBefore = 0
    $listenPidAfter = 0
    $accountCountBefore = 0
    $log = @()
    try {
        $key = Read-GatewayKey -KeyFile ([string]$a.keyFile) -KeyName ([string]$a.keyName)
        if ($key -eq '') { throw 'gateway key not found; plugins and accounts cannot be verified after start' }
        $svc = Get-Service -Name $serviceName
        if ([string]$svc.Status -ne 'Running') { throw ('service is ' + [string]$svc.Status + '; upgrade requires Running') }
        $listenPidBefore = Get-ListenPid -Port $port
        if ($listenPidBefore -le 0) { throw 'nothing listens on the gateway port before upgrade' }

        $stagedExe = Join-Path $staged 'agent2api-server.exe'
        if (-not (Test-Path -LiteralPath $stagedExe)) { throw ('staged exe is missing: ' + $stagedExe) }
        if (-not (Test-Path -LiteralPath (Join-Path $staged 'ui\index.html'))) { throw 'staged ui is missing' }
        if (-not (Test-Path -LiteralPath (Join-Path $backupDir 'agent2api-server.exe'))) { throw 'backup exe is missing' }
        if ((Get-Sha256 -Path $stagedExe) -ne $stagedExeSha) { throw 'staged exe changed since prepare' }
        $accountCountBefore = Get-AccountCount -Port $port -Key $key
        $log += ('preflight ok, accounts before=' + [string]$accountCountBefore)

        $stage = 'stop'
        $stopRequested = $true
        Stop-Service -Name $serviceName -ErrorAction Stop
        Wait-ServiceState -Service $serviceName -State 'Stopped' -TimeoutSec 90
        $oldProcess = Get-Process -Id $listenPidBefore -ErrorAction SilentlyContinue
        if ($null -ne $oldProcess) {
            if (-not $oldProcess.WaitForExit(30000)) { throw 'old gateway process is still alive after the service stopped' }
        }
        if ((Get-ListenPid -Port $port) -gt 0) { throw 'gateway port is still listening after the service stopped' }
        $log += 'stopped'

        # The database is copied only now, with the writer gone: db + write-ahead log + shared memory.
        $stage = 'backup-db'
        $dbBackup = Join-Path $backupDir 'db'
        New-Item -ItemType Directory -Force -Path $dbBackup | Out-Null
        $dbCopied = @()
        foreach ($name in @('agent2api.db', 'agent2api.db-wal', 'agent2api.db-shm')) {
            $source = Join-Path $dataDir $name
            if (Test-Path -LiteralPath $source) {
                Copy-WithRetry -Source $source -Destination (Join-Path $dbBackup $name)
                $dbCopied += $name
            }
        }
        if ($dbCopied -notcontains 'agent2api.db') { throw 'agent2api.db not found in the data directory' }
        $log += ('db backed up: ' + ($dbCopied -join ','))

        $stage = 'replace'
        Copy-Item -LiteralPath $stagedExe -Destination (Join-Path $appDir 'agent2api-server.exe') -Force
        $liveUi = Assert-UnderRoot -Path (Join-Path $appDir 'ui') -Root $appDir
        $parking = Join-Path $appDir ('ui-old-' + (Get-Date -Format 'yyyyMMddHHmmss'))
        Move-Item -LiteralPath $liveUi -Destination $parking
        Copy-Item -LiteralPath (Join-Path $staged 'ui') -Destination $liveUi -Recurse -Force
        $oldUiSlot = Join-Path $backupDir 'ui-old'
        if (Test-Path -LiteralPath $oldUiSlot) {
            $null = Assert-UnderRoot -Path $oldUiSlot -Root $backupDir
            Remove-Item -LiteralPath $oldUiSlot -Recurse -Force
        }
        Move-Item -LiteralPath $parking -Destination $oldUiSlot
        $log += 'files replaced'

        $stage = 'verify-files'
        if ((Get-Sha256 -Path (Join-Path $appDir 'agent2api-server.exe')) -ne $stagedExeSha) {
            throw 'live exe hash does not match the staged package'
        }
        $liveUiCount = @(Get-ChildItem -LiteralPath $liveUi -Recurse -File).Count
        if ($liveUiCount -ne [int]$a.stagedUiCount) {
            throw ('live ui file count ' + [string]$liveUiCount + ' differs from staged ' + [string]$a.stagedUiCount)
        }
        $log += 'file hashes verified'

        $stage = 'start'
        Start-Service -Name $serviceName -ErrorAction Stop
        Wait-ServiceState -Service $serviceName -State 'Running' -TimeoutSec 120
        $listenPidAfter = Wait-ListenPid -Port $port -TimeoutSec 90
        if ($listenPidAfter -le 0) { throw 'gateway port is not listening after start' }
        # /health answers ok from an old process as well; only a changed process id proves the restart.
        if ($listenPidAfter -eq $listenPidBefore) { throw 'listen pid did not change; the old process is still serving' }

        $stage = 'health'
        if (-not (Wait-HealthOk -Port $port -TimeoutSec 90)) { throw 'health endpoint did not return status=ok' }

        $stage = 'plugins'
        $plugins = Wait-PluginsReady -Port $port -Key $key -TimeoutSec 150
        if (-not [bool]$plugins.ready) {
            throw ('plugins not ready: hostReady=' + [string]$plugins.hostReady + ' booting=' + [string]$plugins.booting + ' pending=' + (@($plugins.pending) -join ','))
        }

        $stage = 'version'
        $panelVersion = Get-PanelVersion -Port $port
        if ($panelVersion -ne $target) { throw ('panel reports version ' + $panelVersion + ', expected ' + $target) }

        $stage = 'accounts'
        $accountCountAfter = Get-AccountCount -Port $port -Key $key
        if (($accountCountBefore -gt 0) -and ($accountCountAfter -lt $accountCountBefore)) {
            throw ('account count dropped from ' + [string]$accountCountBefore + ' to ' + [string]$accountCountAfter)
        }

        return [PSCustomObject]@{
            ok                 = $true
            stage              = $stage
            error              = ''
            serviceTouched     = $stopRequested
            rolledBack         = $false
            rollbackError      = ''
            rollbackVersion    = ''
            listenPidBefore    = $listenPidBefore
            listenPidAfter     = $listenPidAfter
            panelVersion       = $panelVersion
            accountCountBefore = $accountCountBefore
            accountCountAfter  = $accountCountAfter
            hostReady          = [bool]$plugins.hostReady
            packCount          = [int]$plugins.packCount
            pendingPacks       = @($plugins.pending)
            routerHealthOk     = (Get-RouterHealthOk -Port $routerPort)
            log                = $log
            seconds            = [Math]::Round(((Get-Date) - $startedAt).TotalSeconds, 1)
        }
    } catch {
        $failure = [string]$_.Exception.Message
        $rolledBack = $false
        $rollbackError = ''
        $rollbackVersion = ''
        if ($stopRequested) {
            try {
                # The database is restored together with the program files: the new
                # version may have migrated it and will not migrate it back.
                $null = Restore-GatewayBackup -Service $serviceName -Port $port -AppDir $appDir -DataDir $dataDir -BackupDir $backupDir -WithDb $true
                $rolledBack = $true
                $listenPidAfter = Get-ListenPid -Port $port
                $rollbackVersion = Get-PanelVersion -Port $port
            } catch {
                $rollbackError = [string]$_.Exception.Message
            }
        }
        return [PSCustomObject]@{
            ok                 = $false
            stage              = $stage
            error              = $failure
            serviceTouched     = $stopRequested
            rolledBack         = $rolledBack
            rollbackError      = $rollbackError
            rollbackVersion    = $rollbackVersion
            listenPidBefore    = $listenPidBefore
            listenPidAfter     = $listenPidAfter
            panelVersion       = ''
            accountCountBefore = $accountCountBefore
            accountCountAfter  = 0
            hostReady          = $false
            packCount          = 0
            pendingPacks       = @()
            routerHealthOk     = $false
            log                = $log
            seconds            = [Math]::Round(((Get-Date) - $startedAt).TotalSeconds, 1)
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    try {
        $result = Invoke-LaptopPhase -CfgJsonPath $CfgJsonPath -PhaseName 'switch' -Body ${function:Invoke-SwitchBody}
        Emit-PhaseResult -Result $result
    } catch {
        Emit-PhaseFailure -PhaseName 'switch' -Message ([string]$_.Exception.Message)
    }
}
