#----------------------------------------------------------------------------
#Offlineself-testforthegatewayupgradephases.
#
#Runsentirelyon the main machine against a sandbox directory under %TEMP%:
# the bodies of status / prepare / switch / rollback are executed for real
# (real files, real zip archive, real hashes) while everything that reaches the
# laptop is mocked - the service control manager, the listening port, the
# gateway HTTP API, GitHub, the router. Nothing here touches the laptop, a real
# service or the network.
#
# Usage (from the repository root):
#   powershell -NoProfile -ExecutionPolicy Bypass -File skills/upgrade-agent2api-gateway/scripts/selftest.ps1
# Exit code 0 = every scenario passed, 1 = at least one failed.
# Keep this file pure ASCII (see ps/remote-common.ps1).
# ----------------------------------------------------------------------------

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

. (Join-Path $PSScriptRoot 'ps\remote-common.ps1')
# Dot-sourcing the phase files only defines their body functions: each file runs
# its remote call solely when it is executed directly, not when it is dot-sourced.
. (Join-Path $PSScriptRoot 'ps\status.ps1')
. (Join-Path $PSScriptRoot 'ps\prepare.ps1')
. (Join-Path $PSScriptRoot 'ps\switch.ps1')
. (Join-Path $PSScriptRoot 'ps\rollback.ps1')

# ==============================================================================
# Mocks. Defined after the dot-sourcing so they replace the real helpers.
# ==============================================================================

# Keep a handle on the real Save-RemoteFile so the scenario that exercises its
# scratch file handling can call it while the mock is installed.
$script:SelfTestRealSaveRemoteFile = ${function:Save-RemoteFile}

# True while the sandbox app directory holds the "new" program.
function Get-LiveIsNew {
    $live = Get-Sha256 -Path (Join-Path $script:SelfTest.AppDir 'agent2api-server.exe')
    return ($live -eq $script:SelfTest.NewExeSha)
}

function Get-Service {
    [CmdletBinding()]
    param([string]$Name)
    return [PSCustomObject]@{ Name = $Name; Status = [string]$script:SelfTest.ServiceState; StartType = 'Automatic' }
}

function Stop-Service {
    [CmdletBinding()]
    param([string]$Name)
    if ($script:SelfTest.StopHangs) {
        $script:SelfTest.ServiceState = 'StopPending'
        return
    }
    $script:SelfTest.ServiceState = 'Stopped'
    $script:SelfTest.ListenPid = 0
    $script:SelfTest.StopCount = $script:SelfTest.StopCount + 1
}

function Start-Service {
    [CmdletBinding()]
    param([string]$Name)
    $script:SelfTest.ServiceState = 'Running'
    $script:SelfTest.ListenPid = [int]$script:SelfTest.NextPid
    $script:SelfTest.NextPid = $script:SelfTest.NextPid + 1
    $script:SelfTest.StartCount = $script:SelfTest.StartCount + 1
    # The "new version" writes to the database, so a restore is observable.
    if (Get-LiveIsNew) {
        Set-Content -LiteralPath (Join-Path $script:SelfTest.DataDir 'agent2api.db') -Value 'db-v2-by-new'
        Set-Content -LiteralPath (Join-Path $script:SelfTest.DataDir 'agent2api.db-wal') -Value 'wal-v2-by-new'
    }
}

function Get-Process {
    [CmdletBinding()]
    param([int]$Id)
    return $null
}

function Wait-ServiceState {
    param([string]$Service, [string]$State, [int]$TimeoutSec)
    if ([string]$script:SelfTest.ServiceState -ne $State) {
        throw ('mock service stuck at ' + [string]$script:SelfTest.ServiceState)
    }
}

function Get-ListenPid {
    param([int]$Port)
    return [int]$script:SelfTest.ListenPid
}

function Wait-ListenPid {
    param([int]$Port, [int]$TimeoutSec)
    return [int]$script:SelfTest.ListenPid
}

function Get-HealthOk {
    param([int]$Port)
    if ($script:SelfTest.ListenPid -le 0) { return $false }
    if ($script:SelfTest.FailAt -eq 'health') { return $false }
    return $true
}

function Wait-HealthOk {
    param([int]$Port, [int]$TimeoutSec)
    return (Get-HealthOk -Port $Port)
}

function Get-RouterHealthOk {
    param([int]$Port)
    return $true
}

function Read-GatewayKey {
    param([string]$KeyFile, [string]$KeyName)
    return 'selftest-key'
}

function Get-PanelVersion {
    param([int]$Port)
    if ($script:SelfTest.ListenPid -le 0) { throw 'mock gateway is down' }
    $isNew = Get-LiveIsNew
    if ($isNew -and ($script:SelfTest.FailAt -eq 'version')) { return '9.9.9' }
    if ($isNew) { return [string]$script:SelfTest.TargetVersion }
    return [string]$script:SelfTest.OldVersion
}

