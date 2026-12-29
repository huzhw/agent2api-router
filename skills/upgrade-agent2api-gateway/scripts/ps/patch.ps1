# ----------------------------------------------------------------------------
# Standalone provider icon patch phase (--patch-icons).
#
# Modes:
#   default (no apply)        preview the check report against the live ui
#   --apply                   apply the icon fallback patch to the live ui only
#   --rollback (no apply)     preview restoring the latest ui-icon-patch-* backup
#   --rollback --apply        restore that backup's ui (never exe, never db)
#
# Without apply nothing on the laptop is modified. With apply and --apply on a
# patch, the patched ui is built and checked on a copy first; the service is
# only stopped to swap the ui directory, and any failure after the stop moves
# the original ui back and restarts the service.
# Keep this file pure ASCII (Windows PowerShell 5.1).
# ----------------------------------------------------------------------------
param([string]$CfgJsonPath)
. (Join-Path $PSScriptRoot 'invoke-remote.ps1')

function Invoke-PatchBody {
    param($a)
    $stage = 'preflight'
    $backupDir = ''
    $workDir = ''
    $isRollback = ($a.rollback -eq $true)
    $doApply = ($a.apply -eq $true)
    $port = [int]$a.port
    try {
        $appDir = [string]$a.appDir
        $liveUi = Join-Path $appDir 'ui'
        if (-not (Test-Path -LiteralPath (Join-Path $liveUi 'index.html'))) {
            throw ('live ui not found: ' + $liveUi)
        }
        $currentVersion = ''
        try { $currentVersion = Get-PanelVersion -Port $port } catch { $currentVersion = '' }

        if ($isRollback) {
            $stage = 'select-backup'
            $backupsRoot = [string]$a.backupsRoot
            $wanted = [string]$a.backupName
            if ($wanted -ne '') {
                if ($wanted -notmatch '^ui-icon-patch-[0-9A-Za-z.\-]+$') { throw ('invalid icon patch backup name: ' + $wanted) }
                $backupDir = Join-Path $backupsRoot $wanted
                if (-not (Test-Path -LiteralPath $backupDir)) { throw ('icon patch backup not found: ' + $backupDir) }
            } else {
                $latest = @(Get-UiIconPatchBackupDirs -BackupsRoot $backupsRoot) | Select-Object -First 1
                if ($null -eq $latest) { throw ('no ui-icon-patch-* backup under ' + $backupsRoot) }
                $backupDir = [string]$latest.FullName
            }
            $uiOld = Join-Path $backupDir 'ui-old'
            $uiPlain = Join-Path $backupDir 'ui'
            if ((-not (Test-Path -LiteralPath (Join-Path $uiOld 'index.html'))) -and
                (-not (Test-Path -LiteralPath (Join-Path $uiPlain 'index.html')))) {
                throw ('backup has no ui directory: ' + $backupDir)
            }

            $stage = 'inspect'
            if (-not $doApply) {
                return [PSCustomObject]@{
                    ok             = $true
                    dryRun         = $true
                    mode           = 'rollback'
                    stage          = $stage
                    backupDir      = $backupDir
                    currentVersion = $currentVersion
                }
            }

            $stage = 'restore-ui'
            $restore = Restore-UiIconPatchBackup -Service ([string]$a.service) -Port $port -AppDir $appDir -BackupDir $backupDir
            $stage = 'verify'
            if (-not [bool]$restore.healthOk) {
                throw ('restored ui started but /health did not return ok; version=' + [string]$restore.version)
            }
            $patchStateAfter = Get-UiIconPatchState -UiDir (Join-Path $appDir 'ui')
            return [PSCustomObject]@{
                ok              = $true
                dryRun          = $false
                mode            = 'rollback'
                stage           = $stage
                backupDir       = $backupDir
                currentVersion  = $currentVersion
                panelVersion    = [string]$restore.version
                listenPidAfter  = [int]$restore.listenPid
                healthOk        = [bool]$restore.healthOk
                patchPresent    = ($patchStateAfter -ne 'none')
            }
        }

        # Normal icon patch: check live patch state first.
        $stage = 'check'
        $liveState = Get-UiIconPatchState -UiDir $liveUi
        $legacyRebuild = ($liveState -eq 'v1' -or $liveState -eq 'mixed')

        if (-not $doApply) {
            if ($legacyRebuild) {
                $legacyPatch = [PSCustomObject]@{
                    ok                   = $true
                    status               = 'rebuild-from-official'
                    plannedChange        = $true
                    written              = $false
                    alreadyPatched       = $false
                    officialComplete     = $false
                    appliedItems         = @()
                    skippedOfficialItems = @()
                    chunkOldName         = 'legacy-in-place-reference-patch'
                    chunkNewName         = 'rebuilt-with-fresh-hashed-closure'
                    renamedChunks        = @()
                    updatedRefFiles      = @()
                    updatedRefCount      = 0
                    pluginPatchStatus    = 'rebuild-from-official'
                    pluginChunkOldName   = 'legacy-in-place-reference-patch'
                    pluginChunkNewName   = 'rebuilt-with-fresh-hashed-closure'
                    pluginPatchSiteCount = 0
                }
                return [PSCustomObject]@{
                    ok             = $true
                    dryRun         = $true
                    mode           = 'patch'
                    stage          = $stage
                    currentVersion = $currentVersion
                    skipped        = $false
                    legacyRebuild  = $true
                    patch          = $legacyPatch
                }
            }
            $check = Invoke-UiIconPatch -UiDir $liveUi -DryRun $true
            return [PSCustomObject]@{
                ok             = $true
                dryRun         = $true
                mode           = 'patch'
                stage          = $stage
                currentVersion = $currentVersion
                skipped        = ($check.plannedChange -eq $false)
                legacyRebuild  = $false
                patch          = $check
            }
        }

        # Both patch targets must already be in place before the run is skipped:
        # the provider icon fallback and the plugin card icon fallback are
        # independent, so a live ui that only carries the provider patch still
        # needs the plugin card patch. A ui without a plugins page chunk has
        # nothing to patch for that target.
        $livePluginState = Get-UiPluginIconPatchState -UiDir $liveUi
        $pluginTargetDone = ($livePluginState -eq 'v1' -or $livePluginState -eq 'absent')
        if ($liveState -eq 'v2' -and $pluginTargetDone) {
            # Already patched on both targets: never restart the service.
            $checkV2 = Invoke-UiIconPatch -UiDir $liveUi -DryRun $true
            return [PSCustomObject]@{
                ok             = $true
                dryRun         = $false
                mode           = 'patch'
                stage          = $stage
                currentVersion = $currentVersion
                skipped        = $true
                legacyRebuild  = $false
                patch          = $checkV2
            }
        }

        $key = Read-GatewayKey -KeyFile ([string]$a.keyFile) -KeyName ([string]$a.keyName)
        if ($key -eq '') { throw 'gateway key not found; plugins cannot be verified after restart' }

        # Always build the patched ui from a CLEAN official release ui, never from
        # the possibly modified live ui, so renamed-chunk hashes and preserved old
        # chunks are exact.
        $stage = 'stage-copy'
        $pkgsDir = [string]$a.pkgsDir
        $stamp = Get-Date -Format 'yyyyMMddHHmmss'
        $workDir = Join-Path $pkgsDir ('a2a-icon-patch-work-' + $stamp)
        $suffix = 0
        while (Test-Path -LiteralPath $workDir) {
            $suffix = $suffix + 1
            $workDir = Join-Path $pkgsDir ('a2a-icon-patch-work-' + $stamp + '-' + [string]$suffix)
        }
        New-Item -ItemType Directory -Force -Path $workDir | Out-Null

        $stage = 'clean-base'
        $cleanUi = Resolve-CleanBaseUiDir -PkgsDir $pkgsDir -BackupsRoot ([string]$a.backupsRoot) -ExtractRoot $workDir `
            -AssetName ([string]$a.assetName) -ReleaseRepo ([string]$a.releaseRepo) -Version $currentVersion
        $workUi = Join-Path $workDir 'ui-patched'
        Copy-Item -LiteralPath $cleanUi -Destination $workUi -Recurse -Force

        $stage = 'patch-staged'
        $applied = Invoke-UiIconPatch -UiDir $workUi -DryRun $false
        $workUiCount = @(Get-ChildItem -LiteralPath $workUi -Recurse -File).Count

        $stage = 'backup-meta'
        $backupsRoot = [string]$a.backupsRoot
        $backupName = 'ui-icon-patch-' + $stamp
        $backupDir = Join-Path $backupsRoot $backupName
        $bSuffix = 0
        while (Test-Path -LiteralPath $backupDir) {
            $bSuffix = $bSuffix + 1
            $backupDir = Join-Path $backupsRoot ($backupName + '-' + [string]$bSuffix)
        }
        New-Item -ItemType Directory -Path $backupDir | Out-Null
        $manifest = [PSCustomObject]@{
            kind        = 'ui-icon-patch'
            fromVersion = $currentVersion
            createdAt   = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
            uiFileCount = $workUiCount
            patch       = $applied
        }
        Write-Utf8NoBom -Path (Join-Path $backupDir 'manifest.json') -Text ($manifest | ConvertTo-Json -Compress -Depth 6)

        $stage = 'switch'
        $switch = Invoke-UiIconSwitch -Service ([string]$a.service) -Port $port -RouterPort ([int]$a.routerPort) `
            -AppDir $appDir -WorkUi $workUi -ExpectedUiCount $workUiCount -ExpectedChunkName $applied.chunkNewName `
            -ExpectedPluginChunkName ([string]$applied.pluginChunkNewName) `
            -BackupDir $backupDir -Key $key

        if (-not [bool]$switch.ok) {
            return [PSCustomObject]@{
                ok              = $false
                dryRun          = $false
                mode            = 'patch'
                stage           = $switch.stage
                error           = $switch.error
                serviceTouched  = $switch.serviceTouched
                rolledBack      = $switch.rolledBack
                rollbackError   = $switch.rollbackError
                listenPidBefore = $switch.listenPidBefore
                listenPidAfter  = $switch.listenPidAfter
                backupDir       = $backupDir
                patch           = $applied
            }
        }

        return [PSCustomObject]@{
            ok              = $true
            dryRun          = $false
            mode            = 'patch'
            stage           = 'done'
            skipped         = $false
            legacyRebuild   = $legacyRebuild
            currentVersion  = $currentVersion
            panelVersion    = $switch.panelVersion
            listenPidBefore = $switch.listenPidBefore
            listenPidAfter  = $switch.listenPidAfter
            hostReady       = $switch.hostReady
            packCount       = $switch.packCount
            routerHealthOk  = $switch.routerHealthOk
            seconds         = $switch.seconds
            backupDir       = $backupDir
            patch           = $applied
        }
    } catch {
        $modeName = 'patch'
        if ($isRollback) { $modeName = 'rollback' }
        return [PSCustomObject]@{
            ok             = $false
            stage          = $stage
            mode           = $modeName
            error          = [string]$_.Exception.Message
            serviceTouched = $false
            rolledBack     = $false
            backupDir      = $backupDir
        }
    } finally {
        if ($workDir -ne '') {
            if (Test-Path -LiteralPath $workDir) {
                try {
                    $safeWork = Assert-UnderRoot -Path $workDir -Root ([string]$a.pkgsDir)
                    Remove-Item -LiteralPath $safeWork -Recurse -Force -ErrorAction SilentlyContinue
                } catch { }
            }
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    try {
        $result = Invoke-LaptopPhase -CfgJsonPath $CfgJsonPath -PhaseName 'patch' -Body ${function:Invoke-PatchBody}
        Emit-PhaseResult -Result $result
    } catch {
        Emit-PhaseFailure -PhaseName 'patch' -Message ([string]$_.Exception.Message)
    }
}
