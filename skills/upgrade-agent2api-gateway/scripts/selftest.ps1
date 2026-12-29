# ----------------------------------------------------------------------------
# Offline self-test for the gateway upgrade phases.
#
# Runs entirely on the main machine against a sandbox directory under %TEMP%:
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
. (Join-Path $PSScriptRoot 'ps\patch.ps1')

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
# Write the two simulated minified icon chunks with the same code shape as
# upstream v3.7.6, plus an index.html that references the provider-icon chunk.
function Write-TestIconChunks {
    param([string]$UiDir, [string]$TableExtra = '', [string]$HookTopJs = '')
    $chunksDir = Join-Path $UiDir 'islands\chunks'
    New-Item -ItemType Directory -Force -Path $chunksDir | Out-Null
    # The provider-icons module owns the provider -> asset table and the
    # script-icon path filter; both are exported under minified aliases.
    $tableJs = 'const d={workbuddy:"assets/providers/workbuddy.png",zcode:"assets/providers/zcode.png",trae:"assets/providers/trae.png"' + $TableExtra + '};function t(s){return typeof s=="string"&&/^\/plugins\/script-icons\/[a-f0-9]{64}\.(png|jpg|gif|webp|ico|svg)$/.test(s)?s:""}function n(s,e){return s?String(s[e]||""):""}export{d as B,t as c,n as p};'
    Write-Utf8NoBom -Path (Join-Path $chunksDir 'provider-icons-Cy9kZJCC.js') -Text $tableJs
    $hookJs = $HookTopJs + 'function x(e,n=b[e]||""){const d=null;return w(d,n)}export{x as u};'
    Write-Utf8NoBom -Path (Join-Path $chunksDir 'provider-icon-hj4hJZMK.js') -Text $hookJs
    # Middle hashed chunk referencing the icon hook, simulating page chunks under immutable cache.
    Write-Utf8NoBom -Path (Join-Path $chunksDir 'consumer-AAA111.js') -Text 'import{x as u}from"./provider-icon-hj4hJZMK.js";export const c=u;'
}

# Write a simulated plugins-page chunk with the same code shape as upstream
# v3.7.7: it imports the script-icon resolver from the provider-icons module,
# wraps it in a useCallback and calls that wrapper on four icon fields.
function Write-TestPluginPageChunk {
    param([string]$UiDir, [string]$ChunkName = 'plugins-page-7OBBYKSh.js')
    $chunksDir = Join-Path $UiDir 'islands\chunks'
    New-Item -ItemType Directory -Force -Path $chunksDir | Out-Null
    $pageJs = 'import{c as Ki,r as bt}from"./provider-icons-Cy9kZJCC.js";' +
        'const act="/api/plugins/scripts/change";' +
        'function S(){const t=r.useCallback(z=>{const q=Ki(z);return q?bt(q):void 0},[]);' +
        'return e.jsx(o,{icon:t(a.icon)}),e.jsx(o,{icon:t(b.icon)}),e.jsx(o,{icon:t(c.icon)}),e.jsx(o,{icon:t(d.icon)})}' +
        'export{S as p};'
    Write-Utf8NoBom -Path (Join-Path $chunksDir $ChunkName) -Text $pageJs
    # The fixed entry points reference the page chunk.
    $indexPath = Join-Path $UiDir 'index.html'
    $indexText = [IO.File]::ReadAllText($indexPath, [Text.Encoding]::UTF8)
    Write-Utf8NoBom -Path $indexPath -Text ($indexText + '<script type="module" src="./islands/chunks/' + $ChunkName + '"></script>')
}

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

