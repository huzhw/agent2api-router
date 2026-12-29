import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

/**
 * 笔记本 Agent2API 网关升级脚本：查版本 → 下载校验 → 备份 → 停服替换 → 起服验收 → 失败自动回滚。
 *
 * 职责边界：
 * - 只管笔记本的网关服务（NSSM `Agent2API-Gateway`），不碰 Router 服务，不碰数据目录里的账号 / 插件 / 配置；
 * - 不带参数一律只看不改；`--apply` 才动生产；`--rollback` 从备份还原（默认只还原程序，`--with-db` 才连库还原）；
 * - 只用官方服务端包 `agent2api-server-windows-amd64.zip`，SHA-256 与官方 `.sha256` 不一致在停服前就中止；
 * - 禁止使用包里的 `install-service.ps1`：它只认服务名 `Agent2API`，在笔记本上会另建一个空数据目录、端口 3065 的第二个服务；
 * - 停服 → 备份数据库 → 替换 → 起服 → 验收在同一次远程调用（ps/switch.ps1）里完成，验收不过就地还原并起回旧版；
 * - 阶段脚本是 ps/ 下的纯 ASCII 文件（PowerShell 5.1 对无 BOM 文件按 ANSI 解析，非 ASCII 字符会破坏引号），
 *   参数走 JSON 文件传入（避开 PowerShell 命令行参数的类型转换歧义），远端统一回一行 JSON；
 * - 本脚本不判断「新版本与现有数据 / 插件 / Router 是否兼容」，那部分按 SKILL.md 第五节人工核对。
 *
 * 用法（在仓库根目录）：
 *   node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs                        只看：当前版本 / 目标版本 / PID / 服务状态
 *   node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --apply                升到最新正式版
 *   node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --apply --version=3.7.6 升（或退）到指定版本
 *   node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --rollback              看会还原哪一份备份
 *   node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --rollback --apply              只还原程序
 *   node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --rollback --apply --with-db     连数据库一起还原
 *
 * 渠道图标兜底补丁（先检查官方是否已修，官方结果优先，官方已修项自动跳过）：
 *   - 升级（--apply）默认在停服前对暂存包 ui 打图标补丁；--no-icon-patch 显式关闭；
 *   - --patch-icons 单独给当前线上 ui 打补丁（不换 exe、不动数据库）：不带 --apply 只读预演，带 --apply 执行；
 *   - --patch-icons --rollback [--apply] 预演 / 还原单独补丁的 ui 备份（ui-icon-patch-*）。
 *
 *   node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --patch-icons
 *   node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --patch-icons --apply
 *   node skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs --patch-icons --rollback --apply
 */

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** PowerShell 阶段脚本所在目录 */
const PS_DIR = path.join(__dirname, 'ps');
/** 本脚本的仓库相对路径，拼「下一步命令」提示用 */
const SELF = 'skills/upgrade-agent2api-gateway/scripts/upgrade-gateway.mjs';

/** 笔记本主机名与默认 WinRM 凭据（ops 账号 DPAPI 导出文件，不进仓库） */
const LAPTOP_COMPUTER = 'WIN-4C7H0G57DBN';
const DEFAULT_CRED_FILE = 'C:\\Users\\Administrator\\.laptop-ops-cred.xml';

/** 网关服务与部署路径（见 docs/dev-spec `08-09`、`08-15`） */
const GATEWAY_SERVICE = 'Agent2API-Gateway';
const GATEWAY_PORT = 18795;
const ROUTER_PORT = 18796;
const APP_DIR = 'D:\\ServerStack\\agent2api';
const DATA_DIR = 'D:\\ServerStack\\agent2api-data';
const PKGS_DIR = 'D:\\ServerStack\\_pkgs';
const BACKUPS_ROOT = 'D:\\ServerStack\\_deploy-backups';
/** 网关管理接口的凭据：Router 凭据文件里的这一行 */
const GATEWAY_KEY_FILE = 'D:\\ServerStack\\router-app\\server\\gateway-api.key';
const GATEWAY_KEY_NAME = 'AGENT2API_API_KEY';

/** 官方服务端包与发布源 */
const RELEASE_REPO = 'aimod-cc/Agent2API';
const ASSET_NAME = 'agent2api-server-windows-amd64.zip';

/** 系统自带工具绝对路径（避免 PATH 漂移） */
const POWERSHELL_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

/** 准备阶段要求备份盘至少有这么多 GB 空闲（程序文件约 70MB + 数据库三件约 200MB） */
const MIN_FREE_GB = 1;

