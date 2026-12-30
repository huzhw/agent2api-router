# ----------------------------------------------------------------------------
# Remote helper functions shared by the gateway upgrade phases.
#
# invoke-remote.ps1 dot-sources this text inside the laptop session before it
# runs a phase body, so every function below is available there as if local.
# selftest.ps1 dot-sources it on the main machine and overrides the functions
# that talk to the service control manager, the network and the gateway API.
#
# Keep this file pure ASCII: Windows PowerShell 5.1 parses a BOM-less file with
# the system ANSI code page, and a single non-ASCII byte can corrupt quoting.
# The same rule applies to every .ps1 file in this directory.
# ----------------------------------------------------------------------------

# ==============================================================================
# Service control and port state
# ==============================================================================

# Process id that listens on a local TCP port; 0 when nothing listens.
function Get-ListenPid {
    param([int]$Port)
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $conn) { return 0 }
    return [int]$conn.OwningProcess
}

# Poll until a process listens on the port; 0 when the timeout runs out first.
function Wait-ListenPid {
    param([int]$Port, [int]$TimeoutSec)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $found = 0
    while ((Get-Date) -lt $deadline) {
        $found = Get-ListenPid -Port $Port
        if ($found -gt 0) { return $found }
        Start-Sleep -Seconds 2
    }
    return 0
}

# Block until the service reaches the state; throw a readable message on timeout.
function Wait-ServiceState {
    param([string]$Service, [string]$State, [int]$TimeoutSec)
    $svc = Get-Service -Name $Service -ErrorAction Stop
    try {
        $svc.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]$State, [TimeSpan]::FromSeconds($TimeoutSec))
    } catch {
        throw ('service ' + $Service + ' did not reach state ' + $State + ' within ' + [string]$TimeoutSec + 's')
    }
    $svc.Refresh()
}

# Free space in GB on the drive that holds the given path.
function Get-FreeGB {
    param([string]$Path)
    $root = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Path)).TrimEnd([char]92).TrimEnd([char]58)
    $drive = Get-PSDrive -Name $root
    return [Math]::Round($drive.Free / 1GB, 1)
}

# ==============================================================================
# Files
# ==============================================================================

# Lower-case hex SHA-256 of a file.
function Get-Sha256 {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLower()
}

# Write UTF-8 without BOM (PowerShell 5.1 Out-File and Set-Content default to UTF-16).
function Write-Utf8NoBom {
    param([string]$Path, [string]$Text)
    $encoding = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false
    [IO.File]::WriteAllText($Path, $Text, $encoding)
}

# Resolve a path and refuse it when it is not located under Root. Used before
# every recursive delete so a wrong parameter can never erase something else.
function Assert-UnderRoot {
    param([string]$Path, [string]$Root)
    $full = [IO.Path]::GetFullPath($Path)
    $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd([char]92)
    $prefix = $rootFull + [char]92
    if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw ('refuse to touch ' + $full + ': not under ' + $rootFull)
    }
    return $full
}

# Copy one file, retrying a few times: the Router opens the gateway database
# read-only for short moments and the copy can lose the race.
function Copy-WithRetry {
    param([string]$Source, [string]$Destination, [int]$Attempts = 5)
    for ($i = 1; $i -le $Attempts; $i++) {
        try {
            Copy-Item -LiteralPath $Source -Destination $Destination -Force -ErrorAction Stop
            return
        } catch {
            if ($i -eq $Attempts) { throw }
            Start-Sleep -Seconds 2
        }
    }
}

# Delete one file with the same retry as Copy-WithRetry.
function Remove-WithRetry {
    param([string]$Path, [int]$Attempts = 5)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    for ($i = 1; $i -le $Attempts; $i++) {
        try {
            Remove-Item -LiteralPath $Path -Force -ErrorAction Stop
            return
        } catch {
            if ($i -eq $Attempts) { throw }
            Start-Sleep -Seconds 2
        }
    }
}