function New-PatchBodyConfig {
    param([bool]$Apply, [bool]$Rollback, [string]$BackupName = '')
    $cfg = New-TestConfig
    $cfg.apply = $Apply
    $cfg.rollback = $Rollback
    $cfg.backupName = $BackupName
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
    Write-TestIconChunks -UiDir (Join-Path $s.AppDir 'ui')
    Write-TestIconChunks -UiDir (Join-Path $s.NewPkg 'ui')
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
    Assert-Equal $p.stagedUiCount 8 'staged ui file count (6 originals + 2 new closure chunks, old kept)'
    Assert-Equal $p.iconPatch.status 'patched' 'prepare patches the staged ui by default'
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
function Test-IconPatchUnit {
    Reset-Sandbox
    $uiDir = Join-Path $script:SelfTest.NewPkg 'ui'
    $untouchedBefore = @(
        (Get-Sha256 -Path (Join-Path $uiDir 'new-only.js')),
        (Get-Sha256 -Path (Join-Path $uiDir 'css\a.css')),
        (Get-Sha256 -Path (Join-Path $uiDir 'islands\chunks\provider-icons-Cy9kZJCC.js')),
        (Get-Sha256 -Path (Join-Path $uiDir 'islands\chunks\provider-icon-hj4hJZMK.js')),
        (Get-Sha256 -Path (Join-Path $uiDir 'islands\chunks\consumer-AAA111.js'))
    )
    # Preview (-DryRun) must not write anything.
    $preview = Invoke-UiIconPatch -UiDir $uiDir -DryRun $true
    Assert-Equal $preview.status 'would-patch' 'dry run reports would-patch'
    Assert-True (Test-Path -LiteralPath (Join-Path $uiDir 'islands\chunks\provider-icon-hj4hJZMK.js')) 'dry run leaves old chunk in place'

    $p = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    Assert-Equal $p.status 'patched' 'patch applied'
    Assert-Equal $p.written $true 'patch written'
    Assert-Equal @($p.appliedItems).Count 6 'all six items applied when upstream lacks them'
    Assert-Equal @($p.skippedOfficialItems).Count 0 'nothing skipped when upstream lacks all items'
    Assert-Equal $p.chunkOldName 'provider-icon-hj4hJZMK.js' 'old chunk name reported'
    Assert-True ($p.chunkNewName -like 'provider-icon-*.js' -and $p.chunkNewName -ne $p.chunkOldName) 'new hash chunk name generated'
    Assert-Equal @($p.renamedChunks).Count 2 'two chunks renamed in closure (target + middle consumer)'

    $newChunkPath = Join-Path $uiDir ('islands\chunks\' + $p.chunkNewName)
    Assert-True (Test-Path -LiteralPath $newChunkPath) 'new patched chunk exists'
    # Old immutable chunks are preserved untouched on disk (no 404 for cached importers).
    $oldHookPath = Join-Path $uiDir 'islands\chunks\provider-icon-hj4hJZMK.js'
    $oldConsumerPath = Join-Path $uiDir 'islands\chunks\consumer-AAA111.js'
    Assert-True (Test-Path -LiteralPath $oldHookPath) 'old icon chunk kept on disk'
    Assert-True (Test-Path -LiteralPath $oldConsumerPath) 'old consumer chunk kept on disk'

    $newText = [IO.File]::ReadAllText($newChunkPath, [Text.Encoding]::UTF8)
    Assert-True ($newText.Contains('__a2aIconPick(n, e, b)')) 'fallback wrapper wired to upstream fallback value'
    Assert-True ($newText.Contains('a2a-icon-patch-v2')) 'v2 patch marker present'
    Assert-True ($newText.Contains('assets/providers/trae.png')) 'trae-cn alias present'
    Assert-True ($newText.Contains('assets/providers/opencode-go.png')) 'opencode-go alias present'
    Assert-True ($newText.Contains('assets/agents/kimi-code.png')) 'kimi icon present'

    # Entry chain: index.html -> new consumer chunk -> new patched chunk.
    $indexText = [IO.File]::ReadAllText((Join-Path $uiDir 'index.html'), [Text.Encoding]::UTF8)
    Assert-True (-not $indexText.Contains('consumer-AAA111.js')) 'index.html no longer references old consumer name'
    $mCons = [regex]::Match($indexText, 'consumer-[A-Za-z0-9]+\.js')
    Assert-True $mCons.Success 'index.html references a consumer chunk'
    $newConsumerPath = Join-Path $uiDir ('islands\chunks\' + $mCons.Value)
    Assert-True (Test-Path -LiteralPath $newConsumerPath) 'new consumer chunk exists on disk'
    Assert-True ($mCons.Value -ne 'consumer-AAA111.js') 'middle consumer chunk got a new hashed name'
    $newConsumerText = [IO.File]::ReadAllText($newConsumerPath, [Text.Encoding]::UTF8)
    Assert-True ($newConsumerText.Contains($p.chunkNewName)) 'new consumer chunk imports new patched chunk'

    # Old chain still intact on disk too.
    $oldConsumerText = [IO.File]::ReadAllText($oldConsumerPath, [Text.Encoding]::UTF8)
    Assert-True ($oldConsumerText.Contains('provider-icon-hj4hJZMK.js')) 'old consumer chunk still points at old hook chunk'

    # Untouched files and preserved old hashed chunks keep identical bytes.
    $untouchedAfter = @(
        (Get-Sha256 -Path (Join-Path $uiDir 'new-only.js')),
        (Get-Sha256 -Path (Join-Path $uiDir 'css\a.css')),
        (Get-Sha256 -Path (Join-Path $uiDir 'islands\chunks\provider-icons-Cy9kZJCC.js')),
        (Get-Sha256 -Path $oldHookPath),
        (Get-Sha256 -Path $oldConsumerPath)
    )
    Assert-Equal ($untouchedAfter -join ',') ($untouchedBefore -join ',') 'all original chunks and unrelated files unchanged byte for byte'
}

function Test-IconPatchIdempotent {
    Reset-Sandbox
    $uiDir = Join-Path $script:SelfTest.NewPkg 'ui'
    $first = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    $countBefore = @(Get-ChildItem -LiteralPath $uiDir -Recurse -File).Count
    $shaBefore = Get-Sha256 -Path (Join-Path $uiDir ('islands\chunks\' + $first.chunkNewName))
    $second = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    Assert-Equal $second.status 'already-patched' 'second run reports already-patched'
    Assert-Equal $second.plannedChange $false 'second run plans no change'
    Assert-Equal $second.written $false 'second run writes nothing'
    $shaAfter = Get-Sha256 -Path (Join-Path $uiDir ('islands\chunks\' + $second.chunkNewName))
    Assert-Equal $shaAfter $shaBefore 'chunk bytes unchanged on second run'
    Assert-Equal @(Get-ChildItem -LiteralPath $uiDir -Recurse -File).Count $countBefore 'file count unchanged on second run'
}

function Test-IconPatchCycleClosureAndOldPreserved {
    Reset-Sandbox
    $uiDir = Join-Path $script:SelfTest.NewPkg 'ui'
    $chunksDir = Join-Path $uiDir 'islands\chunks'
    # Build a circular import pair where one side references the patched chunk.
    Write-Utf8NoBom -Path (Join-Path $chunksDir 'cycle-a-AAAA.js') -Text 'import"./consumer-AAA111.js";import"./cycle-b-BBBB.js";export const a=1;'
    Write-Utf8NoBom -Path (Join-Path $chunksDir 'cycle-b-BBBB.js') -Text 'import"./cycle-a-AAAA.js";export const b=2;'
    $indexPath = Join-Path $uiDir 'index.html'
    $idxOrig = [IO.File]::ReadAllText($indexPath, [Text.Encoding]::UTF8)
    Write-Utf8NoBom -Path $indexPath -Text ($idxOrig + '<script type="module" src="./islands/chunks/cycle-a-AAAA.js"></script>')

    $origChunkHashes = @{}
    foreach ($f in @(Get-ChildItem -LiteralPath $chunksDir -File)) {
        $origChunkHashes[$f.Name] = (Get-Sha256 -Path $f.FullName)
    }

    $p = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    Assert-Equal $p.status 'patched' 'circular graph patch terminates and applies'

    # Every original hashed chunk on disk keeps its exact original bytes.
    foreach ($name in $origChunkHashes.Keys) {
        $fp = Join-Path $chunksDir $name
        Assert-True (Test-Path -LiteralPath $fp) ('original chunk still on disk: ' + $name)
        Assert-Equal (Get-Sha256 -Path $fp) $origChunkHashes[$name] ('original chunk bytes unchanged: ' + $name)
    }

    # All members of the cycle that reached the renamed target were renamed.
    $renamedOlds = @($p.renamedChunks | ForEach-Object { ($_ -split ' -> ')[0] })
    Assert-True ($renamedOlds -contains 'consumer-AAA111.js') 'consumer renamed in closure'
    Assert-True ($renamedOlds -contains 'cycle-a-AAAA.js') 'cycle-a renamed in closure'
    Assert-True ($renamedOlds -contains 'cycle-b-BBBB.js') 'cycle-b renamed in closure (no infinite loop)'

    # Walk the NEW graph starting from index.html: every referenced chunk exists on
    # disk and we can reach the v2 patched chunk.
    $newChunkDirFiles = @{}
    foreach ($f in @(Get-ChildItem -LiteralPath $chunksDir -File)) {
        $newChunkDirFiles[$f.Name] = [IO.File]::ReadAllText($f.FullName, [Text.Encoding]::UTF8)
    }
    $idxNew = [IO.File]::ReadAllText($indexPath, [Text.Encoding]::UTF8)
    $visited = @{}
    $stack = New-Object System.Collections.Generic.Stack[string]
    foreach ($m in [regex]::Matches($idxNew, 'islands/chunks/([A-Za-z0-9_.-]+\.js)')) {
        $stack.Push($m.Groups[1].Value)
    }
    $foundV2 = $false
    while ($stack.Count -gt 0) {
        $cur = $stack.Pop()
        if (-not $newChunkDirFiles.ContainsKey($cur)) {
            throw ('closure reference missing on disk from index graph: ' + $cur)
        }
        if ($visited.ContainsKey($cur)) { continue }
        $visited[$cur] = $true
        if ($newChunkDirFiles[$cur].Contains('a2a-icon-patch-v2')) { $foundV2 = $true }
        foreach ($m2 in [regex]::Matches($newChunkDirFiles[$cur], '(?:\./|chunks/)([A-Za-z0-9_.-]+\.js)')) {
            $refName = $m2.Groups[1].Value
            if (-not $newChunkDirFiles.ContainsKey($refName)) {
                throw ('chunk imports missing chunk file: ' + $refName + ' from ' + $cur)
            }
            if (-not $visited.ContainsKey($refName)) { $stack.Push($refName) }
        }
    }
    Assert-True $foundV2 'new graph reachable from index.html reaches v2 patched chunk'
}

function Test-IconPatchOfficialPartialAndFull {
    # A) Official already added trae-cn to the table and native -plugin handling:
    # only those two items are skipped, and their branches are not injected.
    Reset-Sandbox
    $uiDir = Join-Path $script:SelfTest.NewPkg 'ui'
    Write-TestIconChunks -UiDir $uiDir -TableExtra ',"trae-cn":"assets/providers/trae.png"' -HookTopJs 'var a1="-plugin";'
    $p = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    Assert-True ($p.skippedOfficialItems -contains 'alias-trae-cn') 'official trae-cn skipped'
    Assert-True ($p.skippedOfficialItems -contains 'plugin-suffix') 'official -plugin handling skipped'
    Assert-True (-not ($p.appliedItems -contains 'alias-trae-cn')) 'trae-cn not in applied items'
    Assert-True (-not ($p.appliedItems -contains 'plugin-suffix')) 'plugin-suffix not in applied items'
    Assert-True ($p.appliedItems -contains 'custom-preset') 'custom-preset still applied'
    $text = [IO.File]::ReadAllText((Join-Path $uiDir ('islands\chunks\' + $p.chunkNewName)), [Text.Encoding]::UTF8)
    Assert-True (-not $text.Contains('if (p === "trae-cn")')) 'skipped trae-cn branch not injected'
    Assert-True ($text.Contains('__a2aNormBase')) 'custom preset helper still injected'

    # B) Official already handles custom presets: custom-preset skipped and its helper not emitted.
    Reset-Sandbox
    $uiDir = Join-Path $script:SelfTest.NewPkg 'ui'
    Write-TestIconChunks -UiDir $uiDir -HookTopJs 'var b1="wbPresetProviders";'
    $p = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    Assert-True ($p.skippedOfficialItems -contains 'custom-preset') 'official custom preset skipped'
    Assert-True (-not ($p.appliedItems -contains 'custom-preset')) 'custom-preset not applied'
    $text = [IO.File]::ReadAllText((Join-Path $uiDir ('islands\chunks\' + $p.chunkNewName)), [Text.Encoding]::UTF8)
    Assert-True (-not $text.Contains('__a2aNormBase')) 'preset key helper not injected when skipped'
    Assert-True ($text.Contains('kimi-code.png')) 'kimi fallback still injected'

    # C) Official ships everything: patch skips entirely and touches zero files.
    Reset-Sandbox
    $uiDir = Join-Path $script:SelfTest.NewPkg 'ui'
    $extra = ',"trae-cn":"assets/providers/trae.png","trae-global":"assets/providers/trae.png","opencode-go":"assets/providers/opencode-go.png"'
    $hookPrefix = 'var a1="-plugin",b1="wbPresetProviders",c1="kimi-code";'
    Write-TestIconChunks -UiDir $uiDir -TableExtra $extra -HookTopJs $hookPrefix
    $hookPath = Join-Path $uiDir 'islands\chunks\provider-icon-hj4hJZMK.js'
    $shaBefore = Get-Sha256 -Path $hookPath
    $p = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    Assert-Equal $p.status 'official-already-complete' 'all six official features detected'
    Assert-Equal $p.officialComplete $true 'officialComplete flag set'
    Assert-Equal $p.plannedChange $false 'no change planned when official complete'
    Assert-Equal $p.written $false 'nothing written when official complete'
    Assert-Equal $p.appliedItems.Count 0 'nothing applied when official complete'
    Assert-Equal (Get-Sha256 -Path $hookPath) $shaBefore 'hook chunk bytes identical when official complete'
    Assert-True (Test-Path -LiteralPath $hookPath) 'original chunk name kept when official complete'
}

function Test-PluginIconPatchUnit {
    # The plugin card fallback is injected into the plugins-page chunk, found by
    # semantics (script-icon resolver -> useCallback wrapper -> icon call sites).
    Reset-Sandbox
    $s = $script:SelfTest
    $uiDir = Join-Path $s.NewPkg 'ui'
    Write-TestPluginPageChunk -UiDir $uiDir
    Assert-Equal (Get-UiPluginIconPatchState -UiDir $uiDir) 'none' 'clean ui reports no plugin patch'

    $preview = Invoke-UiIconPatch -UiDir $uiDir -DryRun $true
    Assert-Equal $preview.status 'would-patch' 'dry run reports would-patch'
    Assert-Equal $preview.pluginPatchStatus 'patched' 'dry run plans the plugin patch'
    Assert-Equal $preview.pluginPatchSiteCount 4 'four plugin icon call sites found'
    Assert-True (Test-Path -LiteralPath (Join-Path $uiDir 'islands\chunks\plugins-page-7OBBYKSh.js')) 'dry run leaves the old page chunk in place'

    $p = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    Assert-Equal $p.status 'patched' 'plugin patch applied'
    Assert-Equal $p.pluginPatchStatus 'patched' 'plugin patch reported as patched'
    Assert-True ($p.pluginChunkNewName -like 'plugins-page-*.js') 'new plugin chunk name generated'
    Assert-True ($p.pluginChunkNewName -ne 'plugins-page-7OBBYKSh.js') 'plugin chunk got a new hashed name'
    Assert-True ($p.renamedChunks -contains ('plugins-page-7OBBYKSh.js -> ' + $p.pluginChunkNewName)) 'page chunk listed in the renamed closure'

    $newPage = Join-Path $uiDir ('islands\chunks\' + $p.pluginChunkNewName)
    Assert-True (Test-Path -LiteralPath $newPage) 'new plugin chunk exists on disk'
    # The old immutable chunk stays on disk so cached importers keep working.
    Assert-True (Test-Path -LiteralPath (Join-Path $uiDir 'islands\chunks\plugins-page-7OBBYKSh.js')) 'old plugin chunk kept on disk'

    $text = [IO.File]::ReadAllText($newPage, [Text.Encoding]::UTF8)
    Assert-True ($text.Contains('a2a-plugin-icon-patch-v1')) 'plugin patch marker present'
    Assert-True ($text.Contains('icon:__a2aPluginIcon(t(a.icon),a)')) 'icon call site wrapped with the fallback'
    Assert-True ($text.Contains('__a2aProviderTable')) 'helper reads the upstream provider table'
    Assert-True ($text.Contains('B as __a2aProviderTable')) 'provider table added to the page import'
    Assert-True ($text.Contains('"-plugin"')) 'plugin suffix fallback present'
    Assert-True ($text.Contains('"trae-cn"')) 'trae alias fallback present'
    Assert-True ($text.Contains('return "/" + value;')) 'table paths are made root relative'

    # The fixed entry points now point at the new chunk name.
    $indexText = [IO.File]::ReadAllText((Join-Path $uiDir 'index.html'), [Text.Encoding]::UTF8)
    Assert-True ($indexText.Contains($p.pluginChunkNewName)) 'index.html references the new plugin chunk'
    Assert-True (-not ($indexText.Contains('plugins-page-7OBBYKSh.js'))) 'index.html no longer references the old plugin chunk'
}

function Test-PluginIconPatchIdempotentAndAbsent {
    # A) Re-running the patch on an already patched ui changes nothing.
    Reset-Sandbox
    $s = $script:SelfTest
    $uiDir = Join-Path $s.NewPkg 'ui'
    Write-TestPluginPageChunk -UiDir $uiDir
    $first = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    $countBefore = @(Get-ChildItem -LiteralPath $uiDir -Recurse -File).Count
    $shaBefore = Get-Sha256 -Path (Join-Path $uiDir ('islands\chunks\' + $first.pluginChunkNewName))
    $second = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    Assert-Equal $second.status 'already-patched' 'second run reports already-patched'
    Assert-Equal $second.plannedChange $false 'second run plans no change'
    Assert-Equal $second.written $false 'second run writes nothing'
    Assert-Equal $second.pluginPatchStatus 'already-patched' 'plugin patch reported as already applied'
    Assert-Equal (Get-Sha256 -Path (Join-Path $uiDir ('islands\chunks\' + $second.pluginChunkNewName))) $shaBefore 'plugin chunk bytes unchanged on second run'
    Assert-Equal @(Get-ChildItem -LiteralPath $uiDir -Recurse -File).Count $countBefore 'file count unchanged on second run'

    # B) A ui without a plugins page chunk is skipped instead of failing.
    Reset-Sandbox
    $s = $script:SelfTest
    $uiDir = Join-Path $s.NewPkg 'ui'
    Assert-Equal (Get-UiPluginIconPatchState -UiDir $uiDir) 'absent' 'ui without a page chunk reports absent'
    $p = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    Assert-Equal $p.pluginPatchStatus 'skipped-no-chunk' 'plugin patch skipped when the page chunk is missing'
    Assert-Equal $p.status 'patched' 'provider patch still applied without a page chunk'
}

function Test-PluginIconPatchAnchorMismatch {
    # An upstream reshuffle of the plugin page must abort before any file is
    # written, never produce a half-patched ui.
    Reset-Sandbox
    $s = $script:SelfTest
    $uiDir = Join-Path $s.NewPkg 'ui'
    Write-TestPluginPageChunk -UiDir $uiDir
    # Drop two of the four icon call sites: the anchor no longer matches.
    $pagePath = Join-Path $uiDir 'islands\chunks\plugins-page-7OBBYKSh.js'
    $text = [IO.File]::ReadAllText($pagePath, [Text.Encoding]::UTF8)
    $text = $text.Replace('e.jsx(o,{icon:t(c.icon)}),e.jsx(o,{icon:t(d.icon)})', '')
    Write-Utf8NoBom -Path $pagePath -Text $text
    $shaBefore = Get-Sha256 -Path $pagePath
    $failed = $false
    try {
        $null = Invoke-UiIconPatch -UiDir $uiDir -DryRun $false
    } catch {
        $failed = $true
    }
    Assert-True $failed 'patch refuses to run when the plugin page anchors changed'
    Assert-Equal (Get-Sha256 -Path $pagePath) $shaBefore 'page chunk untouched when the anchors do not match'
    Assert-Equal (Get-UiPluginIconPatchState -UiDir $uiDir) 'none' 'no plugin patch marker written on failure'
}

function Test-PrepareIconPatchGuardAndSkip {
    # Anchor mismatch must abort prepare BEFORE the service is touched.
    Reset-Sandbox
    $s = $script:SelfTest
    Write-Utf8NoBom -Path (Join-Path $s.NewPkg 'ui\islands\chunks\provider-icon-hj4hJZMK.js') -Text 'function broken(){return 1}'
    Rebuild-TestZip
    $cfg = New-TestPrepareConfig
    $r = Invoke-PrepareBody $cfg
    Assert-Equal $r.ok $false 'prepare fails when icon anchor missing'
    Assert-Equal $r.stage 'icon-patch' 'prepare fails at icon-patch stage'
    Assert-Equal $s.StopCount 0 'service never stopped on icon patch check failure'
    Assert-Equal (Get-TestFileText (Join-Path $s.AppDir 'ui\old-only.js')) 'old' 'live ui untouched on icon patch failure'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'live exe untouched on icon patch failure'

    # Explicit opt-out (--no-icon-patch -> iconPatch = $false) bypasses the broken anchor.
    $skipCfg = New-TestPrepareConfig
    $skipCfg.iconPatch = $false
    $skip = Invoke-PrepareBody $skipCfg
    Assert-Equal $skip.ok $true ('prepare with iconPatch=false succeeds: ' + [string]$skip.error)
    Assert-Equal $skip.iconPatch.status 'disabled' 'iconPatch reported disabled'
    Assert-Equal $skip.stagedUiCount 6 'staged ui count unchanged without patch'

    # Official complete upstream package: default prepare skips cleanly without aborting.
    Reset-Sandbox
    $extra = ',"trae-cn":"assets/providers/trae.png","trae-global":"assets/providers/trae.png","opencode-go":"assets/providers/opencode-go.png"'
    $hookPrefix = 'var a1="-plugin",b1="wbPresetProviders",c1="kimi-code";'
    Write-TestIconChunks -UiDir (Join-Path $script:SelfTest.NewPkg 'ui') -TableExtra $extra -HookTopJs $hookPrefix
    Rebuild-TestZip
    $ok = Invoke-PrepareBody (New-TestPrepareConfig)
    Assert-Equal $ok.ok $true ('prepare succeeds on official complete package: ' + [string]$ok.error)
    Assert-Equal $ok.iconPatch.status 'official-already-complete' 'prepare reports official complete'
    Assert-Equal $ok.stagedUiCount 6 'staged ui count stays 6 on official complete'
    Assert-True (Test-Path -LiteralPath (Join-Path $ok.stagedDir 'ui\islands\chunks\provider-icon-hj4hJZMK.js')) 'original chunk kept on official complete'
}

function Test-PatchIconsApplyAndIdempotentSkip {
    Reset-Sandbox
    $s = $script:SelfTest
    # Preview without apply.
    $preview = Invoke-PatchBody (New-PatchBodyConfig -Apply $false -Rollback $false)
    Assert-Equal $preview.ok $true ('patch preview ok: ' + [string]$preview.error)
    Assert-Equal $preview.dryRun $true 'patch preview is dry run'
    Assert-Equal $preview.skipped $false 'preview sees a needed patch'
    Assert-Equal $s.StopCount 0 'preview never stops the service'
    Assert-True (Test-Path -LiteralPath (Join-Path $s.AppDir 'ui\islands\chunks\provider-icon-hj4hJZMK.js')) 'preview leaves live chunk untouched'

    # Apply without changing exe or db.
    $liveIndexBefore = Get-TestFileText (Join-Path $s.AppDir 'ui\index.html')
    $r = Invoke-PatchBody (New-PatchBodyConfig -Apply $true -Rollback $false)
    Assert-Equal $r.ok $true ('patch apply ok: ' + [string]$r.error)
    Assert-Equal $r.stage 'done' 'patch apply reaches done'
    Assert-True ($r.listenPidAfter -ne $r.listenPidBefore) 'patch apply restarted gateway pid'
    Assert-Equal $r.panelVersion $s.OldVersion 'panel version unchanged'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'exe not replaced by icon patch'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db')) 'db-v1' 'database not touched by icon patch'
    Assert-Equal $s.StopCount 1 'stopped once for icon patch apply'
    Assert-Equal $s.StartCount 1 'started once for icon patch apply'

    Assert-Equal (Get-UiIconPatchState -UiDir (Join-Path $s.AppDir 'ui')) 'v2' 'live ui is in v2 patch state'
    Assert-True (Test-Path -LiteralPath (Join-Path $s.AppDir ('ui\islands\chunks\' + $r.patch.chunkNewName))) 'live ui has new patched chunk'
    Assert-True (Test-Path -LiteralPath (Join-Path $s.AppDir 'ui\islands\chunks\provider-icon-hj4hJZMK.js')) 'old live hook chunk kept on disk'
    $leftoverDirs = @(Get-ChildItem -LiteralPath $s.AppDir -Directory | Where-Object { $_.Name -like 'ui-icon-*' })
    Assert-Equal $leftoverDirs.Count 0 'no parking directory left in app dir'

    # Backup is invisible to gateway --rollback and restorable by icon patch rollback.
    Assert-Equal @(Get-GatewayBackupDirs -BackupsRoot $s.Backups).Count 0 'icon patch backup not picked by gateway rollback'
    Assert-Equal @(Get-UiIconPatchBackupDirs -BackupsRoot $s.Backups).Count 1 'icon patch backup listed by its own finder'
    Assert-True (Test-Path -LiteralPath (Join-Path $r.backupDir 'ui-old\index.html')) 'original ui moved into ui-icon-patch backup'
    Assert-Equal (Get-TestFileText (Join-Path $r.backupDir 'ui-old\index.html')) $liveIndexBefore 'backup holds the exact original live index.html'

    # Re-applying on an already patched live ui must skip WITHOUT restarting.
    $again = Invoke-PatchBody (New-PatchBodyConfig -Apply $true -Rollback $false)
    Assert-Equal $again.ok $true 'second icon patch apply ok'
    Assert-Equal $again.skipped $true 'second icon patch apply skipped'
    Assert-Equal $s.StopCount 1 'idempotent re-run does not restart the service'
}

function Test-PatchIconsRollbackAndFailureRecovery {
    # 1) Explicit --patch-icons --rollback restores only ui and keeps exe and db.
    Reset-Sandbox
    $s = $script:SelfTest
    $apply = Invoke-PatchBody (New-PatchBodyConfig -Apply $true -Rollback $false)
    Assert-Equal $apply.ok $true 'initial patch applied before rollback test'
    $pre = Invoke-PatchBody (New-PatchBodyConfig -Apply $false -Rollback $true)
    Assert-Equal $pre.ok $true 'rollback preview ok'
    Assert-Equal $pre.dryRun $true 'rollback preview is dry run'
    Assert-Equal $s.StopCount 1 'rollback preview does not stop service'

    $rb = Invoke-PatchBody (New-PatchBodyConfig -Apply $true -Rollback $true)
    Assert-Equal $rb.ok $true ('icon patch rollback ok: ' + [string]$rb.error)
    Assert-Equal $rb.patchPresent $false 'patch no longer present after rollback'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'exe still original after icon patch rollback'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db')) 'db-v1' 'db still original after icon patch rollback'
    Assert-True ((Get-TestFileText (Join-Path $s.AppDir 'ui\index.html')).Contains('consumer-AAA111.js')) 'original consumer reference restored'
    Assert-Equal $rb.panelVersion $s.OldVersion 'version unchanged after rollback'

    # 2) Verification failure during apply moves the original ui back automatically.
    Reset-Sandbox
    $s = $script:SelfTest
    $originalIndex = Get-TestFileText (Join-Path $s.AppDir 'ui\index.html')
    $s.FailAt = 'health'
    $bad = Invoke-PatchBody (New-PatchBodyConfig -Apply $true -Rollback $false)
    Assert-Equal $bad.ok $false 'patch apply fails when health verification fails'
    Assert-Equal $bad.stage 'health' 'failure reported at health stage'
    Assert-Equal $bad.rolledBack $true ('original ui restored on failure: ' + [string]$bad.rollbackError)
    Assert-Equal (Get-TestFileText (Join-Path $s.AppDir 'ui\index.html')) $originalIndex 'original ui content restored byte for byte'
    Assert-True (Test-Path -LiteralPath (Join-Path $s.AppDir 'ui\old-only.js')) 'old ui files back after failure restore'
    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'exe untouched after failure restore'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db')) 'db-v1' 'db untouched after failure restore'
    Assert-Equal $s.ServiceState 'Running' 'service running again after failure restore'
    Assert-True ((Get-ListenPid -Port 1) -gt 0) 'port listening again after failure restore'
    $leftoverDirs = @(Get-ChildItem -LiteralPath $s.AppDir -Directory | Where-Object { $_.Name -like 'ui-icon-*' })
    Assert-Equal $leftoverDirs.Count 0 'no parking directory left after failure restore'
}

function Test-PatchIconsRebuildsLegacyV1FromOfficial {
    Reset-Sandbox
    $s = $script:SelfTest
    # Simulate the broken legacy v1 in-place patch on live ui: old hook chunk deleted (404),
    # consumer chunk edited in place under its old immutable filename.
    $chunksDir = Join-Path $s.AppDir 'ui\islands\chunks'
    $oldHookPath = Join-Path $chunksDir 'provider-icon-hj4hJZMK.js'
    $legacyHookPath = Join-Path $chunksDir 'provider-icon-LEGACY1.js'
    Write-Utf8NoBom -Path $legacyHookPath -Text '/*a2a-icon-patch-v1*/function __a2aIconPick(n){return n}function x(e,n=b[e]||""){const d=null;return w(d,__a2aIconPick(n))}export{x as u};'
    Remove-Item -LiteralPath $oldHookPath -Force
    $consumerPath = Join-Path $chunksDir 'consumer-AAA111.js'
    $origConsumerText = [IO.File]::ReadAllText($consumerPath, [Text.Encoding]::UTF8)
    Write-Utf8NoBom -Path $consumerPath -Text ($origConsumerText.Replace('provider-icon-hj4hJZMK.js', 'provider-icon-LEGACY1.js'))

    # Preview detects v1 legacy rebuild and changes nothing.
    $pre = Invoke-PatchBody (New-PatchBodyConfig -Apply $false -Rollback $false)
    Assert-Equal $pre.ok $true 'legacy v1 preview ok'
    Assert-Equal $pre.legacyRebuild $true 'preview flags legacyRebuild'
    Assert-Equal $pre.patch.status 'rebuild-from-official' 'preview status is rebuild-from-official'
    Assert-True (-not (Test-Path -LiteralPath $oldHookPath)) 'preview did not touch live chunks'
    Assert-Equal $s.StopCount 0 'legacy preview never stops service'

    # Apply rebuilds from official zip ui: original files restored AND v2 closure added.
    $r = Invoke-PatchBody (New-PatchBodyConfig -Apply $true -Rollback $false)
    Assert-Equal $r.ok $true ('legacy v1 rebuild apply ok: ' + [string]$r.error)
    Assert-Equal $r.legacyRebuild $true 'apply reports legacyRebuild'
    Assert-True (Test-Path -LiteralPath $oldHookPath) 'original official hook chunk restored (old cached URLs return 200)'
    Assert-Equal ([IO.File]::ReadAllText($consumerPath, [Text.Encoding]::UTF8)) $origConsumerText 'original consumer bytes restored from official zip'
    Assert-Equal (Get-UiIconPatchState -UiDir (Join-Path $s.AppDir 'ui')) 'v2' 'live ui now carries clean v2 patch state'

    # Entry closure in live ui resolves every reference on disk.
    $idxText = [IO.File]::ReadAllText((Join-Path $s.AppDir 'ui\index.html'), [Text.Encoding]::UTF8)
    $mCons = [regex]::Match($idxText, 'consumer-[A-Za-z0-9]+\.js')
    Assert-True $mCons.Success 'live index references consumer'
    $consPath = Join-Path (Join-Path $s.AppDir 'ui\islands\chunks') $mCons.Value
    Assert-True (Test-Path -LiteralPath $consPath) 'live referenced consumer chunk exists'
    $consText = [IO.File]::ReadAllText($consPath, [Text.Encoding]::UTF8)
    $mHook = [regex]::Match($consText, 'provider-icon-[A-Za-z0-9]+\.js')
    Assert-True $mHook.Success 'live consumer references hook chunk'
    Assert-True (Test-Path -LiteralPath (Join-Path $chunksDir $mHook.Value)) 'live referenced hook chunk exists'

    Assert-Equal (Get-Sha256 -Path (Join-Path $s.AppDir 'agent2api-server.exe')) $s.OldExeSha 'exe untouched by legacy rebuild'
    Assert-Equal (Get-TestFileText (Join-Path $s.DataDir 'agent2api.db')) 'db-v1' 'db untouched by legacy rebuild'

    # v1 marker must be completely gone from live ui (replaced whole ui from clean official base).
    Assert-Equal (Get-UiIconPatchState -UiDir (Join-Path $s.AppDir 'ui')) 'v2' 'no legacy v1 marker remains'
}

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
    'Test-DownloadIgnoresLockedScratchFile',
    'Test-IconPatchUnit',
    'Test-IconPatchIdempotent',
    'Test-IconPatchCycleClosureAndOldPreserved',
    'Test-IconPatchOfficialPartialAndFull',
    'Test-PluginIconPatchUnit',
    'Test-PluginIconPatchIdempotentAndAbsent',
    'Test-PluginIconPatchAnchorMismatch',
    'Test-PrepareIconPatchGuardAndSkip',
    'Test-PatchIconsApplyAndIdempotentSkip',
    'Test-PatchIconsRebuildsLegacyV1FromOfficial',
    'Test-PatchIconsRollbackAndFailureRecovery'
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