function Get-AccountCount {
    param([int]$Port, [string]$Key)
    if (Get-LiveIsNew) {
        if ($script:SelfTest.FailAt -eq 'accounts') { return 3 }
        return [int]$script:SelfTest.AccountsAfter
    }
    return [int]$script:SelfTest.AccountsBefore
}

function Get-PluginState {
    param([int]$Port, [string]$Key)
    $pending = @()
    if ((Get-LiveIsNew) -and ($script:SelfTest.FailAt -eq 'plugins')) { $pending = @('pack-a') }
    return @{
        ready     = ($pending.Count -eq 0)
        hostReady = $true
        booting   = $false
        pending   = $pending
        packCount = 2
        packs     = @('pack-a@1.0.0', 'pack-b@2.0.0')
    }
}

function Wait-PluginsReady {
    param([int]$Port, [string]$Key, [int]$TimeoutSec)
    return (Get-PluginState -Port $Port -Key $Key)
}

# Only the network layer of the release lookup is mocked, so the real
# Get-ReleaseInfo (asset matching, checksum parsing) runs in the self-test.
#
# The CDN feed is mocked too, because it is the primary path now: the mock
# answers the feed URL with the same shape as the real feed (a releases array
# whose assets carry a sha256 digest) and every GitHub URL with the GitHub
# release shape. Switching CdnFeedEnabled off exercises the GitHub fallback.
function Invoke-RestMethod {
    [CmdletBinding()]
    param([string]$Uri, $Headers, [int]$TimeoutSec = 30)
    $tagVersion = [string]$script:SelfTest.TargetVersion
    if ($Uri -match '/releases/tags/v([^/]+)$') { $tagVersion = $Matches[1] }

    # CDN feed: the same release list the upstream feed publishes.
    if ($Uri -match 'cdn\.agent2api\.dev/agent2api/feeds/updates/releases\.json') {
        if (-not $script:SelfTest.CdnFeedEnabled) {
            throw 'CDN feed disabled in this scenario (mock refuses the request)'
        }
        $cdnAssets = @(
            [PSCustomObject]@{ name = 'agent2api-server-windows-amd64.zip'; size = (Get-Item -LiteralPath $script:SelfTest.ZipPath).Length; browser_download_url = 'https://cdn.example.invalid/release.zip'; digest = ('sha256:' + [string]$script:SelfTest.ExpectedSha) }
        )
        if ($script:SelfTest.CdnDigestMissing) {
            $cdnAssets = @(
                [PSCustomObject]@{ name = 'agent2api-server-windows-amd64.zip'; size = (Get-Item -LiteralPath $script:SelfTest.ZipPath).Length; browser_download_url = 'https://cdn.example.invalid/release.zip' }
            )
        }
        $cdnRelease = [PSCustomObject]@{
            tag_name     = ('v' + $tagVersion)
            prerelease   = $false
            draft        = $false
            published_at = '2026-01-01T00:00:00Z'
            assets       = $cdnAssets
        }
        return [PSCustomObject]@{
            schemaVersion = 1
            updatedAt     = '2026-01-01T00:00:00Z'
            releases      = @($cdnRelease)
        }
    }

    $assets = @(
        [PSCustomObject]@{ name = 'Agent2API-1.1.0.apk'; size = 1; browser_download_url = 'https://example.invalid/app.apk' },
        [PSCustomObject]@{ name = 'agent2api-server-windows-amd64.zip'; size = (Get-Item -LiteralPath $script:SelfTest.ZipPath).Length; browser_download_url = 'https://example.invalid/release.zip' }
    )
    if (-not $script:SelfTest.ReleaseWithoutSha) {
        $assets += [PSCustomObject]@{ name = 'agent2api-server-windows-amd64.zip.sha256'; size = 64; browser_download_url = 'https://example.invalid/release.zip.sha256' }
    }
    return [PSCustomObject]@{
        tag_name     = ('v' + $tagVersion)
        prerelease   = $false
        published_at = '2026-01-01T00:00:00Z'
        assets       = $assets
    }
}