/**
 * 各阶段远程调用超时。切换阶段按最坏情况给：正常验收各段等待相加约 10 分钟，
 * 失败后还要走一遍还原（再约 6 分钟），Node 这边不能比远端先放弃。
 */
const TIMEOUT_MS = {
    status: 5 * 60 * 1000,
    prepare: 20 * 60 * 1000,
    switch: 30 * 60 * 1000,
    rollback: 15 * 60 * 1000,
    patch: 15 * 60 * 1000
};

/** 退出码：0 成功；1 失败（未改动或现场未知）；2 失败且脚本已自动还原旧版本 */
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_ROLLED_BACK = 2;

/** 解析命令行开关：只认白名单参数，未知参数直接报错防止拼错被忽略 */
function parseArgs(argv) {
    const opts = {
        help: false,
        apply: false,
        rollback: false,
        withDb: false,
        noIconPatch: false,
        patchIcons: false,
        version: '',
        backupName: '',
        credFile: DEFAULT_CRED_FILE
    };
    for (const arg of argv) {
        if (arg === '--apply') {
            opts.apply = true;
        } else if (arg === '--rollback') {
            opts.rollback = true;
        } else if (arg === '--with-db') {
            opts.withDb = true;
        } else if (arg === '--no-icon-patch') {
            opts.noIconPatch = true;
        } else if (arg === '--patch-icons') {
            opts.patchIcons = true;
        } else if (arg.startsWith('--version=')) {
            const raw = arg.slice('--version='.length).trim();
            const bare = raw.replace(/^v/, '');
            if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(bare)) {
                throw new Error(`--version 格式不对：${raw}（应形如 3.7.6）`);
            }
            opts.version = bare;
        } else if (arg.startsWith('--backup=')) {
            const name = arg.slice('--backup='.length).trim();
            if (!/^(gateway|ui-icon-patch)-[0-9A-Za-z.\-]+$/.test(name)) {
                throw new Error(`--backup 格式不对：${name}（应为 gateway-<版本>-<时间戳> 或 ui-icon-patch-<时间戳> 目录名）`);
            }
            opts.backupName = name;
        } else if (arg.startsWith('--cred=')) {
            opts.credFile = arg.slice('--cred='.length);
        } else if (arg === '--help' || arg === '-h') {
            opts.help = true;
        } else {
            throw new Error(`不认识的参数：${arg}（支持 --apply / --rollback / --with-db / --version= / --backup= / --cred= / --no-icon-patch / --patch-icons）`);
        }
    }
    if (opts.withDb && !opts.rollback) {
        throw new Error('--with-db 只能与 --rollback 一起用');
    }
    if (opts.backupName !== '' && !opts.rollback) {
        throw new Error('--backup= 只能与 --rollback 一起用');
    }
    if (opts.withDb && opts.patchIcons) {
        throw new Error('--patch-icons 只动 ui 目录，不支持 --with-db');
    }
    if (opts.noIconPatch && opts.rollback) {
        throw new Error('--no-icon-patch 只用于升级，不能与 --rollback 一起用');
    }
    if (opts.noIconPatch && opts.patchIcons) {
        throw new Error('--no-icon-patch 与 --patch-icons 不能一起用');
    }
    if (opts.patchIcons && opts.version !== '') {
        throw new Error('--patch-icons 针对当前线上的 ui，不支持 --version');
    }
    if (!opts.patchIcons && opts.backupName.startsWith('ui-icon-patch-')) {
        throw new Error('ui-icon-patch-* 备份请用 --patch-icons --rollback 还原');
    }
    return opts;
}

/**
 * PowerShell 脚本必须是纯 ASCII：PowerShell 5.1 对无 BOM 文件按系统 ANSI 代码页解析，
 * 一个中文字符就可能把引号配错、报「缺少右}」。每次运行前查一遍，报错时指出是哪个文件。
 */
function assertAsciiScripts() {
    const names = ['remote-common.ps1', 'invoke-remote.ps1', 'status.ps1', 'prepare.ps1', 'switch.ps1', 'rollback.ps1', 'patch.ps1'];
    for (const name of names) {
        const scriptPath = path.join(PS_DIR, name);
        const text = fs.readFileSync(scriptPath, 'utf8');
        for (let i = 0; i < text.length; i++) {
            if (text.charCodeAt(i) > 127) {
                throw new Error(`${name} 含非 ASCII 字符（偏移 ${i}），PowerShell 5.1 会解析错；ps/ 下的脚本只允许纯 ASCII`);
            }
        }
    }
}

