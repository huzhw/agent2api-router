# ----------------------------------------------------------------------------
# Local wrapper shared by the four phase scripts (status / prepare / switch /
# rollback), executed on the main machine by upgrade-gateway.mjs.
#
# It reads the JSON config written by Node, opens a WinRM session to the laptop
# with the ops credential, dot-sources remote-common.ps1 inside that session,
# runs the phase body and returns its result object. The phase script prints
# that object as exactly one JSON line for Node to parse.
#
# Keep this file pure ASCII (see remote-common.ps1).
# ----------------------------------------------------------------------------

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'

# Run one phase body on the laptop and return whatever the body returned.
# Transport errors (no route, bad credential, WinRM timeout) propagate as
# exceptions; the phase script turns them into { ok: false, stage: transport }.
function Invoke-LaptopPhase {
    param(
        [string]$CfgJsonPath,
        [string]$PhaseName,
        [scriptblock]$Body
    )

    $cfg = Get-Content -LiteralPath $CfgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $cred = Import-Clixml -Path ([string]$cfg.credFile)
    $sess = $null
    try {
        $sess = New-PSSession -ComputerName ([string]$cfg.computerName) -Credential $cred -ErrorAction Stop
        $result = Invoke-Command -Session $sess -ErrorAction Stop -ArgumentList $cfg, ($Body.ToString()) -ScriptBlock {
            param($a, $bodyText)
            $ErrorActionPreference = 'Stop'
            $ProgressPreference = 'SilentlyContinue'
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            . ([scriptblock]::Create([string]$a.remoteCommon))
            $body = [scriptblock]::Create([string]$bodyText)
            # Only the body's return value may leave the session; stray pipeline
            # output from a helper would otherwise turn the result into an array.
            $out = @(& $body $a)
            return $out[$out.Count - 1]
        }
        return $result
    } finally {
        if ($null -ne $sess) {
            Remove-PSSession $sess -ErrorAction SilentlyContinue
        }
    }
}

# Print a result object as the single JSON line Node expects, then exit.
function Emit-PhaseResult {
    param($Result)
    [Console]::Out.WriteLine(($Result | ConvertTo-Json -Depth 8 -Compress))
    if (($null -eq $Result) -or (-not [bool]$Result.ok)) {
        exit 1
    }
    exit 0
}

# Report a transport failure the same way and exit non-zero.
function Emit-PhaseFailure {
    param([string]$PhaseName, [string]$Message)
    $payload = [PSCustomObject]@{ ok = $false; stage = ('transport:' + $PhaseName); error = $Message }
    [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress))
    exit 1
}
