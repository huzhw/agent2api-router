import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

/**
 * 笔记本生产 Router 发版脚本：把主力机仓库里构建/校验好的代码白名单同步到笔记本部署目录。
 *
 * 职责边界：
 * - 代码与 git 真源在主力机仓库；笔记本部署目录不是 git 工作副本，不做 git pull、不在笔记本构建；
 * - 只同步白名单：`server/src/`、`shared/`、`web/dist/`（这三个目录内做镜像增删与过期清理）、
 *   `server/package.json`、`server/package-lock.json`、根 `CHANGELOG.md`（这三个单文件只增改、不删除）；
 * - 绝不写、绝不删：`server/config.json`、`server/gateway-api.key`、`server/node_modules/`、`server/data/`；
 *   同步前后强制比对 `config.json` 与 `gateway-api.key` 的 SHA256，变化即判失败并给出备份位置；
 * - 默认绝不启动 / 重启笔记本服务（迁号切换前笔记本服务保持停止）；只有显式传：
 *   · `--restart`：重启当前处于 Running 的笔记本 `agent2api-router`（Stopped 状态在改文件前拒绝执行）；
 *   · `--start`：显式启动笔记本 `agent2api-router`（仅正式迁号切换时使用）；
 *   重启 / 启动唯一硬标准：笔记本 18796 端口监听 PID 符合预期（重启必须 PID 变化）且本机 `/healthz` 返回 ok；
 * - 依赖清单若变化（`server/package.json` / `package-lock.json`），只同步清单并在结尾提示到笔记本装依赖，
 *   脚本不自动覆盖 `node_modules`；
 * - PowerShell 脚本落系统临时目录并以「带 BOM 的 UTF-8」写入、内容纯 ASCII；配置参数走 JSON 文件传入，
 *   远端 `Invoke-Command` 统一只传一个预先组装好的 hashtable，避开 PowerShell 命令参数模式下类型转换的解析歧义；
 * - 文件传输走 WinRM 长会话分块流（不占 SMB / 不新增防火墙规则）。
 *
 * 用法（在仓库根目录）：
 *   node scripts/deploy-laptop.mjs --dry-run     # 只看差异与服务状态，不写任何文件
 *   node scripts/deploy-laptop.mjs               # 同步白名单文件，不启停笔记本服务
 *   node scripts/deploy-laptop.mjs --restart     # 同步并重启 Running 状态的笔记本路由（迁号后日常发版用）
 *   node scripts/deploy-laptop.mjs --start       # 同步并显式启动笔记本路由（仅正式切换时手动使用）
 */

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根：scripts → 仓库根 */
const REPO_ROOT = path.resolve(__dirname, '..');

/** 笔记本主机名与默认 WinRM 凭据（ops 账号 DPAPI 导出文件，不进仓库） */
const LAPTOP_COMPUTER = 'WIN-4C7H0G57DBN';
const DEFAULT_CRED_FILE = 'C:\\Users\\Administrator\\.laptop-ops-cred.xml';
const LAPTOP_SERVICE = 'agent2api-router';
const LAPTOP_REMOTE_ROOT = 'D:\\ServerStack\\router-app';
const LAPTOP_PORT = 18796;

/** 允许镜像增删与清理的代码目录（相对路径前缀，统一正斜杠） */
const MIRROR_DIRS = ['server/src', 'shared', 'web/dist'];
/** 允许增改但不删除的单文件 */
const SINGLE_FILES = ['server/package.json', 'server/package-lock.json', 'CHANGELOG.md'];
/** 绝不写入/删除、只比对哈希保护的本地配置文件 */
const PROTECTED_FILES = ['server/config.json', 'server/gateway-api.key'];
/** 变动时提示需到笔记本补装依赖的声明文件（仅锁文件元数据同步不要求重装 node_modules） */
const DEP_MANIFEST_FILES = ['server/package.json'];
/** 系统自带工具绝对路径（避免 PATH 漂移） */
const POWERSHELL_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const TAR_EXE = 'C:\\Windows\\System32\\tar.exe';

