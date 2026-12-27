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

# ----------------------------------------------------------------------------
# Provider icon fallback patch (ui only).
#
# Before touching a file it checks, item by item, what the upstream build
# already provides (BUILTIN_PROVIDER_ICONS keys, native -plugin handling,
# native custom preset fallback, native kimi fallback). Items already shipped
# by upstream are skipped; when all items exist upstream it changes nothing.
# At runtime the wrapper returns upstream's own non-empty fallback unchanged
# and only computes a fallback when upstream produced an empty string.
# Every anchor must match exactly once, otherwise it throws BEFORE any file
# is written. Pure ASCII for Windows PowerShell 5.1.
# ----------------------------------------------------------------------------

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

function Get-UiIconSha8 {
    param([string]$Text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
        $hash = $sha.ComputeHash($bytes)
        $hex = ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
        return $hex.Substring(0, 8)
    } finally {
        $sha.Dispose()
    }
}

# Find the single provider-icon chunk (the hook chunk, not provider-icons).
function Get-UiIconChunkFile {
    param([string]$UiDir)
    $chunksDir = Join-Path $UiDir 'islands\chunks'
    if (-not (Test-Path -LiteralPath $chunksDir)) {
        throw ('icon patch check failed: chunks directory missing: ' + $chunksDir)
    }
    $files = @(Get-ChildItem -LiteralPath $chunksDir -File | Where-Object {
        ($_.Name -like 'provider-icon-*.js') -and ($_.Name -notlike 'provider-icons-*')
    })
    if ($files.Count -ne 1) {
        throw ('icon patch check failed: expected exactly 1 provider-icon-*.js chunk, found ' + [string]$files.Count)
    }
    return $files[0]
}

# Official-fix detector for one builtin alias key: is the key already in the upstream icon table?
function Test-UiIconTableHasKey {
    param([string]$IconTableText, [string]$Key)
    if ($IconTableText -eq '') { return $false }
    $pattern = "[,{]\s*[`"']?" + $Key + "[`"']?\s*:"
    return [regex]::IsMatch($IconTableText, $pattern)
}