# The real Save-RemoteFile is exercised against a mocked Invoke-WebRequest:
# the scratch file handling (unique .part name, cleanup) is the part worth
# testing, and it must not depend on a real download.
function Invoke-WebRequest {
    [CmdletBinding()]
    param([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing, [int]$TimeoutSec = 600)
    if ($Uri.EndsWith('.sha256')) {
        Set-Content -LiteralPath $OutFile -Value ($script:SelfTest.ExpectedSha + '  agent2api-server-windows-amd64.zip')
        return
    }
    Copy-Item -LiteralPath $script:SelfTest.ZipPath -Destination $OutFile -Force
}

# The .sha256 sidecar lookup is the only download the real helper performs
# outside the package fetch, so the mocked one answers it and leaves the
# package fetch to the real implementation.
function Save-RemoteFile {
    param([string]$Url, [string]$OutFile, [int]$TimeoutSec = 600)
    if ($Url.EndsWith('.sha256')) {
        Set-Content -LiteralPath $OutFile -Value ($script:SelfTest.ExpectedSha + '  agent2api-server-windows-amd64.zip')
        return
    }
    Copy-Item -LiteralPath $script:SelfTest.ZipPath -Destination $OutFile -Force
}

# ==============================================================================
# Sandbox and assertions
# ==============================================================================

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw ('ASSERT FAILED: ' + $Message) }
}

function Assert-Equal {
    param($Actual, $Expected, [string]$Message)
    if ([string]$Actual -ne [string]$Expected) {
        throw ('ASSERT FAILED: ' + $Message + ' (expected [' + [string]$Expected + '], got [' + [string]$Actual + '])')
    }
}

function Get-TestFileText {
    param([string]$Path)
    return ([string](Get-Content -LiteralPath $Path -Raw)).Trim()
}

# Build a fresh sandbox: an "old" installed program, a "new" release zip, a data
# directory with a database, and the mock state of a running gateway.
function Rebuild-TestZip {
    $s = $script:SelfTest
    if (Test-Path -LiteralPath $s.ZipPath) { Remove-Item -LiteralPath $s.ZipPath -Force }
    Compress-Archive -Path (Join-Path $s.NewPkg '*') -DestinationPath $s.ZipPath
    $s.ExpectedSha = Get-Sha256 -Path $s.ZipPath
}

function New-TestPrepareConfig {
    $s = $script:SelfTest
    $cfg = New-TestConfig
    $cfg.targetVersion = $s.TargetVersion
    $cfg.zipUrl = 'https://example.invalid/release.zip'
    $cfg.zipSize = (Get-Item -LiteralPath $s.ZipPath).Length
    $cfg.expectedSha = $s.ExpectedSha
    return $cfg
}

function Reset-Sandbox {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('a2a-upgrade-selftest-' + [guid]::NewGuid().ToString('N'))
    $s = @{
        Root           = $root
        AppDir         = (Join-Path $root 'app')
        DataDir        = (Join-Path $root 'data')
        Pkgs           = (Join-Path $root 'pkgs')
        Backups        = (Join-Path $root 'backups')
        NewPkg         = (Join-Path $root 'newpkg')
        ServiceState   = 'Running'
        ListenPid      = 4000000
        NextPid        = 4000012
        StartCount     = 0
        StopCount      = 0
        StopHangs      = $false
        OldVersion     = '1.0.0'
        TargetVersion  = '1.1.0'
        FailAt         = ''
        AccountsBefore = 10
        AccountsAfter  = 10
        ReleaseWithoutSha = $false
        CdnFeedEnabled  = $true
        CdnDigestMissing = $false
    }
    $dirs = @(
        $s.AppDir, (Join-Path $s.AppDir 'ui'), $s.DataDir, $s.Pkgs, $s.Backups,
        $s.NewPkg, (Join-Path $s.NewPkg 'ui'), (Join-Path $s.NewPkg 'ui\css')
    )
    foreach ($d in $dirs) {
        New-Item -ItemType Directory -Force -Path $d | Out-Null
    }
    # The "executables" are plain text files: only their bytes have to differ.
    Set-Content -LiteralPath (Join-Path $s.AppDir 'agent2api-server.exe') -Value 'old-program'
    Set-Content -LiteralPath (Join-Path $s.AppDir 'ui\index.html') -Value '<html>old<script type="module" src="./islands/chunks/consumer-AAA111.js"></script></html>'
    Set-Content -LiteralPath (Join-Path $s.AppDir 'ui\old-only.js') -Value 'old'
    Set-Content -LiteralPath (Join-Path $s.AppDir 'install-service.ps1') -Value '# old installer'
    Set-Content -LiteralPath (Join-Path $s.NewPkg 'agent2api-server.exe') -Value 'new-program'
    Set-Content -LiteralPath (Join-Path $s.NewPkg 'ui\index.html') -Value '<html>new<script type="module" src="./islands/chunks/consumer-AAA111.js"></script></html>'
    Set-Content -LiteralPath (Join-Path $s.NewPkg 'ui\new-only.js') -Value 'new'
    Set-Content -LiteralPath (Join-Path $s.NewPkg 'ui\css\a.css') -Value 'a {}'
    Set-Content -LiteralPath (Join-Path $s.NewPkg 'install-service.ps1') -Value '# new installer'
    $s.ZipPath = Join-Path $root 'release.zip'
    Compress-Archive -Path (Join-Path $s.NewPkg '*') -DestinationPath $s.ZipPath
    $s.ExpectedSha = Get-Sha256 -Path $s.ZipPath
    $s.OldExeSha = Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')
    $s.NewExeSha = Get-Sha256 -Path (Join-Path $s.NewPkg 'agent2api-server.exe')
    Set-Content -LiteralPath (Join-Path $s.DataDir 'agent2api.db') -Value 'db-v1'
    Set-Content -LiteralPath (Join-Path $s.DataDir 'agent2api.db-wal') -Value 'wal-v1'
    Set-Content -LiteralPath (Join-Path $s.DataDir 'agent2api.db-shm') -Value 'shm-v1'
    $script:SelfTest = $s
    $script:SelfTestRoots += $root
}

