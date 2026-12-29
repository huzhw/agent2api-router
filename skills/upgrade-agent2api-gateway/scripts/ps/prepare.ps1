# ----------------------------------------------------------------------------
# Phase 2: download + verify + stage the package and back up the program files.
#
# Never touches the service: every failure here leaves the gateway running
# exactly as it was. Only the download, the staging directory and a new backup
# directory under the backup root are written.
# ----------------------------------------------------------------------------
param([string]$CfgJsonPath)
. (Join-Path $PSScriptRoot 'invoke-remote.ps1')

function Invoke-PrepareBody {
    param($a)
    $stage = 'download'
    try {
        $port = [int]$a.port
        $pkgs = [string]$a.pkgsDir
        $appDir = [string]$a.appDir
        $target = [string]$a.targetVersion
        $expected = ([string]$a.expectedSha).ToLower()
        $baseName = ([string]$a.assetName) -replace '\.zip$', ''
        $zipPath = Join-Path $pkgs ($baseName + '-' + $target + '.zip')

        # A package that is already on disk with the right hash is reused.
        $reused = $false
        if (Test-Path -LiteralPath $zipPath) {
            if ((Get-Sha256 -Path $zipPath) -eq $expected) { $reused = $true }
        }
        if (-not $reused) {
            Save-RemoteFile -Url ([string]$a.zipUrl) -OutFile $zipPath -TimeoutSec 900
        }
        $zipSha = Get-Sha256 -Path $zipPath
        if ($zipSha -ne $expected) {
            throw ('sha256 mismatch for ' + $zipPath + ': expected ' + $expected + ', got ' + $zipSha)
        }
        $zipSize = (Get-Item -LiteralPath $zipPath).Length
        if (([long]$a.zipSize -gt 0) -and ($zipSize -ne [long]$a.zipSize)) {
            throw ('size mismatch for ' + $zipPath + ': expected ' + [string]$a.zipSize + ', got ' + [string]$zipSize)
        }

        $stage = 'extract'
        $staged = Join-Path $pkgs ('a2a-extract-' + $target)
        if (Test-Path -LiteralPath $staged) {
            $null = Assert-UnderRoot -Path $staged -Root $pkgs
            Remove-Item -LiteralPath $staged -Recurse -Force
        }
        Expand-ZipArchiveSafe -ZipPath $zipPath -DestDir $staged
        $stagedExe = Join-Path $staged 'agent2api-server.exe'
        $stagedUi = Join-Path $staged 'ui'
        if (-not (Test-Path -LiteralPath $stagedExe)) { throw 'staged package has no agent2api-server.exe' }
        if (-not (Test-Path -LiteralPath (Join-Path $stagedUi 'index.html'))) { throw 'staged package has no ui/index.html' }
        $stagedExeSha = Get-Sha256 -Path $stagedExe
        $stagedExeSize = (Get-Item -LiteralPath $stagedExe).Length

        # Apply the provider icon fallback patch to the STAGED ui only, long
        # before the stop window. When official anchors are missing this throws
        # and aborts prepare while the running gateway stays untouched.
        # Pass iconPatch = $false (CLI --no-icon-patch) to skip it explicitly.
        $stage = 'icon-patch'
        $iconPatchEnabled = ($a.iconPatch -ne $false)
        if ($iconPatchEnabled) {
            $iconPatchResult = Invoke-UiIconPatch -UiDir $stagedUi -DryRun $false
        } else {
            $iconPatchResult = [PSCustomObject]@{
                ok                   = $true
                status               = 'disabled'
                plannedChange        = $false
                written              = $false
                alreadyPatched       = $false
                officialComplete     = $false
                appliedItems         = @()
                skippedOfficialItems = @()
                chunkOldName         = ''
                chunkNewName         = ''
                renamedChunks        = @()
                updatedRefFiles      = @()
                updatedRefCount      = 0
                pluginPatchStatus    = 'disabled'
                pluginChunkOldName   = ''
                pluginChunkNewName   = ''
                pluginPatchSiteCount = 0
            }
        }
        $stagedUiCount = @(Get-ChildItem -LiteralPath $stagedUi -Recurse -File).Count

        # Program files are static while the service runs, so they are copied now,
        # before the stop window; the database follows in the switch phase.
        $stage = 'backup'
        $fromVersion = 'unknown'
        try { $fromVersion = Get-PanelVersion -Port $port } catch { $fromVersion = 'unknown' }
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $backupName = 'gateway-' + $fromVersion + '-' + $stamp
        $backupDir = Join-Path ([string]$a.backupsRoot) $backupName
        $suffix = 0
        while (Test-Path -LiteralPath $backupDir) {
            $suffix = $suffix + 1
            $backupDir = Join-Path ([string]$a.backupsRoot) ($backupName + '-' + [string]$suffix)
        }
        New-Item -ItemType Directory -Path $backupDir | Out-Null
        Copy-Item -LiteralPath (Join-Path $appDir 'agent2api-server.exe') -Destination (Join-Path $backupDir 'agent2api-server.exe')
        Copy-Item -LiteralPath (Join-Path $appDir 'ui') -Destination (Join-Path $backupDir 'ui') -Recurse
        $installer = Join-Path $appDir 'install-service.ps1'
        if (Test-Path -LiteralPath $installer) {
            Copy-Item -LiteralPath $installer -Destination (Join-Path $backupDir 'install-service.ps1')
        }
        $oldExeSha = Get-Sha256 -Path (Join-Path $backupDir 'agent2api-server.exe')
        $oldUiCount = @(Get-ChildItem -LiteralPath (Join-Path $backupDir 'ui') -Recurse -File).Count
        $manifest = [PSCustomObject]@{
            fromVersion = $fromVersion
            toVersion   = $target
            createdAt   = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
            zipSha      = $zipSha
            exeSha      = $oldExeSha
            uiFileCount = $oldUiCount
            iconPatch   = $iconPatchResult
        }
        Write-Utf8NoBom -Path (Join-Path $backupDir 'manifest.json') -Text ($manifest | ConvertTo-Json -Compress -Depth 6)

        return [PSCustomObject]@{
            ok               = $true
            stage            = $stage
            zipPath          = $zipPath
            zipSha           = $zipSha
            zipSize          = $zipSize
            reused           = $reused
            stagedDir        = $staged
            stagedExeSha     = $stagedExeSha
            stagedExeSize    = $stagedExeSize
            stagedUiCount    = $stagedUiCount
            backupDir        = $backupDir
            fromVersion      = $fromVersion
            oldExeSha        = $oldExeSha
            oldUiCount       = $oldUiCount
            iconPatchEnabled = $iconPatchEnabled
            iconPatch        = $iconPatchResult
        }
    } catch {
        return [PSCustomObject]@{ ok = $false; stage = $stage; error = [string]$_.Exception.Message }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    try {
        $result = Invoke-LaptopPhase -CfgJsonPath $CfgJsonPath -PhaseName 'prepare' -Body ${function:Invoke-PrepareBody}
        Emit-PhaseResult -Result $result
    } catch {
        Emit-PhaseFailure -PhaseName 'prepare' -Message ([string]$_.Exception.Message)
    }
}