# Download a URL into a file through a .part file. When the direct download
# fails, retry once through the ghproxy mirror; the caller verifies the hash.
#
# The mirror only applies to GitHub URLs: prefixing a CDN URL with the mirror
# host would produce a nonsense address, so those fail fast instead.
#
# The scratch file name carries a unique suffix. A .part file left behind by an
# interrupted download can stay locked for a long time (the handle survives the
# death of the writer), and reusing that exact name would make every later run
# fail before it even starts downloading.
function Save-RemoteFile {
    param([string]$Url, [string]$OutFile, [int]$TimeoutSec = 600)
    $dir = Split-Path -Parent $OutFile
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    $part = $OutFile + '.part-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    try {
        try {
            Invoke-WebRequest -Uri $Url -OutFile $part -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
        } catch {
            $directError = [string]$_.Exception.Message
            if ($Url -notmatch '^https://github\.com/') {
                throw ('download failed (no mirror applies to this host): ' + $directError)
            }
            $mirror = 'https://ghproxy.net/' + $Url
            try {
                Invoke-WebRequest -Uri $mirror -OutFile $part -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
            } catch {
                throw ('download failed. direct: ' + $directError + ' | mirror: ' + [string]$_.Exception.Message)
            }
        }
        Move-Item -LiteralPath $part -Destination $OutFile -Force
    } finally {
        # Best effort cleanup: a scratch file that cannot be removed must not
        # turn a successful download into a failure.
        try {
            Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
        } catch { }
    }
}

# ==============================================================================
# Release metadata
# ==============================================================================

# The upstream CDN feed lists every published release with its assets.
#
# It is the fast path: the asset URLs point at the CDN (measured ~700 KB/s from
# the laptop) while the GitHub release download path runs at ~10 KB/s there,
# which makes a 30 MB package take the better part of an hour.
#
# The feed mirrors the GitHub release API shape (tag_name / prerelease /
# published_at / assets[].browser_download_url / assets[].digest), so the
# returned object is interchangeable with the GitHub one.
#
# Returns $null when the CDN cannot answer (unreachable, malformed feed, tag
# or asset missing) so the caller can fall back to GitHub. Never throws.
function Get-CdnReleaseInfo {
    param([string]$AssetName, [string]$WantVersion = '')
    try {
        $feedUrl = 'https://cdn.agent2api.dev/agent2api/feeds/updates/releases.json'
        $feed = Invoke-RestMethod -Uri $feedUrl -TimeoutSec 30 -ErrorAction Stop
        if ($null -eq $feed) { return $null }
        $releases = @($feed.releases)
        if ($releases.Count -eq 0) { return $null }

        $release = $null
        if ($WantVersion -ne '') {
            $wantTag = 'v' + $WantVersion.TrimStart('v')
            foreach ($candidate in $releases) {
                if ([string]$candidate.tag_name -eq $wantTag) { $release = $candidate; break }
            }
            if ($null -eq $release) { return $null }
        } else {
            # The feed is ordered newest first; take the first published stable
            # release (draft and prerelease are skipped, like the GitHub
            # "latest" endpoint does).
            foreach ($candidate in $releases) {
                if ([bool]$candidate.draft) { continue }
                if ([bool]$candidate.prerelease) { continue }
                $release = $candidate
                break
            }
            if ($null -eq $release) { return $null }
        }

        $zipAsset = $null
        foreach ($asset in @($release.assets)) {
            if ([string]$asset.name -eq $AssetName) { $zipAsset = $asset }
        }
        if ($null -eq $zipAsset) { return $null }

        $zipUrl = [string]$zipAsset.browser_download_url
        if ($zipUrl -eq '') { return $null }

        # The feed carries the sha256 of the asset itself. Only a well formed
        # digest is accepted; anything else falls back to GitHub, which
        # downloads the published .sha256 sidecar instead.
        $expected = ''
        $digest = [string]$zipAsset.digest
        if ($digest -match '^sha256:([0-9a-fA-F]{64})$') {
            $expected = $Matches[1].ToLower()
        }
        if ($expected -eq '') { return $null }

        $tag = [string]$release.tag_name
        return [PSCustomObject]@{
            tag         = $tag
            version     = $tag.TrimStart('v')
            prerelease  = [bool]$release.prerelease
            publishedAt = [string]$release.published_at
            zipUrl      = $zipUrl
            zipSize     = [long]$zipAsset.size
            shaUrl      = ''
            expectedSha = $expected
        }
    } catch {
        return $null
    }
}

# Latest stable release of the upstream repository (or one explicit tag) with
# the Windows server asset and its published checksum. Throws when GitHub or
# the checksum asset cannot be reached.
#
# The CDN feed is consulted first because it is far faster to download from;
# the GitHub API stays the fallback for anything the CDN cannot answer.
function Get-ReleaseInfo {
    param([string]$Repo, [string]$AssetName, [string]$WantVersion = '')
    $cdn = Get-CdnReleaseInfo -AssetName $AssetName -WantVersion $WantVersion
    if ($null -ne $cdn) { return $cdn }
    return Get-GitHubReleaseInfo -Repo $Repo -AssetName $AssetName -WantVersion $WantVersion
}