# Phase arguments. Port 1 on purpose: should a mock ever be missing, a real call
# to 127.0.0.1:1 is refused instead of reaching a real gateway.
function New-TestConfig {
    $s = $script:SelfTest
    return @{
        service      = 'SelfTestGateway'
        port         = 1
        routerPort   = 1
        appDir       = $s.AppDir
        dataDir      = $s.DataDir
        pkgsDir      = $s.Pkgs
        backupsRoot  = $s.Backups
        keyFile      = (Join-Path $s.Root 'no-key-file')
        keyName      = 'AGENT2API_API_KEY'
        releaseRepo  = 'example/none'
        assetName    = 'agent2api-server-windows-amd64.zip'
    }
}

function Invoke-TestPrepare {
    $s = $script:SelfTest
    $cfg = New-TestConfig
    $cfg.targetVersion = $s.TargetVersion
    $cfg.zipUrl = 'https://example.invalid/release.zip'
    $cfg.zipSize = (Get-Item -LiteralPath $s.ZipPath).Length
    $cfg.expectedSha = $s.ExpectedSha
    $prepared = Invoke-PrepareBody $cfg
    Assert-True ($prepared.ok -eq $true) ('prepare should succeed: ' + [string]$prepared.error)
    return @{ cfg = $cfg; prepared = $prepared }
}

function Invoke-TestSwitch {
    param($Prepared)
    $s = $script:SelfTest
    $cfg = New-TestConfig
    $cfg.targetVersion = $s.TargetVersion
    $cfg.stagedDir = $Prepared.prepared.stagedDir
    $cfg.stagedExeSha = $Prepared.prepared.stagedExeSha
    $cfg.stagedUiCount = $Prepared.prepared.stagedUiCount
    $cfg.backupDir = $Prepared.prepared.backupDir
    return (Invoke-SwitchBody $cfg)
}

# ==============================================================================
# Scenarios
# ==============================================================================

function Test-Status {
    Reset-Sandbox
    $s = $script:SelfTest
    $cfg = New-TestConfig
    $cfg.wantVersion = ''
    $r = Invoke-StatusBody $cfg
    Assert-True ($r.ok -eq $true) 'status ok'
    Assert-Equal $r.panelVersion $s.OldVersion 'status reports the running version'
    Assert-Equal $r.accountCount 10 'status account count'
    Assert-Equal @($r.packs).Count 2 'status pack count'
    Assert-Equal $r.release.version $s.TargetVersion 'status resolves the release'
    Assert-Equal $r.release.expectedSha $s.ExpectedSha 'status carries the published checksum'
    Assert-True ($r.keyFound -eq $true) 'status finds the key'
    Assert-Equal @($r.backups).Count 0 'status sees no backup yet'
}

function Test-StatusReleaseWithoutChecksum {
    # A release without the checksum asset must be reported, never guessed.
    # The CDN is switched off on purpose: this scenario is about the GitHub
    # fallback, where the checksum can only come from the sidecar asset.
    Reset-Sandbox
    $script:SelfTest.CdnFeedEnabled = $false
    $script:SelfTest.ReleaseWithoutSha = $true
    $cfg = New-TestConfig
    $cfg.wantVersion = ''
    $r = Invoke-StatusBody $cfg
    Assert-True ($r.ok -eq $true) 'status itself still succeeds'
    Assert-True ($r.release -eq $null) 'release is null without a checksum asset'
    Assert-True ([string]$r.releaseError -like '*no checksum asset*') ('release error explains why: ' + [string]$r.releaseError)
}