/** 解析命令行开关：只认显式白名单参数，未知参数直接报错防止拼错被忽略 */
function parseArgs(argv) {
    const opts = { dryRun: false, restart: false, start: false, credFile: DEFAULT_CRED_FILE };
    for (const arg of argv) {
        if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '--restart') {
            opts.restart = true;
        } else if (arg === '--start') {
            opts.start = true;
        } else if (arg.startsWith('--cred=')) {
            opts.credFile = arg.slice('--cred='.length);
        } else {
            throw new Error(`不认识的参数：${arg}（支持 --dry-run / --restart / --start / --cred=路径）`);
        }
    }
    if (opts.restart && opts.start) {
        throw new Error('--restart 与 --start 不能同时传（Stopped 服务要启动请显式只传 --start）');
    }
    return opts;
}

/** 递归收集本地目录下全部文件的相对路径（正斜杠分隔；目录不存在返回空数组） */
function listLocalFiles(absDir, relPrefix) {
    if (!fs.existsSync(absDir)) {
        return [];
    }
    const out = [];
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const ent of entries) {
        const rel = `${relPrefix}/${ent.name}`;
        const full = path.join(absDir, ent.name);
        if (ent.isDirectory()) {
            out.push(...listLocalFiles(full, rel));
        } else if (ent.isFile()) {
            out.push(rel);
        }
    }
    return out;
}

/** 计算本地文件 SHA256（十六进制大写） */
function localSha256(absPath) {
    const buf = fs.readFileSync(absPath);
    return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

/** 校验相对路径是否落在允许写入的白名单内（防路径穿越与保护文件误写） */
function isAllowedRelPath(rel) {
    if (rel.includes('..') || rel.startsWith('/') || rel.includes('\\')) {
        return false;
    }
    if (PROTECTED_FILES.includes(rel)) {
        return false;
    }
    if (SINGLE_FILES.includes(rel)) {
        return true;
    }
    for (const dir of MIRROR_DIRS) {
        if (rel.startsWith(`${dir}/`)) {
            return true;
        }
    }
    return false;
}

/** 校验删除目标是否属于可镜像清理的三个目录（单文件与保护文件绝不删） */
function isDeletableRelPath(rel) {
    if (!isAllowedRelPath(rel)) {
        return false;
    }
    if (SINGLE_FILES.includes(rel)) {
        return false;
    }
    return true;
}

/** 写「带 BOM 的 UTF-8」PowerShell 脚本，供 Windows PowerShell 5.1 -File 执行 */
function writePsScript(filePath, content) {
    fs.writeFileSync(filePath, '﻿' + content, 'utf8');
}

/** 执行一段 PowerShell 脚本，解析其 stdout 最后一行 JSON 结果；失败时把远端错误原文带出来 */
async function runPowerShellJson(psPath, args, timeoutMs) {
    const fullArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath, ...args];
    let res = null;
    try {
        res = await execFileAsync(POWERSHELL_EXE, fullArgs, {
            encoding: 'utf8',
            timeout: timeoutMs,
            maxBuffer: 32 * 1024 * 1024,
            windowsHide: true
        });
    } catch (err) {
        let detail = '';
        if (err && err.stderr) {
            detail = String(err.stderr).trim();
        }
        if (!detail && err && err.stdout) {
            detail = String(err.stdout).trim();
        }
        if (!detail) {
            detail = String(err);
        }
        throw new Error(`远端执行失败：${detail.slice(0, 1500)}`);
    }
    const lines = String(res.stdout).split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    if (lines.length === 0) {
        throw new Error(`PowerShell 无输出：${psPath}；stderr=${String(res.stderr).slice(0, 500)}`);
    }
    const lastLine = lines[lines.length - 1];
    return JSON.parse(lastLine);
}