# Build the self-contained JS helper injected at the end of the provider-icon chunk.
# Only branches for items in $AppliedItems are emitted; skipped upstream items
# never appear in the injected code. Plain if/else, no ternary, no || defaults.
function Build-UiIconHelperJs {
    param([string[]]$AppliedItems)
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('/*a2a-icon-patch-v2*/')
    $lines.Add('function __a2aIconPick(n, p, t) {')
    $lines.Add('  if (typeof n === "string") {')
    $lines.Add('    if (n !== "") return n;')
    $lines.Add('  }')
    $lines.Add('  return __a2aIconFb(p, t);')
    $lines.Add('}')
    $lines.Add('function __a2aIconFb(p, t) {')
    $lines.Add('  if (typeof p !== "string") return "";')
    $lines.Add('  if (p === "") return "";')
    if ($AppliedItems -contains 'alias-trae-cn') {
        $lines.Add('  if (p === "trae-cn") return "assets/providers/trae.png";')
    }
    if ($AppliedItems -contains 'alias-trae-global') {
        $lines.Add('  if (p === "trae-global") return "assets/providers/trae.png";')
    }
    if ($AppliedItems -contains 'alias-opencode-go') {
        $lines.Add('  if (p === "opencode-go") return "assets/providers/opencode-go.png";')
    }
    if ($AppliedItems -contains 'plugin-suffix') {
        $lines.Add('  var rest = p;')
        $lines.Add('  while (rest.length > 7) {')
        $lines.Add('    if (rest.lastIndexOf("-plugin") !== rest.length - 7) break;')
        $lines.Add('    rest = rest.slice(0, rest.length - 7);')
        $lines.Add('    if (t) {')
        $lines.Add('      if (typeof t[rest] === "string" && t[rest] !== "") return t[rest];')
        $lines.Add('    }')
        $lines.Add('  }')
    }
    $needCustom = ($AppliedItems -contains 'custom-preset') -or ($AppliedItems -contains 'kimi')
    if ($needCustom) {
        $lines.Add('  return __a2aCustomIconFb(p);')
    }
    $lines.Add('  return "";')
    $lines.Add('}')
    if ($needCustom) {
        if ($AppliedItems -contains 'custom-preset') {
            $lines.Add('function __a2aNormBase(u) {')
            $lines.Add('  var s = u.replace(/^\s+|\s+$/g, "");')
            $lines.Add('  while (s.length > 0 && s.charAt(s.length - 1) === "/") { s = s.slice(0, s.length - 1); }')
            $lines.Add('  return s;')
            $lines.Add('}')
        }
        $lines.Add('function __a2aCustomIconFb(p) {')
        $lines.Add('  if (typeof window === "undefined") return "";')
        $lines.Add('  var wp = window.wbProviders;')
        $lines.Add('  if (!wp || typeof wp.customList !== "function") return "";')
        $lines.Add('  var list = wp.customList();')
        $lines.Add('  if (!Array.isArray(list)) return "";')
        $lines.Add('  var rec = null;')
        $lines.Add('  for (var i = 0; i < list.length; i++) {')
        $lines.Add('    if (list[i] && list[i].id === p) { rec = list[i]; break; }')
        $lines.Add('  }')
        $lines.Add('  if (!rec) return "";')
        if ($AppliedItems -contains 'custom-preset') {
            $lines.Add('  var presets = window.wbPresetProviders;')
            $lines.Add('  if (typeof rec.presetKey === "string" && rec.presetKey !== "") {')
            $lines.Add('    if (presets && typeof presets.iconOf === "function") {')
            $lines.Add('      var ik = presets.iconOf(rec.presetKey);')
            $lines.Add('      if (typeof ik === "string" && ik !== "") return ik;')
            $lines.Add('    }')
            $lines.Add('  }')
            $lines.Add('  if (typeof rec.baseUrl === "string" && rec.baseUrl !== "") {')
            $lines.Add('    if (presets && Array.isArray(presets.list) && typeof presets.iconOf === "function") {')
            $lines.Add('      var target = __a2aNormBase(rec.baseUrl);')
            $lines.Add('      for (var j = 0; j < presets.list.length; j++) {')
            $lines.Add('        var pr = presets.list[j];')
            $lines.Add('        if (!pr || typeof pr.baseUrl !== "string") continue;')
            $lines.Add('        if (__a2aNormBase(pr.baseUrl) !== target) continue;')
            $lines.Add('        var iu = presets.iconOf(pr.key);')
            $lines.Add('        if (typeof iu === "string" && iu !== "") return iu;')
            $lines.Add('      }')
            $lines.Add('    }')
            $lines.Add('  }')
        }
        if ($AppliedItems -contains 'kimi') {
            $lines.Add('  if (typeof rec.baseUrl === "string") {')
            $lines.Add('    if (/^https?:\/\/([^/?#]+\.)?kimi\.com([/:?#]|$)/i.test(rec.baseUrl)) return "assets/agents/kimi-code.png";')
            $lines.Add('  }')
        }
        $lines.Add('  return "";')
        $lines.Add('}')
    }
    return ($lines -join "`n")
}

# Inspect a ui directory and optionally apply the icon fallback patch in place.
# Returns a summary object; throws before writing any file when checks fail.
# State of provider icon patch markers in a ui directory:
# 'none' (clean official), 'v1' (legacy in-place edit patch), 'v2' (closure rename patch),
# 'mixed' (more than one patch family present - caller must rebuild from official ui).
function Get-UiIconPatchState {
    param([string]$UiDir)
    $chunksDir = Join-Path $UiDir 'islands\chunks'
    if (-not (Test-Path -LiteralPath $chunksDir)) { return 'none' }
    $files = @(Get-ChildItem -LiteralPath $chunksDir -File | Where-Object {
        ($_.Name -like 'provider-icon-*.js') -and ($_.Name -notlike 'provider-icons-*')
    })
    $hasV1 = $false
    $hasV2 = $false
    foreach ($f in $files) {
        $t = [IO.File]::ReadAllText($f.FullName, [Text.Encoding]::UTF8)
        if ($t.Contains('a2a-icon-patch-v2')) { $hasV2 = $true }
        elseif ($t.Contains('a2a-icon-patch-v1')) { $hasV1 = $true }
    }
    if ($hasV1 -and $hasV2) { return 'mixed' }
    if ($hasV2) { return 'v2' }
    if ($hasV1) { return 'v1' }
    return 'none'
}