/** 每个阶段都要带的远端参数：主机、凭据、服务名与各目录 */
function baseConfig(opts) {
    return {
        computerName: LAPTOP_COMPUTER,
        credFile: opts.credFile,
        service: GATEWAY_SERVICE,
        port: GATEWAY_PORT,
        routerPort: ROUTER_PORT,
        appDir: APP_DIR,
        dataDir: DATA_DIR,
        pkgsDir: PKGS_DIR,
        backupsRoot: BACKUPS_ROOT,
        keyFile: GATEWAY_KEY_FILE,
        keyName: GATEWAY_KEY_NAME
    };
}

/** 取输出最后一行并按 JSON 解析；远端脚本保证结果只占一行 */
function parseLastJson(text) {
    const lines = String(text).split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    if (lines.length === 0) {
        throw new Error('输出为空');
    }
    return JSON.parse(lines[lines.length - 1]);
}

/** 远端回的空数组经过 WinRM 反序列化可能变成 null，统一成数组再用 */
function asArray(value) {
    if (Array.isArray(value)) {
        return value;
    }
    return [];
}

/**
 * 版本比较：只比前三段数字，返回 1（a 比 b 新）/ 0（相同）/ -1（a 比 b 旧）。
 * 预发布后缀（-beta.1 之类）不参与比较。
 */
function compareVersions(a, b) {
    const partsA = splitVersion(a);
    const partsB = splitVersion(b);
    for (let i = 0; i < 3; i++) {
        if (partsA[i] > partsB[i]) {
            return 1;
        }
        if (partsA[i] < partsB[i]) {
            return -1;
        }
    }
    return 0;
}

/** 把版本号拆成三个数字的数组，拆不出的段按 0 */
function splitVersion(version) {
    const head = String(version).split('-')[0];
    const parts = head.split('.');
    const out = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
        const n = Number.parseInt(parts[i], 10);
        if (Number.isFinite(n)) {
            out[i] = n;
        }
    }
    return out;
}

/**
 * 在笔记本上执行一个阶段脚本并返回它的 JSON 结果。
 * 阶段脚本自己出错时会以非零退出码结束并照样回一行 JSON，所以先解析输出、再看待不要抛异常。
 */
async function runRemotePhase(phase, cfg, timeoutMs) {
    const scriptPath = path.join(PS_DIR, `${phase}.ps1`);
    const commonText = fs.readFileSync(path.join(PS_DIR, 'remote-common.ps1'), 'utf8');
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-gateway-upgrade-'));
    const cfgPath = path.join(workDir, 'cfg.json');
    const payload = { remoteCommon: commonText, ...cfg };
    fs.writeFileSync(cfgPath, JSON.stringify(payload), 'utf8');
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-CfgJsonPath', cfgPath];
    let stdout = '';
    let failure = null;
    try {
        const res = await execFileAsync(POWERSHELL_EXE, args, {
            encoding: 'utf8',
            timeout: timeoutMs,
            maxBuffer: 16 * 1024 * 1024
        });
        stdout = res.stdout;
    } catch (err) {
        if (err && typeof err.stdout === 'string') {
            stdout = err.stdout;
        }
        failure = err;
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }

    let parsed = null;
    try {
        parsed = parseLastJson(stdout);
    } catch (err) {
        parsed = null;
    }
    if (parsed !== null) {
        return parsed;
    }
    if (failure && failure.killed) {
        throw new Error(`远程调用超时（${Math.round(timeoutMs / 1000)} 秒）：${phase}`);
    }
    let detail = '';
    if (failure) {
        if (typeof failure.stderr === 'string') {
            detail = failure.stderr.trim();
        }
        if (detail === '' && typeof failure.message === 'string') {
            detail = failure.message;
        }
    }
    if (detail === '') {
        detail = stdout.trim();
    }
    throw new Error(`远程脚本没有返回结果（${phase}）：${detail.slice(0, 1500)}`);
}

/** 哈希缩写：前 8 位…后 5 位 */
function shortSha(sha) {
    const text = String(sha);
    if (text.length <= 20) {
        return text;
    }
    return `${text.slice(0, 8)}…${text.slice(-5)}`;
}

/** 布尔值转人话 */
function flagText(value, yes, no) {
    if (value === true) {
        return yes;
    }
    return no;
}