# GitHub release metadata: the original lookup, kept as the fallback path.
function Get-GitHubReleaseInfo {
    param([string]$Repo, [string]$AssetName, [string]$WantVersion = '')
    $headers = @{ 'User-Agent' = 'agent2api-router-gateway-upgrade'; 'Accept' = 'application/vnd.github+json' }
    $api = 'https://api.github.com/repos/' + $Repo + '/releases/latest'
    if ($WantVersion -ne '') {
        $api = 'https://api.github.com/repos/' + $Repo + '/releases/tags/v' + $WantVersion
    }
    $release = Invoke-RestMethod -Uri $api -Headers $headers -TimeoutSec 30 -ErrorAction Stop
    $zipAsset = $null
    $shaAsset = $null
    # PowerShell variable names are case-insensitive: never name a local like a
    # parameter with different case ($assetName would overwrite $AssetName).
    foreach ($asset in @($release.assets)) {
        $candidateName = [string]$asset.name
        if ($candidateName -eq $AssetName) { $zipAsset = $asset }
        if ($candidateName -eq ($AssetName + '.sha256')) { $shaAsset = $asset }
    }
    $tag = [string]$release.tag_name
    if ($null -eq $zipAsset) { throw ('release ' + $tag + ' has no asset named ' + $AssetName) }
    if ($null -eq $shaAsset) { throw ('release ' + $tag + ' has no checksum asset') }
    $tmpSha = Join-Path ([IO.Path]::GetTempPath()) ('a2a-' + [guid]::NewGuid().ToString('N') + '.sha256')
    $shaText = ''
    try {
        Save-RemoteFile -Url ([string]$shaAsset.browser_download_url) -OutFile $tmpSha -TimeoutSec 120
        $shaText = [string](Get-Content -LiteralPath $tmpSha -Raw)
    } finally {
        Remove-WithRetry -Path $tmpSha -Attempts 1
    }
    $expected = ([string]($shaText -split '\s+')[0]).ToLower()
    if ($expected -notmatch '^[0-9a-f]{64}$') {
        throw ('checksum asset has unexpected content: ' + $shaText)
    }
    return [PSCustomObject]@{
        tag         = $tag
        version     = $tag.TrimStart('v')
        prerelease  = [bool]$release.prerelease
        publishedAt = [string]$release.published_at
        zipUrl      = [string]$zipAsset.browser_download_url
        zipSize     = [long]$zipAsset.size
        shaUrl      = [string]$shaAsset.browser_download_url
        expectedSha = $expected
    }
}

# ==============================================================================
# Gateway HTTP API (always called on 127.0.0.1 from inside the laptop)
# ==============================================================================

# Gateway key from the Router credential file: one "NAME: value" line per key.
function Read-GatewayKey {
    param([string]$KeyFile, [string]$KeyName)
    if (-not (Test-Path -LiteralPath $KeyFile)) { return '' }
    $text = Get-Content -LiteralPath $KeyFile -Raw
    $pattern = '^\s*' + [regex]::Escape($KeyName) + '\s*:\s*(.+?)\s*$'
    foreach ($line in ($text -split '\r?\n')) {
        $hit = [regex]::Match($line, $pattern)
        if ($hit.Success) {
            $value = $hit.Groups[1].Value.Trim()
            $value = $value.Trim([char]34)
            $value = $value.Trim([char]39)
            return $value
        }
    }
    return ''
}

# GET one gateway management path. An empty key sends no Authorization header.
function Invoke-GatewayApi {
    param([int]$Port, [string]$Key, [string]$Path, [int]$TimeoutSec = 15)
    $headers = @{}
    if ($Key -ne '') { $headers['Authorization'] = 'Bearer ' + $Key }
    $uri = 'http://127.0.0.1:' + [string]$Port + $Path
    return Invoke-RestMethod -Uri $uri -Headers $headers -TimeoutSec $TimeoutSec -ErrorAction Stop
}

# Version reported by the gateway itself (/api/panel/status is a public route).
function Get-PanelVersion {
    param([int]$Port)
    $resp = Invoke-GatewayApi -Port $Port -Key '' -Path '/api/panel/status'
    return [string]$resp.data.version
}