/** 阶段一远端只读采集：远端白名单文件哈希、保护文件哈希、服务状态、端口监听 PID */
const SNAPSHOT_PS = `
param([string]$CfgJsonPath)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$cfg = Get-Content -LiteralPath $CfgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$cred = Import-Clixml -Path $cfg.credFile
$sess = New-PSSession -ComputerName $cfg.computerName -Credential $cred -ErrorAction Stop
try {
    $remoteArgs = @{
        root = [string]$cfg.remoteRoot
        dirs = @($cfg.mirrorDirs)
        singles = @($cfg.singleFiles)
        protList = @($cfg.protectedFiles)
        svcName = [string]$cfg.serviceName
        port = [convert]::ToInt32($cfg.port)
    }
    $info = Invoke-Command -Session $sess -ScriptBlock {
        param($a)
        $root = [string]$a.root
        $map = @{}
        foreach ($d in $a.dirs) {
            $abs = Join-Path $root ([string]$d)
            if (Test-Path -LiteralPath $abs) {
                $files = Get-ChildItem -LiteralPath $abs -File -Recurse -ErrorAction Stop
                foreach ($f in $files) {
                    $rel = $f.FullName.Substring($root.Length + 1).Replace([char]92, [char]47)
                    $map[$rel] = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash
                }
            }
        }
        foreach ($s in $a.singles) {
            $relS = [string]$s
            $abs = Join-Path $root $relS
            if (Test-Path -LiteralPath $abs) {
                $rel = $relS.Replace([char]92, [char]47)
                $map[$rel] = (Get-FileHash -LiteralPath $abs -Algorithm SHA256).Hash
            }
        }
        $prot = @{}
        foreach ($pItem in $a.protList) {
            $key = [string]$pItem
            $abs = Join-Path $root $key
            if (Test-Path -LiteralPath $abs) {
                $prot[$key] = (Get-FileHash -LiteralPath $abs -Algorithm SHA256).Hash
            } else {
                $prot[$key] = $null
            }
        }
        $svc = Get-Service -Name ([string]$a.svcName) -ErrorAction Stop
        $portNum = [convert]::ToInt32($a.port)
        $conn = Get-NetTCPConnection -LocalPort $portNum -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        $pidVal = 0
        if ($null -ne $conn) { $pidVal = [convert]::ToInt32($conn.OwningProcess) }
        [PSCustomObject]@{
            files = $map
            protectedHashes = $prot
            serviceStatus = [string]$svc.Status
            startType = [string]$svc.StartType
            listenPid = $pidVal
        }
    } -ArgumentList $remoteArgs
    [Console]::Out.WriteLine(($info | ConvertTo-Json -Depth 6 -Compress))
} finally {
    Remove-PSSession $sess -ErrorAction SilentlyContinue
}
`;