/** 打印只看模式的现状 */
function printStatus(status) {
    console.log(`[只看] 笔记本 ${status.computer} · 网关服务 ${GATEWAY_SERVICE}`);
    console.log(`  服务：${status.serviceStatus}（${status.startType}）｜${GATEWAY_PORT} 监听 PID=${status.listenPid}`);
    console.log(`  当前版本：${status.panelVersion}｜exe SHA256 ${shortSha(status.exeSha)}｜ui ${status.uiFileCount} 个文件`);
    const packs = asArray(status.packs);
    const pending = asArray(status.pendingPacks);
    console.log(`  账号：${status.accountCount}｜插件 ${packs.length} 个（host.ready=${status.hostReady}，未就绪 ${pending.length}）`);
    console.log(`  Router /healthz：${flagText(status.routerHealthOk, 'ok', '异常')}｜备份盘可用 ${status.freeGB} GB`);
    const backups = asArray(status.backups);
    let backupLine = `  已有网关备份 ${backups.length} 份`;
    if (backups.length > 0) {
        backupLine += `，最近：${backups[0]}`;
    }
    console.log(backupLine);
    if (status.apiError !== '') {
        console.log(`  ⚠ 网关接口读取报错：${status.apiError}`);
    }
    if (status.keyFound !== true) {
        console.log(`  ⚠ 没读到网关凭据（${GATEWAY_KEY_FILE} 里的 ${GATEWAY_KEY_NAME}），执行升级要用它验收插件与账号`);
    }
}

/** 打印目标版本与当前版本的关系 */
function printRelease(status) {
    const release = status.release;
    if (release === null || release === undefined) {
        console.log(`  目标版本：读取失败（${status.releaseError}）`);
        return;
    }
    const current = String(status.panelVersion);
    const target = String(release.version);
    let relation = '';
    if (target === current) {
        relation = '已是该版本';
    } else if (compareVersions(target, current) > 0) {
        relation = '有新版本';
    } else {
        relation = '目标不比当前新（属于降级或换版本）';
    }
    let kind = '正式版';
    if (release.prerelease === true) {
        kind = '预发布版';
    }
    console.log(`  目标版本：${target}（${release.tag}，${kind}，${release.publishedAt} 发布）→ ${relation}`);
    console.log(`  官方包：${ASSET_NAME}，${release.zipSize} 字节，SHA256 ${shortSha(release.expectedSha)}`);
}

/** 打印切换阶段的结果并给出退出码 */
function printSwitchResult(result, backupDir, currentVersion) {
    if (result.ok === true) {
        console.log('[3/3] 验收通过');
        console.log(`  ${GATEWAY_PORT} 监听 PID：${result.listenPidBefore} → ${result.listenPidAfter}`);
        console.log(`  版本：${currentVersion} → ${result.panelVersion}｜/health ok`);
        console.log(`  插件：host.ready=${result.hostReady}，${result.packCount} 个全部就绪｜账号：${result.accountCountBefore} → ${result.accountCountAfter}`);
        console.log(`  Router /healthz：${flagText(result.routerHealthOk, 'ok', '异常（Router 会退避重试，稍后再看；仍异常查 router-out.log）')}`);
        console.log(`  用时 ${result.seconds} 秒。要退回上一版：node ${SELF} --rollback --apply`);
        return EXIT_OK;
    }
    console.log(`升级失败（阶段 ${result.stage}）：${result.error}`);
    if (result.rolledBack === true) {
        console.log(`  已自动还原旧版本并重新启动：当前版本 ${result.rollbackVersion}，${GATEWAY_PORT} 监听 PID=${result.listenPidAfter}。`);
        console.log(`  备份目录：${backupDir}`);
        return EXIT_ROLLED_BACK;
    }
    if (result.serviceTouched === true) {
        console.log('  ⚠ 自动还原没有成功，网关可能没在运行。立刻处理：');
        console.log(`    1) 不带参数运行 node ${SELF} 看版本与 PID`);
        console.log(`    2) 服务没在跑：node ${SELF} --rollback --apply --with-db --backup=${path.basename(backupDir)}`);
        if (result.rollbackError !== '') {
            console.log(`  还原报错：${result.rollbackError}`);
        }
        console.log(`  备份目录：${backupDir}`);
        return EXIT_FAILED;
    }
    console.log('  失败发生在停服之前，网关没有被改动，仍在运行。');
    return EXIT_FAILED;
}

/** 图标补丁子项的中文说明 */
const ICON_ITEM_LABELS = {
    'alias-trae-cn': 'Trae CN 图标映射（内置别名）',
    'alias-trae-global': 'Trae Global 图标映射（内置别名）',
    'alias-opencode-go': 'OpenCode Go 图标映射（内置别名）',
    'plugin-suffix': '-plugin 冲突 id 回退内置图标（如 zcode-plugin → zcode.png）',
    'custom-preset': '自定义渠道预设图标兜底（presetKey / baseUrl 匹配预设）',
    'kimi': 'Kimi 域名兜底（api.kimi.com → kimi-code.png）'
};

