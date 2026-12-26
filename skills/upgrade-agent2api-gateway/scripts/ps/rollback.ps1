# ----------------------------------------------------------------------------
# Phase 4: restore a previous backup.
#
# Without apply it only reports which backup would be restored and what it
# contains. With apply the program files (exe + ui) are always restored; the
# database only together with withDb, because restoring it also drops every
# request written since the backup was taken.
# ----------------------------------------------------------------------------
param([string]$CfgJsonPath)
. (Join-Path $PSScriptRoot 'invoke-remote.ps1')

function Invoke-RollbackBody {
    param($a)
    $stage = 'select'
    $port = [int]$a.port
    $currentVersion = ''
    $selected = ''
    $fromVersion = ''
    try {
        try { $currentVersion = Get-PanelVersion -Port $port } catch { $currentVersion = '' }

        $backupsRoot = [string]$a.backupsRoot
        $wanted = [string]$a.backupName
        if ($wanted -ne '') {
            # Only the directory name is accepted and it must look like a gateway backup.
            if ($wanted -notmatch '^gateway-[0-9A-Za-z.\-]+$') { throw ('invalid backup name: ' + $wanted) }
            $selected = Join-Path $backupsRoot $wanted
            if (-not (Test-Path -LiteralPath $selected)) { throw ('backup not found: ' + $selected) }
        } else {
            $latest = @(Get-GatewayBackupDirs -BackupsRoot $backupsRoot) | Select-Object -First 1
            if ($null -eq $latest) { throw ('no gateway-* backup under ' + $backupsRoot) }
            $selected = [string]$latest.FullName
        }

        $stage = 'inspect'
        $manifest = Read-BackupManifest -BackupDir $selected
        $fromVersion = Get-BackupFromVersion -BackupDir $selected -Manifest $manifest
        $toVersion = ''
        $createdAt = ''
        if ($null -ne $manifest) {
            $toVersion = [string]$manifest.toVersion
            $createdAt = [string]$manifest.createdAt
        }
        $hasExe = Test-Path -LiteralPath (Join-Path $selected 'agent2api-server.exe')
        $uiSource = ''
        if (Test-Path -LiteralPath (Join-Path $selected 'ui-old\index.html')) {
            $uiSource = 'ui-old'
        } elseif (Test-Path -LiteralPath (Join-Path $selected 'ui\index.html')) {
            $uiSource = 'ui'
        }
        $hasDb = Test-Path -LiteralPath (Join-Path $selected 'db\agent2api.db')
        if (-not $hasExe) { throw ('backup has no exe: ' + $selected) }
        if ($uiSource -eq '') { throw ('backup has neither ui-old nor ui: ' + $selected) }
        if ([bool]$a.withDb -and (-not $hasDb)) { throw ('--with-db given but the backup has no database: ' + $selected) }

        $summary = [ordered]@{
            ok             = $true
            stage          = $stage
            dryRun         = $true
            backupDir      = $selected
            fromVersion    = $fromVersion
            toVersion      = $toVersion
            createdAt      = $createdAt
            uiSource       = $uiSource
            hasDb          = $hasDb
            withDb         = [bool]$a.withDb
            currentVersion = $currentVersion
            sameVersion    = (($fromVersion -ne '') -and ($fromVersion -eq $currentVersion))
        }
        if (-not [bool]$a.apply) {
            return [PSCustomObject]$summary
        }

        $stage = 'restore'
        $restore = Restore-GatewayBackup -Service ([string]$a.service) -Port $port -AppDir ([string]$a.appDir) -DataDir ([string]$a.dataDir) -BackupDir $selected -WithDb ([bool]$a.withDb)

        $stage = 'verify'
        $versionAfter = [string]$restore.version
        $versionOk = $true
        if (($fromVersion -ne '') -and ($fromVersion -ne 'unknown') -and ($versionAfter -ne $fromVersion)) {
            $versionOk = $false
        }
        $summary.stage = $stage
        $summary.dryRun = $false
        $summary.ok = ([bool]$restore.healthOk -and $versionOk)
        $summary.listenPid = [int]$restore.listenPid
        $summary.healthOk = [bool]$restore.healthOk
        $summary.versionAfter = $versionAfter
        $summary.versionOk = $versionOk
        $summary.dbRestored = [bool]$restore.dbRestored
        $summary.exeSha = [string]$restore.exeSha
        return [PSCustomObject]$summary
    } catch {
        return [PSCustomObject]@{
            ok             = $false
            stage          = $stage
            error          = [string]$_.Exception.Message
            backupDir      = $selected
            fromVersion    = $fromVersion
            currentVersion = $currentVersion
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    try {
        $result = Invoke-LaptopPhase -CfgJsonPath $CfgJsonPath -PhaseName 'rollback' -Body ${function:Invoke-RollbackBody}
        Emit-PhaseResult -Result $result
    } catch {
        Emit-PhaseFailure -PhaseName 'rollback' -Message ([string]$_.Exception.Message)
    }
}