/** 阶段二远端执行：先校验服务前置条件 → 备份 → 分块传 zip → 隔离解包 → 按清单落盘 → 哈希复核 → 按需启停并验 PID */
const APPLY_PS = `
param([string]$CfgJsonPath)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$cfg = Get-Content -LiteralPath $CfgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$cred = Import-Clixml -Path $cfg.credFile
$sess = New-PSSession -ComputerName $cfg.computerName -Credential $cred -ErrorAction Stop
$remoteZip = Join-Path 'C:\\Windows\\Temp' ('router-deploy-' + $cfg.batchId + '.zip')
$extractDir = Join-Path 'C:\\Windows\\Temp' ('router-deploy-extract-' + $cfg.batchId)
try {
    $beforeArgs = @{
        root = [string]$cfg.remoteRoot
        protList = @($cfg.protectedFiles)
        svcName = [string]$cfg.serviceName
        port = [convert]::ToInt32($cfg.port)
    }
    $before = Invoke-Command -Session $sess -ScriptBlock {
        param($a)
        $root = [string]$a.root
        $prot = @{}
        foreach ($pItem in $a.protList) {
            $key = [string]$pItem
            $abs = Join-Path $root $key
            if (Test-Path -LiteralPath $abs) { $prot[$key] = (Get-FileHash -LiteralPath $abs -Algorithm SHA256).Hash } else { $prot[$key] = $null }
        }
        $svc = Get-Service -Name ([string]$a.svcName) -ErrorAction Stop
        $portNum = [convert]::ToInt32($a.port)
        $conn = Get-NetTCPConnection -LocalPort $portNum -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        $pidVal = 0
        if ($null -ne $conn) { $pidVal = [convert]::ToInt32($conn.OwningProcess) }
        [PSCustomObject]@{ protectedHashes = $prot; serviceStatus = [string]$svc.Status; listenPid = $pidVal }
    } -ArgumentList $beforeArgs

    # 前置拦截在改任何文件之前：--restart 只允许作用于 Running 服务
    if ($cfg.restart -and $before.serviceStatus -ne 'Running') {
        throw ("--restart 只允许重启 Running 状态的服务；当前为 " + $before.serviceStatus + "，未改动任何文件。迁号前保持停止属预期；正式切换请显式传 --start")
    }

    $prepArgs = @{
        tmpZip = $remoteZip
        tmpDir = $extractDir
        backupDir = [string]$cfg.backupDir
        root = [string]$cfg.remoteRoot
        writes = @($cfg.toWriteRel)
        deletes = @($cfg.toDeleteRel)
    }
    Invoke-Command -Session $sess -ScriptBlock {
        param($a)
        $tmpZip = [string]$a.tmpZip
        $tmpDir = [string]$a.tmpDir
        $root = [string]$a.root
        if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force }
        if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force }
        New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
        New-Item -ItemType Directory -Path ([string]$a.backupDir) -Force | Out-Null

        # 覆盖与删除前都先备份既有文件，保留原目录层级
        foreach ($r in $a.writes) {
            $rel = [string]$r
            $dst = Join-Path $root $rel
            if (Test-Path -LiteralPath $dst) {
                $bk = Join-Path ([string]$a.backupDir) $rel
                New-Item -ItemType Directory -Path (Split-Path -Parent $bk) -Force | Out-Null
                Copy-Item -LiteralPath $dst -Destination $bk -Force
            }
        }
        foreach ($r in $a.deletes) {
            $rel = [string]$r
            $dst = Join-Path $root $rel
            if (Test-Path -LiteralPath $dst) {
                $bk = Join-Path ([string]$a.backupDir) $rel
                New-Item -ItemType Directory -Path (Split-Path -Parent $bk) -Force | Out-Null
                Copy-Item -LiteralPath $dst -Destination $bk -Force
            }
        }
        [System.IO.File]::WriteAllBytes($tmpZip, @())
    } -ArgumentList $prepArgs

    $fs = [System.IO.File]::OpenRead([string]$cfg.localZip)
    try {
        $chunkSize = 150KB
        $buf = New-Object byte[] $chunkSize
        while (($read = $fs.Read($buf, 0, $chunkSize)) -gt 0) {
            if ($read -lt $chunkSize) {
                $part = New-Object byte[] $read
                [Array]::Copy($buf, 0, $part, 0, $read)
            } else {
                $part = $buf
            }
            $b64 = [Convert]::ToBase64String($part)
            Invoke-Command -Session $sess -ScriptBlock {
                param($b64Text, $target)
                $bytes = [Convert]::FromBase64String($b64Text)
                $stream = [System.IO.File]::Open($target, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write)
                try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
            } -ArgumentList $b64, $remoteZip
        }
    } finally {
        $fs.Dispose()
    }

    $localZipHash = (Get-FileHash -LiteralPath ([string]$cfg.localZip) -Algorithm SHA256).Hash
    $applyArgs = @{
        tmpZip = $remoteZip
        tmpDir = $extractDir
        backupDir = [string]$cfg.backupDir
        root = [string]$cfg.remoteRoot
        localZipHash = $localZipHash
        writesMeta = @($cfg.writesMeta)
        deletes = @($cfg.toDeleteRel)
        svcName = [string]$cfg.serviceName
        port = [convert]::ToInt32($cfg.port)
        doRestart = [convert]::ToBoolean($cfg.restart)
        doStart = [convert]::ToBoolean($cfg.start)
        beforeStatus = [string]$before.serviceStatus
        beforePid = [convert]::ToInt32($before.listenPid)
    }
    $result = Invoke-Command -Session $sess -ScriptBlock {
        param($a)
        $tmpZip = [string]$a.tmpZip
        $tmpDir = [string]$a.tmpDir
        $root = [string]$a.root
        $svcName = [string]$a.svcName
        $port = [convert]::ToInt32($a.port)
        $beforePid = [convert]::ToInt32($a.beforePid)
        $doRestart = [convert]::ToBoolean($a.doRestart)
        $doStart = [convert]::ToBoolean($a.doStart)

        if ([string]$a.localZipHash -ne (Get-FileHash -LiteralPath $tmpZip -Algorithm SHA256).Hash) {
            throw '传输后的 zip 哈希与本地不一致，已在落盘前中止（router-app 未被改动）'
        }
        & 'C:\\Windows\\System32\\tar.exe' -xf $tmpZip -C $tmpDir
        if ($LASTEXITCODE -ne 0) { throw "tar 解包失败 rc=$LASTEXITCODE" }

        # 只按显式清单从隔离解包目录逐文件复制，绝不整目录覆盖
        foreach ($item in $a.writesMeta) {
            $rel = [string]$item.rel
            $src = Join-Path $tmpDir $rel
            $dst = Join-Path $root $rel
            New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
            Copy-Item -LiteralPath $src -Destination $dst -Force
        }
        foreach ($dItem in $a.deletes) {
            $rel = [string]$dItem
            $dst = Join-Path $root $rel
            if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }
        }

        # 写入文件逐个哈希复核、删除文件确认消失
        foreach ($item in $a.writesMeta) {
            $rel = [string]$item.rel
            $dst = Join-Path $root $rel
            if (-not (Test-Path -LiteralPath $dst)) { throw "写入后文件缺失：$rel" }
            $h = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash
            if ($h -ne [string]$item.sha256) { throw "写入后哈希不符：$rel" }
        }
        foreach ($dItem in $a.deletes) {
            $rel = [string]$dItem
            $dst = Join-Path $root $rel
            if (Test-Path -LiteralPath $dst) { throw "应删除文件仍存在：$rel" }
        }

        if ($doStart) {
            Start-Service -Name $svcName -ErrorAction Stop
        } elseif ($doRestart) {
            Restart-Service -Name $svcName -Force -ErrorAction Stop
        }

        $healthOk = $false
        $pidAfter = 0
        $needListen = $false
        if ($doStart -or $doRestart -or $beforePid -gt 0) { $needListen = $true }
        $deadline = (Get-Date).AddSeconds(45)
        while ((Get-Date) -lt $deadline) {
            $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($null -ne $conn) { $pidAfter = [convert]::ToInt32($conn.OwningProcess) }
            if (-not $needListen) { break }
            if ($pidAfter -gt 0) {
                if ($doRestart -and $pidAfter -eq $beforePid) {
                    Start-Sleep -Milliseconds 800
                    continue
                }
                break
            }
            Start-Sleep -Milliseconds 800
        }

        if ($doRestart -or $doStart) {
            if ($pidAfter -le 0) { throw "重启/启动后 18796 端口未监听" }
            if ($doRestart -and $pidAfter -eq $beforePid) { throw "重启后 18796 端口 PID 未变化（仍为 $beforePid）" }
            for ($i = 0; $i -lt 20; $i++) {
                try {
                    $hz = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $port + "/healthz") -TimeoutSec 3 -ErrorAction Stop
                    if ($hz.ok -eq $true) { $healthOk = $true; break }
                } catch {
                    Start-Sleep -Milliseconds 1000
                }
            }
            if (-not $healthOk) { throw "进程已监听但本机 /healthz 未返回 ok" }
        } else {
            $svcAfter = Get-Service -Name $svcName -ErrorAction Stop
            if ([string]$svcAfter.Status -ne [string]$a.beforeStatus) {
                throw ("非重启模式禁止改变服务状态：之前=" + $a.beforeStatus + " 之后=" + $svcAfter.Status)
            }
            if ($beforePid -gt 0 -and $pidAfter -ne $beforePid) {
                throw ("非重启模式监听 PID 意外变化：之前=" + $beforePid + " 之后=" + $pidAfter)
            }
        }
        $svcFinal = Get-Service -Name $svcName -ErrorAction Stop
        [PSCustomObject]@{
            ok = $true
            backupDir = [string]$a.backupDir
            serviceBefore = [string]$a.beforeStatus
            serviceAfter = [string]$svcFinal.Status
            pidBefore = $beforePid
            pidAfter = $pidAfter
            healthOk = $healthOk
        }
    } -ArgumentList $applyArgs

    $protArgs = @{
        root = [string]$cfg.remoteRoot
        protList = @($cfg.protectedFiles)
    }
    $protAfter = Invoke-Command -Session $sess -ScriptBlock {
        param($a)
        $root = [string]$a.root
        $prot = @{}
        foreach ($pItem in $a.protList) {
            $key = [string]$pItem
            $abs = Join-Path $root $key
            if (Test-Path -LiteralPath $abs) { $prot[$key] = (Get-FileHash -LiteralPath $abs -Algorithm SHA256).Hash } else { $prot[$key] = $null }
        }
        $prot
    } -ArgumentList $protArgs

    foreach ($pItem in $cfg.protectedFiles) {
        $pk = [string]$pItem
        $h1 = $before.protectedHashes[$pk]
        $h2 = $protAfter[$pk]
        if ($h1 -ne $h2) {
            throw ("受保护配置文件哈希发生变化：" + $pk + "，可用备份目录：" + $cfg.backupDir)
        }
    }

    [Console]::Out.WriteLine(($result | ConvertTo-Json -Depth 4 -Compress))
} finally {
    Invoke-Command -Session $sess -ScriptBlock {
        param($tmpZip, $tmpDir)
        if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
    } -ArgumentList $remoteZip, $extractDir
    Remove-PSSession $sess -ErrorAction SilentlyContinue
}
`;