/** 把子项 id 列表翻译成人话并用顿号连接 */
function formatIconItems(items) {
    const list = asArray(items);
    if (list.length === 0) {
        return '无';
    }
    const labels = [];
    for (const id of list) {
        const key = String(id);
        if (Object.prototype.hasOwnProperty.call(ICON_ITEM_LABELS, key)) {
            labels.push(ICON_ITEM_LABELS[key]);
        } else {
            labels.push(key);
        }
    }
    return labels.join('；');
}

/** 插件卡片图标补丁状态的中文说明 */
const PLUGIN_ICON_LABELS = {
    patched: '插件卡片图标兜底已注入（官方图标优先，缺失时按渠道 id 回退内置图标）',
    'already-patched': '插件卡片图标兜底已存在（幂等跳过）',
    'skipped-no-chunk': '本次 ui 没有插件页 chunk，跳过插件卡片图标兜底',
    'official-already-complete': '官方已具备全部图标兜底，不改动任何 ui 文件'
};

/** 打印一次图标补丁检查 / 执行摘要 */
function printIconPatchSummary(patch, indent) {
    if (patch === null || patch === undefined) {
        return;
    }
    const pad = String(indent);
    const statusText = String(patch.status);
    if (statusText === 'disabled') {
        console.log(`${pad}图标补丁：已按参数关闭（--no-icon-patch）`);
        return;
    }
    if (statusText === 'rebuild-from-official') {
        console.log(`${pad}图标补丁状态：rebuild-from-official（检测到旧版原地改引用补丁）`);
        console.log(`${pad}处理方式：从当前版本官方原版 ui 重打级联新文件名补丁，旧 chunk 全部原样保留（旧缓存请求不再 404）`);
        return;
    }
    console.log(`${pad}图标补丁状态：${statusText}｜chunk ${patch.chunkOldName} → ${patch.chunkNewName}`);
    console.log(`${pad}本次补丁项：${formatIconItems(patch.appliedItems)}`);
    console.log(`${pad}官方已具备而跳过项：${formatIconItems(patch.skippedOfficialItems)}`);
    const pluginStatus = String(patch.pluginPatchStatus ?? '');
    if (pluginStatus !== '') {
        const pluginLabel = PLUGIN_ICON_LABELS[pluginStatus] ?? pluginStatus;
        const pluginChunk = String(patch.pluginChunkOldName ?? '');
        const pluginNew = String(patch.pluginChunkNewName ?? '');
        if (pluginStatus === 'patched') {
            console.log(`${pad}插件卡片图标兜底：${pluginLabel}｜chunk ${pluginChunk} → ${pluginNew}｜命中 ${String(patch.pluginPatchSiteCount ?? 0)} 处图标字段`);
        } else {
            console.log(`${pad}插件卡片图标兜底：${pluginLabel}`);
        }
    }
    if (statusText === 'official-already-complete') {
        console.log(`${pad}官方已具备全部图标兜底，不改动任何 ui 文件。`);
    } else if (patch.plannedChange === true) {
        console.log(`${pad}级联改名 chunk ${asArray(patch.renamedChunks).length} 个，写出新文件 / 更新固定入口共 ${patch.updatedRefCount} 个（旧 chunk 原样保留，普通 F5 生效）`);
    }
}