# Apply the provider icon fallback patch on a CLEAN official ui directory.
#
# Content-addressed closure rename, never in-place edit of hashed chunks:
# - islands/chunks/*.js are served with `Cache-Control: immutable`. Existing
#   files there are NEVER modified in place and NEVER deleted (so browsers
#   holding older cached chunks keep getting HTTP 200 for their imports).
# - We collect the reverse-reference closure of the patched provider-icon chunk
#   FIRST, assign every changed chunk in that closure a brand-new unique name,
#   then rewrite references in ONE regex pass. New names are disjoint from all
#   old names, so a single pass is exact (even with circular imports).
# - Non-chunks files (ui.js, *.html, etc. - served with no-cache) keep their
#   filenames and are updated in place only when their text references changed.
# - Post-write closure verification ensures every chunk reference resolves on disk.
function Invoke-UiIconPatch {
    param([string]$UiDir, [bool]$DryRun = $false)

    if (-not (Test-Path -LiteralPath (Join-Path $UiDir 'index.html'))) {
        throw ('icon patch check failed: index.html not found under ' + $UiDir)
    }
    $chunksDir = Join-Path $UiDir 'islands\chunks'
    $patchState = Get-UiIconPatchState -UiDir $UiDir

    if ($patchState -eq 'v2') {
        $v2Files = @(Get-ChildItem -LiteralPath $chunksDir -File | Where-Object {
            ($_.Name -like 'provider-icon-*.js') -and ($_.Name -notlike 'provider-icons-*') -and ([IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8).Contains('a2a-icon-patch-v2'))
        })
        $v2Name = [string]$v2Files[0].Name
        return [PSCustomObject]@{
            ok                   = $true
            status               = 'already-patched'
            plannedChange        = $false
            written              = $false
            alreadyPatched       = $true
            officialComplete     = $false
            appliedItems         = @()
            skippedOfficialItems = @()
            chunkOldName         = $v2Name
            chunkNewName         = $v2Name
            renamedChunks        = @()
            updatedRefFiles      = @()
            updatedRefCount      = 0
        }
    }
    if ($patchState -ne 'none') {
        throw ('icon patch check failed: ui contains legacy/mixed icon patch state (' + $patchState + '); rebuild from clean official ui instead')
    }

    $chunkFile = Get-UiIconChunkFile -UiDir $UiDir
    $oldName = [string]$chunkFile.Name
    $text = [IO.File]::ReadAllText($chunkFile.FullName, [Text.Encoding]::UTF8)

    # Official-fix inspection (item by item).
    $iconTableText = ''
    $tableFiles = @(Get-ChildItem -LiteralPath $chunksDir -File | Where-Object { $_.Name -like 'provider-icons-*.js' })
    if ($tableFiles.Count -eq 1) {
        $iconTableText = [IO.File]::ReadAllText($tableFiles[0].FullName, [Text.Encoding]::UTF8)
    }

    $skippedOfficial = New-Object System.Collections.Generic.List[string]
    $applied = New-Object System.Collections.Generic.List[string]
    $aliasKeys = @(
        @{ id = 'alias-trae-cn'; key = 'trae-cn' },
        @{ id = 'alias-trae-global'; key = 'trae-global' },
        @{ id = 'alias-opencode-go'; key = 'opencode-go' }
    )
    foreach ($item in $aliasKeys) {
        if (Test-UiIconTableHasKey -IconTableText $iconTableText -Key ([string]$item.key)) {
            $skippedOfficial.Add([string]$item.id)
        } else {
            $applied.Add([string]$item.id)
        }
    }

    if ($text.Contains('"-plugin"') -or $text.Contains("'-plugin'")) {
        $skippedOfficial.Add('plugin-suffix')
    } else {
        $applied.Add('plugin-suffix')
    }

    if ($text.Contains('wbPresetProviders') -or $text.Contains('presetKey') -or $text.Contains('customList')) {
        $skippedOfficial.Add('custom-preset')
    } else {
        $applied.Add('custom-preset')
    }

    if ($text.Contains('kimi-code') -or $text.Contains('api.kimi.com')) {
        $skippedOfficial.Add('kimi')
    } else {
        $applied.Add('kimi')
    }

    if ($applied.Count -eq 0) {
        return [PSCustomObject]@{
            ok                   = $true
            status               = 'official-already-complete'
            plannedChange        = $false
            written              = $false
            alreadyPatched       = $false
            officialComplete     = $true
            appliedItems         = @()
            skippedOfficialItems = @($skippedOfficial)
            chunkOldName         = $oldName
            chunkNewName         = $oldName
            renamedChunks        = @()
            updatedRefFiles      = @()
            updatedRefCount      = 0
        }
    }

    # Anchor 1: useProviderIcon signature `function fn(p, fb = table[p]||"")`.
    $sigPattern = 'function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\[\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\]\s*\|\|\s*""\s*\)'
    $sigMatches = [regex]::Matches($text, $sigPattern)
    if ($sigMatches.Count -ne 1) {
        throw ('icon patch check failed: useProviderIcon signature anchor matched ' + [string]$sigMatches.Count + ' times (expected 1); upstream shape changed, upgrade with -NoIconPatch or update the patch')
    }
    $sig = $sigMatches[0]
    $providerParam = $sig.Groups[2].Value
    $fallbackParam = $sig.Groups[3].Value
    $tableVar = $sig.Groups[4].Value
    $indexParam = $sig.Groups[5].Value
    if ($providerParam -ne $indexParam) {
        throw 'icon patch check failed: signature table index does not equal provider parameter; refusing to patch'
    }
    if ($text.Contains('__a2aIconPick')) {
        throw 'icon patch check failed: identifier __a2aIconPick already exists without patch marker; refusing to patch'
    }

    # Anchor 2: final `return hook(icon, fallback)` so upstream's own result always wins.
    $retPattern = 'return\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*' + [regex]::Escape($fallbackParam) + '\s*\)'
    $retMatches = [regex]::Matches($text, $retPattern)
    if ($retMatches.Count -ne 1) {
        throw ('icon patch check failed: useProviderIcon return hook(icon, fallback) anchor matched ' + [string]$retMatches.Count + ' times (expected 1)')
    }
    $retMatch = $retMatches[0]
    $hookVar = $retMatch.Groups[1].Value
    $iconVar = $retMatch.Groups[2].Value

    $appliedArr = @($applied)
    $skippedArr = @($skippedOfficial)
    $helperJs = (Build-UiIconHelperJs -AppliedItems $appliedArr).Replace("`r`n", "`n")
    $replacementRet = 'return ' + $hookVar + '(' + $iconVar + ', __a2aIconPick(' + $fallbackParam + ', ' + $providerParam + ', ' + $tableVar + '))'
    $newHookText = $text.Replace($retMatch.Value, $replacementRet) + "`n" + $helperJs + "`n"

    # Preload all candidate code files (.js and .html) once.
    $codeFiles = @(Get-ChildItem -LiteralPath $UiDir -Recurse -File | Where-Object {
        $_.Extension -eq '.js' -or $_.Extension -eq '.html'
    } | ForEach-Object {
        [PSCustomObject]@{
            FullName  = [string]$_.FullName
            Name      = [string]$_.Name
            BaseName  = [string]$_.BaseName
            IsChunk   = ($_.DirectoryName -eq $chunksDir -and $_.Extension -eq '.js')
            Text      = [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8)
        }
    })

    # Reserved name set: every existing chunk file name so new names never collide.
    $reserved = New-Object System.Collections.Generic.HashSet[string]
    foreach ($cf in $codeFiles) { $null = $reserved.Add($cf.Name) }

    $renameMap = New-Object 'System.Collections.Generic.Dictionary[string,string]'
    $pendingOldNames = New-Object System.Collections.Generic.List[string]

    # Assign a brand-new name for the patched target chunk.
    $hookBase = [string]$chunkFile.BaseName
    $hookDash = $hookBase.LastIndexOf('-')
    if ($hookDash -le 0) { throw ('icon patch check failed: unexpected chunk base name format: ' + $hookBase) }
    $hookPrefix = $hookBase.Substring(0, $hookDash + 1)
    $counter = 0
    $hookNewName = ''
    while ($true) {
        $candidate = $hookPrefix + (Get-UiIconSha8 -Text ($newHookText + '|hook|' + [string]$counter)) + '.js'
        if (-not $reserved.Contains($candidate)) { $hookNewName = $candidate; break }
        $counter = $counter + 1
    }
    $null = $reserved.Add($hookNewName)
    $renameMap[$oldName] = $hookNewName
    $pendingOldNames.Add($oldName)

    # Reverse-reference closure: find every hashed chunk that (transitively)
    # references a renamed chunk and give it its own brand-new name up front.
    $qIdx = 0
    while ($qIdx -lt $pendingOldNames.Count) {
        $curOld = $pendingOldNames[$qIdx]
        $qIdx = $qIdx + 1
        foreach ($cf in $codeFiles) {
            if (-not $cf.IsChunk) { continue }
            if ($cf.Name -eq $oldName) { continue }
            if ($renameMap.ContainsKey($cf.Name)) { continue }
            if ($cf.Text.Contains($curOld)) {
                $base = [string]$cf.BaseName
                $dash = $base.LastIndexOf('-')
                $prefix = $base
                if ($dash -gt 0) { $prefix = $base.Substring(0, $dash + 1) }
                $c2 = 0
                $assigned = ''
                while ($true) {
                    $cand = $prefix + (Get-UiIconSha8 -Text ('chunk-ref|' + $cf.Name + '|' + $renameMap[$curOld] + '|' + [string]$c2)) + '.js'
                    if (-not $reserved.Contains($cand)) { $assigned = $cand; break }
                    $c2 = $c2 + 1
                }
                $null = $reserved.Add($assigned)
                $renameMap[$cf.Name] = $assigned
                $pendingOldNames.Add($cf.Name)
            }
        }
    }

    # Single-pass regex replacement: new names never overlap any old name keys.
    $sortedKeys = @($renameMap.Keys | Sort-Object { $_.Length } -Descending)
    $pattern = ($sortedKeys | ForEach-Object { [regex]::Escape($_) }) -join '|'
    $evaluator = [System.Text.RegularExpressions.MatchEvaluator]{
        param($m)
        return $renameMap[$m.Value]
    }

    $writes = New-Object System.Collections.Generic.List[object]
    $writePaths = New-Object System.Collections.Generic.List[string]
    $relWriteFiles = New-Object System.Collections.Generic.List[string]
    $renamedList = New-Object System.Collections.Generic.List[string]

    foreach ($kv in $renameMap.GetEnumerator()) {
        $renamedList.Add([string]$kv.Key + ' -> ' + [string]$kv.Value)
    }

    foreach ($cf in $codeFiles) {
        if ($cf.FullName -eq $chunkFile.FullName) { continue }
        $newContent = [regex]::Replace($cf.Text, $pattern, $evaluator)
        if ($newContent -ne $cf.Text) {
            if ($cf.IsChunk) {
                if (-not $renameMap.ContainsKey($cf.Name)) {
                    throw ('icon patch internal error: chunk changed but has no assigned new name: ' + $cf.Name)
                }
                $outPath = Join-Path $chunksDir $renameMap[$cf.Name]
            } else {
                $outPath = $cf.FullName
            }
            $writes.Add([PSCustomObject]@{ Path = $outPath; Text = $newContent })
            $writePaths.Add($outPath)
            $rel = $outPath.Substring($UiDir.Length).TrimStart('\', '/')
            $relWriteFiles.Add($rel)
        }
    }
    # Patched target chunk itself is written under its new unique name.
    $hookOutPath = Join-Path $chunksDir $hookNewName
    $writes.Add([PSCustomObject]@{ Path = $hookOutPath; Text = $newHookText })
    $writePaths.Add($hookOutPath)
    $relHook = $hookOutPath.Substring($UiDir.Length).TrimStart('\', '/')
    $relWriteFiles.Add($relHook)

    if (-not $DryRun) {
        foreach ($w in $writes) {
            if (Test-Path -LiteralPath $w.Path) {
                # Only non-chunks fixed-name files may already exist on disk.
                $existingDir = [IO.Path]::GetDirectoryName([string]$w.Path)
                if ($existingDir -eq $chunksDir) {
                    throw ('icon patch refused to overwrite existing immutable chunk on disk: ' + $w.Path)
                }
            }
            Write-Utf8NoBom -Path $w.Path -Text $w.Text
        }

        # Closure check on the newly written chain: every new/updated file's relative .js
        # references must resolve to an existing file inside $UiDir (old or new).
        foreach ($w in $writes) {
            $mRefs = [regex]::Matches([string]$w.Text, '[A-Za-z0-9_./-]*chunks/[A-Za-z0-9_.-]+\.js')
            foreach ($mr in $mRefs) {
                $refToken = $mr.Value
                $chunksIdx = $refToken.LastIndexOf('chunks/')
                $refRel = 'islands/' + $refToken.Substring($chunksIdx).Replace('/', '\')
                $refFull = Join-Path $UiDir $refRel
                if (-not (Test-Path -LiteralPath $refFull)) {
                    throw ('icon patch closure check failed: missing referenced chunk ' + $refRel + ' from ' + $w.Path)
                }
            }
        }
    }

    $statusText = 'patched'
    if ($DryRun) { $statusText = 'would-patch' }
    return [PSCustomObject]@{
        ok                   = $true
        status               = $statusText
        plannedChange        = $true
        written              = (-not $DryRun)
        alreadyPatched       = $false
        officialComplete     = $false
        appliedItems         = $appliedArr
        skippedOfficialItems = $skippedArr
        chunkOldName         = $oldName
        chunkNewName         = $hookNewName
        renamedChunks        = $renamedList
        updatedRefFiles      = $relWriteFiles
        updatedRefCount      = $relWriteFiles.Count
    }
}

# Extract a clean official `ui` directory from the official release zip for the
# given running version (SHA-256 verified). Prefers a local zip in PkgsDir when
# its hash matches the zipSha recorded by a previous upgrade's manifest.json;
# otherwise fetches checksum metadata from GitHub via Get-ReleaseInfo. Extracts
# into ExtractRoot so the caller cleans up with its temp directory.
function Resolve-CleanBaseUiDir {
    param(
        [string]$PkgsDir,
        [string]$BackupsRoot,
        [string]$ExtractRoot,
        [string]$AssetName,
        [string]$ReleaseRepo,
        [string]$Version
    )
    if ([string]$Version -eq '') { throw 'cannot resolve clean official ui: running panel version is empty' }
    $assetBase = $AssetName -replace '\.zip$', ''
    $zipPath = Join-Path $PkgsDir ($assetBase + '-' + $Version + '.zip')

    $expectedSha = ''
    $zipUrl = ''
    if (Test-Path -LiteralPath $zipPath) {
        # Look up the recorded official zipSha from a previous upgrade manifest for this target version.
        if (Test-Path -LiteralPath $BackupsRoot) {
            $dirs = @(Get-GatewayBackupDirs -BackupsRoot $BackupsRoot)
            foreach ($d in $dirs) {
                $m = Read-BackupManifest -BackupDir ([string]$d.FullName)
                if ($null -ne $m) {
                    if ([string]$m.toVersion -eq $Version -and [string]$m.zipSha -match '^[0-9a-fA-F]{64}$') {
                        $expectedSha = ([string]$m.zipSha).ToLower()
                        break
                    }
                }
            }
        }
        if ($expectedSha -ne '') {
            $localSha = (Get-Sha256 -Path $zipPath).ToLower()
            if ($localSha -ne $expectedSha) { $expectedSha = '' }
        }
    }

    if ($expectedSha -eq '') {
        $rel = Get-ReleaseInfo -Repo $ReleaseRepo -AssetName $AssetName -WantVersion $Version
        if ($rel.version -ne $Version) {
            throw ('release version mismatch when fetching clean ui: wanted ' + $Version + ', got ' + [string]$rel.version)
        }
        $expectedSha = ([string]$rel.expectedSha).ToLower()
        $zipUrl = [string]$rel.zipUrl
    }

    $needDownload = $true
    if (Test-Path -LiteralPath $zipPath) {
        if ((Get-Sha256 -Path $zipPath).ToLower() -eq $expectedSha) { $needDownload = $false }
    }
    if ($needDownload) {
        if ($zipUrl -eq '') {
            $rel2 = Get-ReleaseInfo -Repo $ReleaseRepo -AssetName $AssetName -WantVersion $Version
            $zipUrl = [string]$rel2.zipUrl
        }
        if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
        Save-RemoteFile -Url $zipUrl -OutFile $zipPath -TimeoutSec 900
    }
    if ((Get-Sha256 -Path $zipPath).ToLower() -ne $expectedSha) {
        throw ('official zip sha256 mismatch for clean ui base: ' + $zipPath)
    }

    $dest = Join-Path $ExtractRoot 'official'
    Expand-ZipArchiveSafe -ZipPath $zipPath -DestDir $dest
    $cleanUi = Join-Path $dest 'ui'
    if (-not (Test-Path -LiteralPath (Join-Path $cleanUi 'index.html'))) {
        throw ('official zip extracted without ui/index.html: ' + $zipPath)
    }
    if ((Get-UiIconPatchState -UiDir $cleanUi) -ne 'none') {
        throw 'official zip ui unexpectedly contains icon patch markers'
    }
    return $cleanUi
}

# Backups made by the standalone icon patch are named ui-icon-patch-* so
# Get-GatewayBackupDirs (gateway-*) and --rollback never pick them by mistake.
function Get-UiIconPatchBackupDirs {
    param([string]$BackupsRoot)
    if (-not (Test-Path -LiteralPath $BackupsRoot)) { return @() }
    return @(Get-ChildItem -LiteralPath $BackupsRoot -Directory |
        Where-Object { $_.Name -like 'ui-icon-patch-*' } |
        Sort-Object CreationTime -Descending)
}

# Restore ONLY the ui directory from a ui-icon-patch backup (never exe, never db),
# then start the service again. Used by --patch-icons --rollback --apply.
function Restore-UiIconPatchBackup {
    param(
        [string]$Service,
        [int]$Port,
        [string]$AppDir,
        [string]$BackupDir
    )
    $uiBackup = Join-Path $BackupDir 'ui-old'
    if (-not (Test-Path -LiteralPath (Join-Path $uiBackup 'index.html'))) {
        $uiBackup = Join-Path $BackupDir 'ui'
    }
    if (-not (Test-Path -LiteralPath (Join-Path $uiBackup 'index.html'))) {
        throw ('backup has no ui directory: ' + $BackupDir)
    }
    $status = [string](Get-Service -Name $Service -ErrorAction Stop).Status
    if ($status -eq 'Running') {
        Stop-Service -Name $Service -ErrorAction Stop
        $status = 'Stopped'
    }
    if ($status -ne 'Stopped') {
        Wait-ServiceState -Service $Service -State 'Stopped' -TimeoutSec 90
    }
    $deadline = (Get-Date).AddSeconds(30)
    while (((Get-Date) -lt $deadline) -and ((Get-ListenPid -Port $Port) -gt 0)) { Start-Sleep -Seconds 1 }
    if ((Get-ListenPid -Port $Port) -gt 0) { throw 'gateway port is still listening; cannot restore ui' }

    $liveUi = Assert-UnderRoot -Path (Join-Path $AppDir 'ui') -Root $AppDir
    $staging = Join-Path $AppDir ('ui-restore-' + (Get-Date -Format 'yyyyMMddHHmmss'))
    $suffix = 0
    while (Test-Path -LiteralPath $staging) {
        $suffix = $suffix + 1
        $staging = Join-Path $AppDir ('ui-restore-' + (Get-Date -Format 'yyyyMMddHHmmss') + '-' + [string]$suffix)
    }
    Copy-Item -LiteralPath $uiBackup -Destination $staging -Recurse -Force
    if (Test-Path -LiteralPath $liveUi) { Remove-Item -LiteralPath $liveUi -Recurse -Force }
    Move-Item -LiteralPath $staging -Destination $liveUi

    Start-Service -Name $Service -ErrorAction Stop
    Wait-ServiceState -Service $Service -State 'Running' -TimeoutSec 120
    $listenPid = Wait-ListenPid -Port $Port -TimeoutSec 90
    $healthOk = Wait-HealthOk -Port $Port -TimeoutSec 90
    $version = ''
    try { $version = Get-PanelVersion -Port $Port } catch { $version = '' }
    return [PSCustomObject]@{
        listenPid = $listenPid
        healthOk  = $healthOk
        version   = $version
    }
}

# Swap only the ui directory to the already-patched $WorkUi and verify. On any
# failure after the stop, move the parked original ui back and restart the service.
# Never touches the exe and never touches or backs up the database.
function Invoke-UiIconSwitch {
    param(
        [string]$Service,
        [int]$Port,
        [int]$RouterPort,
        [string]$AppDir,
        [string]$WorkUi,
        [int]$ExpectedUiCount,
        [string]$ExpectedChunkName,
        [string]$BackupDir,
        [string]$Key
    )
    $stage = 'preflight'
    $serviceTouched = $false
    $liveUiMoved = $false
    $listenPidBefore = 0
    $listenPidAfter = 0
    $parking = ''
    $startedAt = Get-Date
    try {
        $svc = Get-Service -Name $Service -ErrorAction Stop
        if ([string]$svc.Status -ne 'Running') { throw ('service is ' + [string]$svc.Status + '; icon patch requires Running') }
        $listenPidBefore = Get-ListenPid -Port $Port
        if ($listenPidBefore -le 0) { throw 'nothing listens on the gateway port before icon patch' }

        $stage = 'stop'
        $serviceTouched = $true
        Stop-Service -Name $Service -ErrorAction Stop
        Wait-ServiceState -Service $Service -State 'Stopped' -TimeoutSec 90
        $oldProcess = Get-Process -Id $listenPidBefore -ErrorAction SilentlyContinue
        if ($null -ne $oldProcess) {
            if (-not $oldProcess.WaitForExit(30000)) { throw 'old gateway process is still alive after the service stopped' }
        }
        if ((Get-ListenPid -Port $Port) -gt 0) { throw 'gateway port is still listening after the service stopped' }

        $stage = 'replace-ui'
        $liveUi = Assert-UnderRoot -Path (Join-Path $AppDir 'ui') -Root $AppDir
        $stamp = Get-Date -Format 'yyyyMMddHHmmss'
        $parking = Join-Path $AppDir ('ui-icon-old-' + $stamp)
        $suffix = 0
        while (Test-Path -LiteralPath $parking) {
            $suffix = $suffix + 1
            $parking = Join-Path $AppDir ('ui-icon-old-' + $stamp + '-' + [string]$suffix)
        }
        Move-Item -LiteralPath $liveUi -Destination $parking
        $liveUiMoved = $true
        Copy-Item -LiteralPath $WorkUi -Destination $liveUi -Recurse -Force

        $liveUiCount = @(Get-ChildItem -LiteralPath $liveUi -Recurse -File).Count
        if ($liveUiCount -ne $ExpectedUiCount) {
            throw ('live ui file count ' + [string]$liveUiCount + ' differs from expected ' + [string]$ExpectedUiCount)
        }
        $chunkRel = Join-Path 'islands\chunks' $ExpectedChunkName
        if (-not (Test-Path -LiteralPath (Join-Path $liveUi $chunkRel))) {
            throw ('patched chunk missing in live ui: ' + $ExpectedChunkName)
        }

        $stage = 'start'
        Start-Service -Name $Service -ErrorAction Stop
        Wait-ServiceState -Service $Service -State 'Running' -TimeoutSec 120
        $listenPidAfter = Wait-ListenPid -Port $Port -TimeoutSec 90
        if ($listenPidAfter -le 0) { throw 'gateway port is not listening after start' }
        if ($listenPidAfter -eq $listenPidBefore) { throw 'listen pid did not change; the old process is still serving' }

        $stage = 'health'
        if (-not (Wait-HealthOk -Port $Port -TimeoutSec 90)) { throw 'health endpoint did not return status=ok' }

        $stage = 'plugins'
        $plugins = Wait-PluginsReady -Port $Port -Key $Key -TimeoutSec 150
        if (-not [bool]$plugins.ready) {
            throw ('plugins not ready after icon patch: pending=' + (@($plugins.pending) -join ','))
        }

        $stage = 'version'
        $panelVersion = Get-PanelVersion -Port $Port
        if ([string]$panelVersion -eq '') { throw 'panel version is empty after icon patch' }

        # Success: keep the replaced original ui inside the backup directory for rollback.
        $backupUiSlot = Join-Path $BackupDir 'ui-old'
        if (-not (Test-Path -LiteralPath $backupUiSlot)) {
            Move-Item -LiteralPath $parking -Destination $backupUiSlot
        }
        $liveUiMoved = $false

        return [PSCustomObject]@{
            ok              = $true
            stage           = $stage
            error           = ''
            serviceTouched  = $serviceTouched
            rolledBack      = $false
            rollbackError   = ''
            listenPidBefore = $listenPidBefore
            listenPidAfter  = $listenPidAfter
            panelVersion    = [string]$panelVersion
            hostReady       = [bool]$plugins.hostReady
            packCount       = [int]$plugins.packCount
            routerHealthOk  = (Get-RouterHealthOk -Port $RouterPort)
            seconds         = [Math]::Round(((Get-Date) - $startedAt).TotalSeconds, 1)
        }
    } catch {
        $failure = [string]$_.Exception.Message
        $failedStage = $stage
        $rolledBack = $false
        $rollbackError = ''
        if ($serviceTouched) {
            try {
                if ($liveUiMoved -and (Test-Path -LiteralPath $parking)) {
                    $liveUi = Assert-UnderRoot -Path (Join-Path $AppDir 'ui') -Root $AppDir
                    if (Test-Path -LiteralPath $liveUi) {
                        Remove-Item -LiteralPath $liveUi -Recurse -Force
                    }
                    Move-Item -LiteralPath $parking -Destination $liveUi
                }
                $svcNow = [string](Get-Service -Name $Service).Status
                if ($svcNow -ne 'Running') {
                    Start-Service -Name $Service -ErrorAction Stop
                    Wait-ServiceState -Service $Service -State 'Running' -TimeoutSec 120
                    $listenPidAfter = Wait-ListenPid -Port $Port -TimeoutSec 90
                } else {
                    $listenPidAfter = Get-ListenPid -Port $Port
                }
                $rolledBack = $true
            } catch {
                $rollbackError = [string]$_.Exception.Message
            }
        }
        return [PSCustomObject]@{
            ok              = $false
            stage           = $failedStage
            error           = $failure
            serviceTouched  = $serviceTouched
            rolledBack      = $rolledBack
            rollbackError   = $rollbackError
            listenPidBefore = $listenPidBefore
            listenPidAfter  = $listenPidAfter
            panelVersion    = ''
            hostReady       = $false
            packCount       = 0
            routerHealthOk  = (Get-RouterHealthOk -Port $RouterPort)
            seconds         = [Math]::Round(((Get-Date) - $startedAt).TotalSeconds, 1)
        }
    }
}