function Test-StatusUsesCdnFeed {
    # The CDN feed is the primary lookup: the asset URL and the checksum both
    # come from there, and no .sha256 sidecar has to be downloaded.
    Reset-Sandbox
    $s = $script:SelfTest
    $cfg = New-TestConfig
    $cfg.wantVersion = ''
    $r = Invoke-StatusBody $cfg
    Assert-True ($r.ok -eq $true) 'status ok'
    Assert-True ($r.release -ne $null) 'release resolved from the CDN feed'
    Assert-Equal $r.release.version $s.TargetVersion 'CDN feed resolves the version'
    Assert-Equal $r.release.expectedSha $s.ExpectedSha 'CDN digest is the expected checksum'
    Assert-Equal $r.release.zipUrl 'https://cdn.example.invalid/release.zip' 'asset URL comes from the CDN feed'
    Assert-Equal $r.release.zipSize (Get-Item -LiteralPath $s.ZipPath).Length 'asset size comes from the CDN feed'
    Assert-Equal $r.release.shaUrl '' 'no checksum sidecar is fetched from the CDN path'
}

function Test-StatusCdnFallbackToGitHub {
    # When the CDN cannot answer, the GitHub API is used instead and the
    # checksum sidecar is downloaded as before.
    Reset-Sandbox
    $s = $script:SelfTest
    $script:SelfTest.CdnFeedEnabled = $false
    $cfg = New-TestConfig
    $cfg.wantVersion = ''
    $r = Invoke-StatusBody $cfg
    Assert-True ($r.ok -eq $true) 'status ok'
    Assert-True ($r.release -ne $null) 'release resolved through the GitHub fallback'
    Assert-Equal $r.release.version $s.TargetVersion 'fallback resolves the version'
    Assert-Equal $r.release.expectedSha $s.ExpectedSha 'fallback carries the published checksum'
    Assert-Equal $r.release.zipUrl 'https://example.invalid/release.zip' 'asset URL comes from GitHub'
    Assert-True ($r.release.shaUrl -like '*.sha256') 'fallback fetches the checksum sidecar'
}

function Test-StatusCdnDigestMissingFallsBack {
    # A CDN asset without a usable digest must not be trusted: the lookup
    # falls back to GitHub, which downloads the published sidecar.
    Reset-Sandbox
    $s = $script:SelfTest
    $script:SelfTest.CdnDigestMissing = $true
    $cfg = New-TestConfig
    $cfg.wantVersion = ''
    $r = Invoke-StatusBody $cfg
    Assert-True ($r.ok -eq $true) 'status ok'
    Assert-True ($r.release -ne $null) 'release resolved through the GitHub fallback'
    Assert-Equal $r.release.expectedSha $s.ExpectedSha 'fallback carries the published checksum'
    Assert-Equal $r.release.zipUrl 'https://example.invalid/release.zip' 'asset URL comes from GitHub'
}