/** 升级流程：只看 → （--apply）准备 → 切换 */
async function runUpgrade(opts) {
    const base = baseConfig(opts);
    const statusCfg = { ...base, wantVersion: opts.version, releaseRepo: RELEASE_REPO, assetName: ASSET_NAME };
    const status = await runRemotePhase('status', statusCfg, TIMEOUT_MS.status);
    if (status.ok !== true) {
        throw new Error(`读取笔记本网关状态失败（${status.stage}）：${status.error}`);
    }
    printStatus(status);
    printRelease(status);
    console.log('  只看模式：没有改动笔记本上的任何文件。');

    const release = status.release;
    if (release === null || release === undefined) {
        if (opts.apply) {
            throw new Error(`拿不到发布信息，无法执行：${status.releaseError}`);
        }
        return EXIT_OK;
    }
    const currentVersion = String(status.panelVersion);
    const targetVersion = String(release.version);
    if (targetVersion === currentVersion) {
        console.log(`  当前已是 ${targetVersion}，无需升级。`);
        console.log(`  想给当前线上的 ui 单独打图标补丁：node ${SELF} --patch-icons（先看预演，确认后加 --apply）。`);
        return EXIT_OK;
    }
    let versionArg = '';
    if (opts.version !== '') {
        versionArg = ` --version=${opts.version}`;
    }
    if (!opts.apply) {
        console.log('  升级会停服约 1～2 分钟，期间经 Router 的请求会失败重试（Router 有退避，不用管）。');
        console.log('  动手前先按 SKILL.md 第五节核对三件事：库表结构 / 插件协议版本 / Router 依赖的网关接口。');
        console.log(`  核对无误后执行：node ${SELF} --apply${versionArg}`);
        return EXIT_OK;
    }

    if (status.keyFound !== true) {
        throw new Error('没读到网关凭据，无法在起服后验收插件与账号；先核对 Router 的 gateway-api.key');
    }
    if (status.serviceStatus !== 'Running') {
        throw new Error(`网关服务当前是 ${status.serviceStatus}，升级要求它在运行；先查清为什么停了`);
    }
    if (status.listenPid <= 0) {
        throw new Error(`${GATEWAY_PORT} 没有进程在监听，先查清原因`);
    }
    if (Number(status.freeGB) < MIN_FREE_GB) {
        throw new Error(`备份盘只剩 ${status.freeGB} GB，放不下程序文件与数据库备份`);
    }

    console.log('[1/3] 准备：下载并校验官方包、解压、打图标补丁（除非 --no-icon-patch）、备份程序文件（不影响服务）');
    const prepareCfg = {
        ...base,
        targetVersion: targetVersion,
        zipUrl: release.zipUrl,
        zipSize: release.zipSize,
        expectedSha: release.expectedSha,
        assetName: ASSET_NAME,
        iconPatch: !opts.noIconPatch
    };
    const prepared = await runRemotePhase('prepare', prepareCfg, TIMEOUT_MS.prepare);
    if (prepared.ok !== true) {
        let hint = '';
        if (prepared.stage === 'icon-patch') {
            hint = '（图标补丁检查未通过，未停服、线上未改；可核对上游新写法，或显式加 --no-icon-patch 跳过补丁升级）';
        }
        throw new Error(`准备阶段失败（${prepared.stage}），网关未受影响${hint}：${prepared.error}`);
    }
    let reusedText = '';
    if (prepared.reused === true) {
        reusedText = '，沿用已下载的包';
    }
    console.log(`  官方包：${prepared.zipPath}（${prepared.zipSize} 字节，SHA256 ${shortSha(prepared.zipSha)}${reusedText}）`);
    console.log(`  暂存目录：${prepared.stagedDir}（exe ${prepared.stagedExeSize} 字节，SHA256 ${shortSha(prepared.stagedExeSha)}；ui ${prepared.stagedUiCount} 个文件）`);
    printIconPatchSummary(prepared.iconPatch, '  ');
    console.log(`  程序备份：${prepared.backupDir}（${prepared.fromVersion} 的 exe 与 ui，含 manifest.json）`);

    console.log('[2/3] 切换：停服 → 备份数据库 → 替换 → 起服（网关此刻短暂不可用）');
    const switchCfg = {
        ...base,
        targetVersion: targetVersion,
        stagedDir: prepared.stagedDir,
        stagedExeSha: prepared.stagedExeSha,
        stagedUiCount: prepared.stagedUiCount,
        backupDir: prepared.backupDir
    };
    let switched = null;
    try {
        switched = await runRemotePhase('switch', switchCfg, TIMEOUT_MS.switch);
    } catch (err) {
        throw new Error(`切换阶段与笔记本失去联系，现场状态未知。立刻不带参数运行 node ${SELF} 确认版本与 PID；服务没在跑就用 node ${SELF} --rollback --apply --with-db 还原（备份：${prepared.backupDir}）。原始错误：${err.message}`);
    }
    return printSwitchResult(switched, prepared.backupDir, currentVersion);
}