/** 统一执行一次落盘/重启：把 toWrite 放进隔离临时目录打 zip 传过去，只按 writesMeta 清单写文件 */
async function executeApply(workDir, batchId, credFile, toWrite, toDelete, opts) {
    const stageDir = path.join(workDir, 'stage');
    fs.mkdirSync(stageDir, { recursive: true });
    for (const item of toWrite) {
        const dst = path.join(stageDir, item.rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(REPO_ROOT, item.rel), dst);
    }
    // 占位标记仅供压缩包非空使用，不在 writesMeta 里，绝不会写进 router-app
    const markerName = 'deploy-payload-marker.txt';
    fs.writeFileSync(path.join(stageDir, markerName), 'payload-only-do-not-deploy\n');

    const localZip = path.join(workDir, 'payload.zip');
    const topEntries = fs.readdirSync(stageDir);
    execFileSync(TAR_EXE, ['-a', '-c', '-f', localZip, ...topEntries], { cwd: stageDir, stdio: 'pipe' });

    const applyCfgPath = path.join(workDir, 'apply-config.json');
    const applyPsPath = path.join(workDir, 'apply.ps1');
    fs.writeFileSync(applyCfgPath, JSON.stringify({
        computerName: LAPTOP_COMPUTER,
        credFile,
        remoteRoot: LAPTOP_REMOTE_ROOT,
        serviceName: LAPTOP_SERVICE,
        port: LAPTOP_PORT,
        protectedFiles: PROTECTED_FILES,
        localZip,
        batchId,
        backupDir: `D:\\ServerStack\\_deploy-backups\\${batchId}`,
        toWriteRel: toWrite.map((i) => i.rel),
        toDeleteRel: toDelete,
        writesMeta: toWrite,
        restart: opts.restart,
        start: opts.start
    }), 'utf8');
    writePsScript(applyPsPath, APPLY_PS);
    return runPowerShellJson(applyPsPath, ['-CfgJsonPath', applyCfgPath], 300000);
}