function Test-DownloadIgnoresLockedScratchFile {
    # An interrupted download can leave a .part file locked for a long time
    # (the handle outlives the writer). A later run must not be blocked by it:
    # the scratch file name is unique per attempt.
    Reset-Sandbox
    $s = $script:SelfTest
    $target = Join-Path $s.Pkgs 'agent2api-server-windows-amd64-3.7.7.zip'
    $stale = $target + '.part'
    Set-Content -LiteralPath $stale -Value 'stale'
    $lock = $null
    try {
        $lock = [IO.File]::Open($stale, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        # The real helper must succeed while the stale file stays locked.
        & $script:SelfTestRealSaveRemoteFile -Url 'https://example.invalid/release.zip' -OutFile $target -TimeoutSec 60
        Assert-True (Test-Path -LiteralPath $target) 'download produced the target file'
        Assert-Equal (Get-Sha256 -Path $target) $s.ExpectedSha 'downloaded file has the expected hash'
        # The stale file is still there (we cannot delete a locked file) and the
        # new run must not have reused its name.
        Assert-True (Test-Path -LiteralPath $stale) 'stale scratch file is left untouched'
        $leftovers = @(Get-ChildItem $s.Pkgs -Filter '*.part-*' -ErrorAction SilentlyContinue)
        Assert-Equal $leftovers.Count 0 'no scratch file with the new naming is left behind'
    } finally {
        if ($null -ne $lock) { $lock.Close(); $lock.Dispose() }
    }
}

function Test-Prepare {
    Reset-Sandbox
    $s = $script:SelfTest
    $first = Invoke-TestPrepare
    $p = $first.prepared
    Assert-True ($p.reused -eq $false) 'first prepare downloads'
    Assert-Equal (Get-Sha256 -Path $p.zipPath) $s.ExpectedSha 'zip downloaded and verified'
    Assert-Equal $p.stagedExeSha $s.NewExeSha 'staged exe is the new program'
    Assert-Equal $p.stagedUiCount 3 'staged ui file count'
    Assert-Equal $p.fromVersion $s.OldVersion 'backup records the running version'
    Assert-Equal $p.oldExeSha $s.OldExeSha 'backup holds the old exe'
    Assert-True (Test-Path -LiteralPath (Join-Path $p.backupDir 'manifest.json')) 'manifest written'
    Assert-True (Test-Path -LiteralPath (Join-Path $p.backupDir 'install-service.ps1')) 'installer backed up'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'live exe untouched by prepare'

    # A second run in the same second must neither collide nor download again.
    $second = Invoke-PrepareBody $first.cfg
    Assert-True ($second.ok -eq $true) ('second prepare succeeds: ' + [string]$second.error)
    Assert-True ($second.reused -eq $true) 'second prepare reuses the zip'
    Assert-True ($second.backupDir -ne $p.backupDir) 'second prepare uses a new backup directory'

    # A checksum mismatch aborts before anything is staged or backed up.
    $badCfg = New-TestConfig
    $badCfg.targetVersion = $s.TargetVersion
    $badCfg.zipUrl = 'https://example.invalid/release.zip'
    $badCfg.zipSize = $first.cfg.zipSize
    $badCfg.expectedSha = ('0' * 64)
    $bad = Invoke-PrepareBody $badCfg
    Assert-True ($bad.ok -eq $false) 'wrong checksum fails'
    Assert-Equal $bad.stage 'download' 'wrong checksum fails at the download stage'

    Assert-Equal $script:SelfTest.StopCount 0 'prepare never stops the service'
}

function Test-SwitchSuccess {
    Reset-Sandbox
    $s = $script:SelfTest
    $prepared = Invoke-TestPrepare
    $r = Invoke-TestSwitch $prepared
    Assert-True ($r.ok -eq $true) ('switch succeeds: ' + [string]$r.error)
    Assert-Equal $r.stage 'accounts' 'switch reaches the last verification stage'
    Assert-True ($r.rolledBack -eq $false) 'no rollback'
    Assert-Equal $r.listenPidBefore 4000000 'pid before'
    Assert-True ($r.listenPidAfter -ne $r.listenPidBefore) 'pid changed'
    Assert-Equal $r.panelVersion $s.TargetVersion 'version after'
    Assert-Equal $r.accountCountBefore 10 'accounts before'
    Assert-Equal $r.accountCountAfter 10 'accounts after'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.NewExeSha 'live exe replaced'
    Assert-True (Test-Path -LiteralPath (Join-Path $s.AppDir 'ui\new-only.js')) 'live ui replaced'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $s.AppDir 'ui\old-only.js'))) 'old ui files removed'
    Assert-True (Test-Path -LiteralPath (Join-Path $prepared.prepared.backupDir 'ui-old\old-only.js')) 'old ui parked in the backup'
    Assert-Equal (Get-TestFileText (Join-Path $prepared.prepared.backupDir 'db\agent2api.db')) 'db-v1' 'database backed up before the swap'
    Assert-True (Test-Path -LiteralPath (Join-Path $prepared.prepared.backupDir 'db\agent2api.db-wal')) 'write-ahead log backed up'
    Assert-Equal $script:SelfTest.StopCount 1 'stopped once'
    Assert-Equal $script:SelfTest.StartCount 1 'started once'
    $leftovers = @(Get-ChildItem -LiteralPath $s.AppDir -Directory | Where-Object { $_.Name -like 'ui-old-*' })
    Assert-Equal $leftovers.Count 0 'no ui-old-* directory left in the app directory'
    Assert-Equal (Get-TestFileText (Join-Path $s.AppDir 'install-service.ps1')) '# old installer' 'installer script untouched'
}

function Test-SwitchRollbackOnVersion {
    Reset-Sandbox
    $s = $script:SelfTest
    $prepared = Invoke-TestPrepare
    $s.FailAt = 'version'
    $r = Invoke-TestSwitch $prepared
    Assert-True ($r.ok -eq $false) 'switch fails'
    Assert-Equal $r.stage 'version' 'fails at the version stage'
    Assert-True ($r.rolledBack -eq $true) ('rolled back: ' + [string]$r.rollbackError)
    Assert-Equal $r.rollbackVersion $s.OldVersion 'old version serving again'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'old exe restored'
    Assert-True (Test-Path -LiteralPath (Join-Path $s.AppDir 'ui\old-only.js')) 'old ui restored'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $s.AppDir 'ui\new-only.js'))) 'new ui removed'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db')) 'db-v1' 'database restored'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db-wal')) 'wal-v1' 'write-ahead log restored'
    Assert-Equal $script:SelfTest.StartCount 2 'started the new version, then the old one'
    Assert-Equal $script:SelfTest.ServiceState 'Running' 'service running after rollback'
}