/** 回滚流程：不带 --apply 只预演 */
async function runRollback(opts) {
    const cfg = { ...baseConfig(opts), backupName: opts.backupName, withDb: opts.withDb, apply: opts.apply };
    const result = await runRemotePhase('rollback', cfg, TIMEOUT_MS.rollback);
    let dbArg = '';
    if (opts.withDb) {
        dbArg = ' --with-db';
    }
    let backupArg = '';
    if (opts.backupName !== '') {
        backupArg = ` --backup=${opts.backupName}`;
    }
    if (result.ok !== true) {
        if (result.stage === 'verify') {
            throw new Error(`还原已执行但验收没过：版本 ${result.versionAfter}，/health=${result.healthOk}。立刻不带参数运行 node ${SELF} 确认现场`);
        }
        throw new Error(`回滚失败（${result.stage}）：${result.error}`);
    }
    if (result.dryRun === true) {
        console.log('[只看] 回滚预演，没有改动任何文件');
        console.log(`  将还原：${result.backupDir}`);
        // manifest 里的记录只在新脚本留的备份上有；老备份按目录名解析，单独说明来源
        let originText = '';
        if (result.toVersion !== '') {
            originText = `（这份备份是准备升到 ${result.toVersion} 之前留的，${result.createdAt}）`;
        } else {
            originText = '（这份备份没有 manifest.json，来源版本按目录名解析）';
        }
        console.log(`  版本：当前 ${result.currentVersion} → ${result.fromVersion}${originText}`);
        console.log(`  内容：exe ✓｜ui（${result.uiSource}）✓｜数据库 ${flagText(result.hasDb, '有', '没有')}`);
        if (opts.withDb) {
            console.log('  数据库会一起还原到备份时刻，升级之后产生的请求流水会丢。');
        } else {
            console.log('  只还原程序，数据库保持现状。');
        }
        if (result.sameVersion === true) {
            console.log('  ⚠ 这份备份的来源版本就是当前版本，还原等于原样重装；要退到更早的版本请加 --backup=<目录名>。');
        }
        console.log(`  确认后执行：node ${SELF} --rollback --apply${backupArg}${dbArg}`);
        return EXIT_OK;
    }
    console.log('[回滚] 已还原并重新启动');
    console.log(`  版本：${result.currentVersion} → ${result.versionAfter}｜${GATEWAY_PORT} 监听 PID=${result.listenPid}｜/health ${flagText(result.healthOk, 'ok', '异常')}`);
    console.log(`  数据库：${flagText(result.dbRestored, '已还原到备份时刻', '未动，保持现状')}`);
    return EXIT_OK;
}

/** 单独图标补丁流程（--patch-icons）：默认预演，--apply 执行，--patch-icons --rollback 回滚 ui 备份 */
async function runPatchIcons(opts) {
    const cfg = {
        ...baseConfig(opts),
        apply: opts.apply,
        rollback: opts.rollback,
        backupName: opts.backupName,
        assetName: ASSET_NAME,
        releaseRepo: RELEASE_REPO
    };
    const result = await runRemotePhase('patch', cfg, TIMEOUT_MS.patch);

    if (opts.rollback) {
        if (result.ok !== true) {
            throw new Error(`单独图标补丁回滚失败（${result.stage}）：${result.error}`);
        }
        if (result.dryRun === true) {
            console.log('[只看] 单独图标补丁回滚预演，没有改动任何文件');
            console.log(`  将还原的 ui 备份：${result.backupDir}（只还原 ui，不换 exe、不动数据库）`);
            console.log(`  确认后执行：node ${SELF} --patch-icons --rollback --apply`);
            return EXIT_OK;
        }
        console.log('[单独图标补丁] 已还原 ui 并重启网关');
        console.log(`  版本：${result.panelVersion}｜${GATEWAY_PORT} 监听 PID=${result.listenPidAfter}｜/health ok｜当前补丁存在=${result.patchPresent}`);
        console.log(`  已还原的备份：${result.backupDir}`);
        return EXIT_OK;
    }

    if (result.ok !== true) {
        console.log(`单独图标补丁失败（阶段 ${result.stage}）：${result.error}`);
        if (result.rolledBack === true) {
            console.log(`  已自动把原 ui 还原并起回服务（18795 监听 PID=${result.listenPidAfter}），exe 与数据库未动。`);
            if (result.backupDir) {
                console.log(`  备份目录：${result.backupDir}`);
            }
            return EXIT_ROLLED_BACK;
        }
        if (result.serviceTouched === true) {
            console.log('  ⚠ 自动还原未成功，请立刻运行不带参数的升级脚本查看网关状态，必要时执行：');
            console.log(`    node ${SELF} --patch-icons --rollback --apply`);
            if (result.rollbackError) {
                console.log(`  还原报错：${result.rollbackError}`);
            }
            return EXIT_FAILED;
        }
        console.log('  失败发生在停服之前，线上网关和 ui 均未被改动。');
        if (result.stage === 'check') {
            console.log('  说明：图标补丁先做官方修复检查与唯一锚点校验，检查不过绝不硬打。');
        }
        return EXIT_FAILED;
    }

    if (result.dryRun === true) {
        console.log('[只看] 单独图标补丁预演（针对当前线上 ui，未改任何文件）');
        console.log(`  当前面板版本：${result.currentVersion}`);
        if (result.skipped) {
            printIconPatchSummary(result.patch, '  ');
            console.log('  无需改动：不执行补丁、也不会重启服务。');
            return EXIT_OK;
        }
        if (result.legacyRebuild === true) {
            console.log('  ⚠ 检测到线上存在旧版原地改引用补丁：旧浏览器缓存的普通刷新会请求已删除的旧 chunk 而 404。');
        }
        printIconPatchSummary(result.patch, '  ');
        console.log('  执行时只会短暂停服替换 ui（不换 exe、不动数据库），失败自动还原 ui。');
        console.log(`  确认后执行：node ${SELF} --patch-icons --apply`);
        return EXIT_OK;
    }

    if (result.skipped === true) {
        console.log('[单独图标补丁] 跳过执行（无需补丁或官方已修好），未停服、未改文件');
        printIconPatchSummary(result.patch, '  ');
        return EXIT_OK;
    }
    console.log('[单独图标补丁] 已打补丁并通过验收');
    if (result.legacyRebuild === true) {
        console.log('  已从当前版本官方原版 ui 重打为级联新文件名补丁（旧缓存引用不再 404）。');
    }
    console.log(`  ${GATEWAY_PORT} 监听 PID：${result.listenPidBefore} → ${result.listenPidAfter}｜面板版本 ${result.panelVersion}（未换版本）｜/health ok`);
    console.log(`  插件：host.ready=${result.hostReady}，${result.packCount} 个全部就绪｜Router /healthz：${flagText(result.routerHealthOk, 'ok', '异常（Router 会退避重试）')}`);
    printIconPatchSummary(result.patch, '  ');
    console.log(`  ui 备份：${result.backupDir}`);
    console.log(`  用时 ${result.seconds} 秒。浏览器按 F5 即可看到图标（无需清缓存）。`);
    console.log(`  退回原 ui：node ${SELF} --patch-icons --rollback --apply`);
    return EXIT_OK;
}