# True when /health answers status=ok. Never throws.
function Get-HealthOk {
    param([int]$Port)
    try {
        $resp = Invoke-GatewayApi -Port $Port -Key '' -Path '/health' -TimeoutSec 5
        return ([string]$resp.status -eq 'ok')
    } catch {
        return $false
    }
}

# Poll /health until it is ok; false when the timeout runs out first.
function Wait-HealthOk {
    param([int]$Port, [int]$TimeoutSec)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (Get-HealthOk -Port $Port) { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}

# Number of accounts the gateway lists (/api/accounts).
function Get-AccountCount {
    param([int]$Port, [string]$Key)
    $resp = Invoke-GatewayApi -Port $Port -Key $Key -Path '/api/accounts' -TimeoutSec 30
    if ($null -eq $resp.data) { return 0 }
    if ($null -eq $resp.data.accounts) { return 0 }
    return @($resp.data.accounts).Count
}

# Plugin startup state: ready only when the host reports ready, booting is
# over and every pack reached phase "ready".
function Get-PluginState {
    param([int]$Port, [string]$Key)
    $resp = Invoke-GatewayApi -Port $Port -Key $Key -Path '/api/plugins' -TimeoutSec 30
    $data = $resp.data
    $pending = @()
    $packs = @()
    $packCount = 0
    if ($null -ne $data.startup) {
        foreach ($pack in @($data.startup.packs)) {
            if ($null -eq $pack) { continue }
            $packCount = $packCount + 1
            if ([string]$pack.startup.phase -ne 'ready') { $pending += [string]$pack.id }
        }
    }
    foreach ($pack in @($data.packs)) {
        if ($null -eq $pack) { continue }
        $packs += ([string]$pack.id + '@' + [string]$pack.version)
    }
    $hostReady = $false
    if ($null -ne $data.host) { $hostReady = [bool]$data.host.ready }
    $booting = $true
    if ($null -ne $data.startup) { $booting = [bool]$data.startup.booting }
    $ready = ($hostReady -and (-not $booting) -and ($pending.Count -eq 0))
    return @{
        ready     = $ready
        hostReady = $hostReady
        booting   = $booting
        pending   = $pending
        packCount = $packCount
        packs     = $packs
    }
}

# Poll the plugin state until ready; returns the last observed state on timeout.
function Wait-PluginsReady {
    param([int]$Port, [string]$Key, [int]$TimeoutSec)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $state = @{ ready = $false; hostReady = $false; booting = $true; pending = @(); packCount = 0; packs = @() }
    while ((Get-Date) -lt $deadline) {
        try {
            $state = Get-PluginState -Port $Port -Key $Key
        } catch {
            $state = @{ ready = $false; hostReady = $false; booting = $true; pending = @(); packCount = 0; packs = @() }
        }
        if ($state.ready) { return $state }
        Start-Sleep -Seconds 3
    }
    return $state
}

# True when the Router answers ok on /healthz. Never throws.
function Get-RouterHealthOk {
    param([int]$Port)
    try {
        $resp = Invoke-RestMethod -Uri ('http://127.0.0.1:' + [string]$Port + '/healthz') -TimeoutSec 5 -ErrorAction Stop
        return [bool]$resp.ok
    } catch {
        return $false
    }
}

# ==============================================================================
# Backup layout
# ==============================================================================

# Gateway backup directories under the backup root, newest first.
function Get-GatewayBackupDirs {
    param([string]$BackupsRoot)
    if (-not (Test-Path -LiteralPath $BackupsRoot)) { return @() }
    return @(Get-ChildItem -LiteralPath $BackupsRoot -Directory |
        Where-Object { $_.Name -like 'gateway-*' } |
        Sort-Object CreationTime -Descending)
}

# manifest.json of a backup; $null when absent or unreadable.
function Read-BackupManifest {
    param([string]$BackupDir)
    $manifestPath = Join-Path $BackupDir 'manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) { return $null }
    try {
        return (Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json)
    } catch {
        return $null
    }
}

# Version a backup was taken from: the manifest value, else the directory name
# (gateway-<version>-<stamp>[-<n>]). Empty when neither tells.
function Get-BackupFromVersion {
    param([string]$BackupDir, $Manifest)
    if ($null -ne $Manifest) {
        $from = [string]$Manifest.fromVersion
        if ($from -ne '') { return $from }
    }
    $hit = [regex]::Match((Split-Path -Leaf $BackupDir), '^gateway-(.+?)-\d{8}-\d{6}(-\d+)?$')
    if ($hit.Success) { return $hit.Groups[1].Value }
    return ''
}

# Restore program files (and with WithDb also the database) from a backup
# directory, then start the service again. The service is stopped here when it
# is still running: exe and ui cannot be swapped under a live gateway.
function Restore-GatewayBackup {
    param(
        [string]$Service,
        [int]$Port,
        [string]$AppDir,
        [string]$DataDir,
        [string]$BackupDir,
        [bool]$WithDb
    )
    $status = [string](Get-Service -Name $Service -ErrorAction Stop).Status
    if ($status -eq 'Running') {
        Stop-Service -Name $Service -ErrorAction Stop
        $status = 'Stopped'
    }
    if ($status -ne 'Stopped') {
        Wait-ServiceState -Service $Service -State 'Stopped' -TimeoutSec 90
    }
    # The port must be free before files are swapped: a surviving process keeps its files locked.
    $deadline = (Get-Date).AddSeconds(30)
    while (((Get-Date) -lt $deadline) -and ((Get-ListenPid -Port $Port) -gt 0)) { Start-Sleep -Seconds 1 }
    if ((Get-ListenPid -Port $Port) -gt 0) { throw 'gateway port is still listening; cannot restore files' }

    $exeBackup = Join-Path $BackupDir 'agent2api-server.exe'
    if (-not (Test-Path -LiteralPath $exeBackup)) { throw ('backup has no exe: ' + $exeBackup) }
    $liveExe = Join-Path $AppDir 'agent2api-server.exe'
    Copy-WithRetry -Source $exeBackup -Destination $liveExe

    $uiBackup = Join-Path $BackupDir 'ui-old'
    if (-not (Test-Path -LiteralPath (Join-Path $uiBackup 'index.html'))) {
        $uiBackup = Join-Path $BackupDir 'ui'
    }
    if (-not (Test-Path -LiteralPath (Join-Path $uiBackup 'index.html'))) {
        throw ('backup has no ui: ' + $BackupDir)
    }
    $liveUi = Assert-UnderRoot -Path (Join-Path $AppDir 'ui') -Root $AppDir
    if (Test-Path -LiteralPath $liveUi) { Remove-Item -LiteralPath $liveUi -Recurse -Force }
    Copy-Item -LiteralPath $uiBackup -Destination $liveUi -Recurse -Force

    $dbRestored = $false
    if ($WithDb) {
        $dbBackup = Join-Path $BackupDir 'db'
        if (Test-Path -LiteralPath (Join-Path $dbBackup 'agent2api.db')) {
            foreach ($name in @('agent2api.db', 'agent2api.db-wal', 'agent2api.db-shm')) {
                $source = Join-Path $dbBackup $name
                $target = Join-Path $DataDir $name
                if (Test-Path -LiteralPath $source) {
                    Copy-WithRetry -Source $source -Destination $target
                } else {
                    # A write-ahead log left by the newer version must not be replayed onto the restored main file.
                    Remove-WithRetry -Path $target
                }
            }
            $dbRestored = $true
        }
    }

    Start-Service -Name $Service -ErrorAction Stop
    Wait-ServiceState -Service $Service -State 'Running' -TimeoutSec 120
    $listenPid = Wait-ListenPid -Port $Port -TimeoutSec 90
    $healthOk = Wait-HealthOk -Port $Port -TimeoutSec 90
    $version = ''
    try { $version = Get-PanelVersion -Port $Port } catch { $version = '' }
    return [PSCustomObject]@{
        dbRestored = $dbRestored
        listenPid  = $listenPid
        healthOk   = $healthOk
        version    = $version
        exeSha     = (Get-Sha256 -Path $liveExe)
    }
}

# Extract a zip archive using .NET System.IO.Compression.ZipFile instead of the
# Expand-Archive cmdlet: on laptop WinRM sessions Microsoft.PowerShell.Archive
# sometimes fails module auto-loading. Uses pure .NET assembly load, reliable
# in PowerShell 5.1 remote runspaces.
function Expand-ZipArchiveSafe {
    param([string]$ZipPath, [string]$DestDir)
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop
    if (Test-Path -LiteralPath $DestDir) {
        $resolved = Assert-UnderRoot -Path $DestDir -Root (Split-Path -Parent $DestDir)
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
    [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $DestDir)
}