function Test-SwitchRollbackOnPlugins {
    Reset-Sandbox
    $prepared = Invoke-TestPrepare
    $script:SelfTest.FailAt = 'plugins'
    $r = Invoke-TestSwitch $prepared
    Assert-True ($r.ok -eq $false) 'switch fails'
    Assert-Equal $r.stage 'plugins' 'fails at the plugins stage'
    Assert-True ($r.rolledBack -eq $true) ('rolled back: ' + [string]$r.rollbackError)
    Assert-Equal (Get-Sha256 -Path (Join-Path $script:SelfTest.AppDir 'agent2api-server.exe')) $script:SelfTest.OldExeSha 'old exe restored'
}

function Test-SwitchRollbackOnAccounts {
    Reset-Sandbox
    $prepared = Invoke-TestPrepare
    $script:SelfTest.FailAt = 'accounts'
    $r = Invoke-TestSwitch $prepared
    Assert-True ($r.ok -eq $false) 'switch fails'
    Assert-Equal $r.stage 'accounts' 'fails at the accounts stage'
    Assert-True ($r.rolledBack -eq $true) ('rolled back: ' + [string]$r.rollbackError)
    Assert-Equal (Get-TestFileText (Join-Path $script:SelfTest.DataDir 'agent2api.db')) 'db-v1' 'database restored'
}

function Test-SwitchPreflightNotRunning {
    Reset-Sandbox
    $s = $script:SelfTest
    $prepared = Invoke-TestPrepare
    $s.ServiceState = 'Stopped'
    $s.ListenPid = 0
    $r = Invoke-TestSwitch $prepared
    Assert-True ($r.ok -eq $false) 'switch refuses'
    Assert-Equal $r.stage 'preflight' 'fails at preflight'
    Assert-True ($r.serviceTouched -eq $false) 'service not touched'
    Assert-True ($r.rolledBack -eq $false) 'nothing to roll back'
    Assert-Equal $script:SelfTest.StopCount 0 'never stopped'
    Assert-Equal $script:SelfTest.StartCount 0 'never started'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'live exe untouched'
}

function Test-SwitchStopHangs {
    Reset-Sandbox
    $s = $script:SelfTest
    $prepared = Invoke-TestPrepare
    $s.StopHangs = $true
    $r = Invoke-TestSwitch $prepared
    Assert-True ($r.ok -eq $false) 'switch fails'
    Assert-Equal $r.stage 'stop' 'fails at the stop stage'
    Assert-True ($r.serviceTouched -eq $true) 'service was touched'
    Assert-True ($r.rolledBack -eq $false) 'rollback cannot run while the service hangs'
    Assert-True ($r.rollbackError -ne '') 'rollback error is reported'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'live exe untouched'
}

function Test-RollbackProgramOnly {
    Reset-Sandbox
    $s = $script:SelfTest
    $prepared = Invoke-TestPrepare
    $ok = Invoke-TestSwitch $prepared
    Assert-True ($ok.ok -eq $true) 'upgrade before rollback succeeds'

    $cfg = New-TestConfig
    $cfg.backupName = Split-Path -Leaf $prepared.prepared.backupDir
    $cfg.withDb = $false
    $cfg.apply = $false
    $dry = Invoke-RollbackBody $cfg
    Assert-True ($dry.ok -eq $true) ('rollback preview succeeds: ' + [string]$dry.error)
    Assert-True ($dry.dryRun -eq $true) 'preview is flagged as dry run'
    Assert-Equal $dry.fromVersion $s.OldVersion 'preview reads fromVersion from the manifest'
    Assert-Equal $dry.toVersion $s.TargetVersion 'preview reads toVersion from the manifest'
    Assert-Equal $dry.uiSource 'ui-old' 'preview prefers the parked ui'
    Assert-True ($dry.hasDb -eq $true) 'preview sees the database backup'
    Assert-True ($dry.sameVersion -eq $false) 'preview sees a different target version'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.NewExeSha 'preview changes nothing'

    $cfg.apply = $true
    $done = Invoke-RollbackBody $cfg
    Assert-True ($done.ok -eq $true) ('rollback succeeds: ' + [string]$done.error)
    Assert-True ($done.dryRun -eq $false) 'apply is not a dry run'
    Assert-True ($done.dbRestored -eq $false) 'database not restored without --with-db'
    Assert-Equal $done.versionAfter $s.OldVersion 'version after rollback'
    Assert-True ($done.versionOk -eq $true) 'version check passes'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'old exe restored'
    Assert-True (Test-Path -LiteralPath (Join-Path $s.AppDir 'ui\old-only.js')) 'old ui restored'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db')) 'db-v2-by-new' 'database left as the new version wrote it'
}