/** 主流程 */
async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const credFile = opts.credFile;
    if (!fs.existsSync(credFile)) {
        throw new Error(`找不到 WinRM 凭据文件：${credFile}`);
    }
    const batchId = `${Date.now()}-${process.pid}`;
    const workDir = path.join(os.tmpdir(), `router-deploy-${batchId}`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
        const snapCfgPath = path.join(workDir, 'snapshot-config.json');
        const snapPsPath = path.join(workDir, 'snapshot.ps1');
        fs.writeFileSync(snapCfgPath, JSON.stringify({
            computerName: LAPTOP_COMPUTER,
            credFile,
            remoteRoot: LAPTOP_REMOTE_ROOT,
            mirrorDirs: MIRROR_DIRS,
            singleFiles: SINGLE_FILES,
            protectedFiles: PROTECTED_FILES,
            serviceName: LAPTOP_SERVICE,
            port: LAPTOP_PORT
        }), 'utf8');
        writePsScript(snapPsPath, SNAPSHOT_PS);

        console.log('[1/4] 读取笔记本当前代码哈希与服务状态…');
        const snap = await runPowerShellJson(snapPsPath, ['-CfgJsonPath', snapCfgPath], 120000);
        const laptopFiles = snap.files;
        if (!laptopFiles || typeof laptopFiles !== 'object') {
            throw new Error('笔记本文件清单返回异常');
        }

        const localHashes = new Map();
        for (const dir of MIRROR_DIRS) {
            const files = listLocalFiles(path.join(REPO_ROOT, dir), dir);
            for (const rel of files) {
                localHashes.set(rel, localSha256(path.join(REPO_ROOT, rel)));
            }
        }
        for (const rel of SINGLE_FILES) {
            const full = path.join(REPO_ROOT, rel);
            if (!fs.existsSync(full)) {
                throw new Error(`主力机缺少必需文件：${rel}`);
            }
            localHashes.set(rel, localSha256(full));
        }

        const toWrite = [];
        const toDelete = [];
        for (const [rel, h] of localHashes.entries()) {
            if (!isAllowedRelPath(rel)) {
                throw new Error(`白名单外文件被拦截：${rel}`);
            }
            if (laptopFiles[rel] !== h) {
                toWrite.push({ rel, sha256: h });
            }
        }
        for (const rel of Object.keys(laptopFiles)) {
            if (!isDeletableRelPath(rel)) {
                continue;
            }
            if (!localHashes.has(rel)) {
                toDelete.push(rel);
            }
        }
        toWrite.sort((a, b) => {
            if (a.rel < b.rel) { return -1; }
            if (a.rel > b.rel) { return 1; }
            return 0;
        });
        toDelete.sort();

        console.log(`[2/4] 差异统计：待写入/更新 ${toWrite.length} 个，待清理过期文件 ${toDelete.length} 个`);
        for (const item of toWrite) {
            console.log(`  [写] ${item.rel}`);
        }
        for (const rel of toDelete) {
            console.log(`  [删] ${rel}`);
        }
        console.log(`  当前笔记本服务：${snap.serviceStatus}（${snap.startType}），18796 监听 PID=${snap.listenPid}`);

        const depChanged = toWrite.some((item) => DEP_MANIFEST_FILES.includes(item.rel));
        if (depChanged) {
            console.log('  提示：package.json 有变化，同步后需在笔记本 server 目录补装依赖（见结尾命令）。');
        }

        if (opts.dryRun) {
            console.log('dry-run 模式：未在笔记本写入任何文件。');
            return;
        }

        console.log('[3/4] 执行备份、分块传输与白名单落盘…');
        const applied = await executeApply(workDir, batchId, credFile, toWrite, toDelete, opts);
        console.log(`[4/4] 完成（备份目录：${applied.backupDir}）`);
        console.log(`  服务状态：${applied.serviceBefore} → ${applied.serviceAfter}；18796 PID：${applied.pidBefore} → ${applied.pidAfter}；healthz 校验=${applied.healthOk}`);
        console.log('  保护文件（config.json / gateway-api.key）哈希复核：未变化');

        if (depChanged) {
            console.log('⚠️ 依赖清单有变更，请在笔记本执行依赖安装（脚本未自动改动 node_modules）：');
            console.log('   cd D:\\ServerStack\\router-app\\server; & "D:\\Users\\Administrator\\AppData\\Local\\nvm\\v24.14.1\\npm.cmd" install --omit=dev --registry=https://registry.npmmirror.com');
        }
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

main().catch((err) => {
    let msg = String(err);
    if (err && err.message) {
        msg = String(err.message);
    }
    console.error(`发版失败：${msg}`);
    process.exit(1);
});