/** 打印用法 */
function printUsage() {
    const lines = [
        '用法（在仓库根目录执行）：',
        `  node ${SELF}                                  只看：当前版本 / 目标版本 / PID / 服务状态`,
        `  node ${SELF} --apply                          升到最新正式版（默认在停服前打图标补丁）`,
        `  node ${SELF} --apply --version=3.7.6          升（或退）到指定版本`,
        `  node ${SELF} --apply --no-icon-patch          升级但不打图标补丁`,
        `  node ${SELF} --patch-icons                    只读预演：给当前线上 ui 打图标补丁前的检查报告`,
        `  node ${SELF} --patch-icons --apply            给当前线上 ui 单独打补丁（不换 exe、不动数据库）`,
        `  node ${SELF} --patch-icons --rollback         预演回滚单独补丁的 ui`,
        `  node ${SELF} --patch-icons --rollback --apply 还原单独补丁前的 ui（只动 ui）`,
        `  node ${SELF} --rollback                       看会还原哪一份网关备份（gateway-*）`,
        `  node ${SELF} --rollback --apply               只还原程序（exe 与 ui），数据库不动`,
        `  node ${SELF} --rollback --apply --with-db     连数据库一起还原`,
        '可选：--backup=<目录名> 指定备份；--cred=<路径> 指定 WinRM 凭据文件'
    ];
    for (const line of lines) {
        console.log(line);
    }
}

/** 主流程，返回退出码 */
async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help === true) {
        printUsage();
        return EXIT_OK;
    }
    assertAsciiScripts();
    if (opts.patchIcons) {
        return await runPatchIcons(opts);
    }
    if (opts.rollback) {
        return await runRollback(opts);
    }
    return await runUpgrade(opts);
}

/** 只有被直接执行时才跑主流程；被 import 时只导出函数（自测与外部复用） */
function isEntryPoint() {
    const entry = process.argv[1];
    if (typeof entry !== 'string') {
        return false;
    }
    return path.resolve(entry) === fileURLToPath(import.meta.url);
}

export { parseArgs, baseConfig, runRemotePhase, compareVersions, TIMEOUT_MS, ICON_ITEM_LABELS };

if (isEntryPoint()) {
    main().then((code) => {
        process.exitCode = code;
    }).catch((err) => {
        let msg = String(err);
        if (err && err.message) {
            msg = String(err.message);
        }
        console.error(`网关升级脚本失败：${msg}`);
        process.exitCode = EXIT_FAILED;
    });
}