function Test-RollbackWithDb {
    Reset-Sandbox
    $s = $script:SelfTest
    $prepared = Invoke-TestPrepare
    $null = Invoke-TestSwitch $prepared
    $cfg = New-TestConfig
    $cfg.backupName = Split-Path -Leaf $prepared.prepared.backupDir
    $cfg.withDb = $true
    $cfg.apply = $true
    $done = Invoke-RollbackBody $cfg
    Assert-True ($done.ok -eq $true) ('rollback with db succeeds: ' + [string]$done.error)
    Assert-True ($done.dbRestored -eq $true) 'database restored'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db')) 'db-v1' 'main database file restored'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db-wal')) 'wal-v1' 'write-ahead log restored'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db-shm')) 'shm-v1' 'shared memory file restored'
}

function Test-RollbackPicksLatest {
    Reset-Sandbox
    $prepared = Invoke-TestPrepare
    $null = Invoke-TestSwitch $prepared
    $cfg = New-TestConfig
    $cfg.backupName = ''
    $cfg.withDb = $false
    $cfg.apply = $false
    $dry = Invoke-RollbackBody $cfg
    Assert-True ($dry.ok -eq $true) ('rollback without a name succeeds: ' + [string]$dry.error)
    Assert-Equal $dry.backupDir $prepared.prepared.backupDir 'rollback picks the newest backup'
}

function Test-RollbackLegacyBackup {
    # A backup written before manifest.json existed: version from the directory
    # name, ui taken from the plain "ui" copy. Its version differs from what the
    # sandbox program reports, so the verification must flag the mismatch.
    Reset-Sandbox
    $s = $script:SelfTest
    $legacy = Join-Path $s.Backups 'gateway-0.9.0-20260101-010101'
    New-Item -ItemType Directory -Force -Path (Join-Path $legacy 'ui') | Out-Null
    Set-Content -LiteralPath (Join-Path $legacy 'agent2api-server.exe') -Value 'old-program'
    Set-Content -LiteralPath (Join-Path $legacy 'ui\index.html') -Value '<html>legacy</html>'

    $cfg = New-TestConfig
    $cfg.backupName = 'gateway-0.9.0-20260101-010101'
    $cfg.withDb = $false
    $cfg.apply = $false
    $dry = Invoke-RollbackBody $cfg
    Assert-True ($dry.ok -eq $true) ('legacy preview succeeds: ' + [string]$dry.error)
    Assert-Equal $dry.fromVersion '0.9.0' 'legacy version read from the directory name'
    Assert-Equal $dry.uiSource 'ui' 'legacy ui taken from the plain copy'
    Assert-True ($dry.hasDb -eq $false) 'legacy backup has no database'

    $cfg.apply = $true
    $done = Invoke-RollbackBody $cfg
    Assert-True ($done.ok -eq $false) 'legacy restore reports the version mismatch'
    Assert-Equal $done.stage 'verify' 'legacy restore fails at verification'
    Assert-True ($done.versionOk -eq $false) 'version check flags the mismatch'
    Assert-Equal (Get-TestFileText (Join-Path $s.AppDir 'ui\index.html')) '<html>legacy</html>' 'legacy ui restored anyway'

    # --with-db on a backup without a database is refused before anything is touched.
    $cfg.withDb = $true
    $cfg.apply = $false
    $refused = Invoke-RollbackBody $cfg
    Assert-True ($refused.ok -eq $false) '--with-db without a database backup is refused'
    Assert-Equal $refused.stage 'inspect' 'refused at the inspect stage'
}

# ==============================================================================
# Runner
# ==============================================================================

$script:SelfTestRoots = @()
$tests = @(
    'Test-Status',
    'Test-StatusReleaseWithoutChecksum',
    'Test-Prepare',
    'Test-SwitchSuccess',
    'Test-SwitchRollbackOnVersion',
    'Test-SwitchRollbackOnPlugins',
    'Test-SwitchRollbackOnAccounts',
    'Test-SwitchPreflightNotRunning',
    'Test-SwitchStopHangs',
    'Test-RollbackProgramOnly',
    'Test-RollbackWithDb',
    'Test-RollbackPicksLatest',
    'Test-RollbackLegacyBackup',
    'Test-StatusUsesCdnFeed',
    'Test-StatusCdnFallbackToGitHub',
    'Test-StatusCdnDigestMissingFallsBack',
    'Test-DownloadIgnoresLockedScratchFile'
)
$failed = 0
try {
    foreach ($test in $tests) {
        try {
            & $test
            Write-Host ('PASS ' + $test)
        } catch {
            $failed = $failed + 1
            Write-Host ('FAIL ' + $test + ' : ' + [string]$_.Exception.Message)
        }
    }
} finally {
    foreach ($root in $script:SelfTestRoots) {
        if (Test-Path -LiteralPath $root) {
            Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
if ($failed -gt 0) {
    Write-Host ([string]$failed + ' scenario(s) failed')
    exit 1
}
Write-Host ('all ' + [string]$tests.Count + ' scenarios passed')
exit 0
