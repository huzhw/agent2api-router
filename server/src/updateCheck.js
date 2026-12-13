import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * 上游更新检测：给「各自 clone 部署」的其他实例提个醒。
 *
 * 本地不 pull 就不会有新提交，自动叠版本也看不到变化；所以这里主动问一次上游：
 * - git ls-remote 拿 origin/master 最新 hash（只读，不改本地 .git）；
 * - 用 git merge-base --is-ancestor 判断方向：
 *   上游是本地祖先 → 本地领先（架构师有未推送提交），不提示；
 *   否则 → 落后或分叉，页面提示「上游有新代码，拉取后重新构建并重启」。
 *
 * NSSM 以 LocalSystem 跑服务，PATH 里没有 Git：必须用绝对路径调 git.exe，
 * 路径从 config.git.path 读，没配就探测常见安装位置；都找不到就禁用检测并记日志，绝不误报。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根：server/src → server → 仓库根 */
const REPO_ROOT = path.resolve(__dirname, '../..');

/** 首次检查延迟：启动 5 分钟后，避开启动期的全量同步 */
const FIRST_DELAY_MS = 5 * 60 * 1000;
/** 检查间隔：6 小时一次，够及时也不打扰 GitHub */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** git 命令超时：GitHub 直连不稳，10 秒拿不到就放弃 */
const GIT_TIMEOUT_MS = 10 * 1000;

/** 常见 Git for Windows 安装位置（cmd 版更稳，bin 版兜底）。 */
const GIT_CANDIDATES = [
    'F:\\Program Files (x86)\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    'F:\\Program Files (x86)\\Git\\bin\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
    'C:\\Program Files (x86)\\Git\\bin\\git.exe'
];

const execFileAsync = promisify(execFile);

/**
 * 用 `where git` 探测 PATH 上的 git.exe：先于候选表，能跟上本机 PATH 变化。
 * 输出可能多行（先 ucrt64/bin 再 cmd），取第一行并去掉 CR；返回空串表示没找到。
 *
 * @returns {string} git.exe 绝对路径；探测失败返回空串
 */
function detectGitOnPath() {
    let stdout = '';
    try {
        stdout = execFileSync('where', ['git'], {
            encoding: 'utf8',
            timeout: 3000,
            windowsHide: true
        });
    } catch {
        // where 找不到时退出码非 0（也会进 catch），按没找到处理
        return '';
    }
    const firstLine = String(stdout).split(/\r?\n/).find(line => line.trim());
    if (!firstLine) {
        return '';
    }
    const candidate = firstLine.trim();
    // 只认 .exe：where 也可能匹配到 git.cmd / git-bash 之类的壳，execFile 直接用会失败
    if (!/\.exe$/i.test(candidate)) {
        return '';
    }
    if (!existsSync(candidate)) {
        return '';
    }
    return candidate;
}

/**
 * 创建上游更新检测器。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（读 git.path / git.remote / git.branch）
 * @param {(scope: string, message: string) => void} [options.logLine] 日志函数
 */
export function createUpdateCheck({ config, logLine = () => {} }) {
    const configuredPath = String(config?.git?.path ?? '').trim();
    // 探测顺序：显式配置 > `where git`（跟本机 PATH）> 常见安装位置候选表；都没有就禁用检测
    let gitPath = '';
    if (configuredPath) {
        gitPath = configuredPath;
    } else {
        gitPath = detectGitOnPath();
        if (!gitPath) {
            const found = GIT_CANDIDATES.find(candidate => existsSync(candidate));
            if (found) {
                gitPath = found;
            }
        }
    }
    const remote = String(config?.git?.remote ?? 'origin');
    const branch = String(config?.git?.branch ?? 'master');

    /** 最近一次检测结果：只在内存，不落库 */
    let state = {
        enabled: Boolean(gitPath),
        localHash: '',
        upstreamHash: '',
        behind: false,
        checkedAt: 0,
        lastError: ''
    };
    let timer = null;
    /** 下一轮真实触发时刻：排程链挂定时器时写入（手动触发不影响它） */
    let scheduledAt = 0;
    /** 正在检查：手动与定时共用，撞上就跳过（git 命令不叠着跑） */
    let running = false;

    /** 跑一条 git 只读命令，返回 trim 后的 stdout。 */
    async function runGit(args) {
        const { stdout } = await execFileAsync(gitPath, ['-C', REPO_ROOT, ...args], {
            timeout: GIT_TIMEOUT_MS,
            windowsHide: true,
            maxBuffer: 1024 * 1024
        });
        return stdout.trim();
    }

    /**
     * 检测一次：本地 HEAD vs 上游分支最新提交。
     * 网络 / 权限失败只记 lastError，behind 保持上次已知值，避免网络抖动反复弹提示。
     */
    async function check() {
        if (!gitPath) {
            return state;
        }
        if (running) {
            return state;
        }
        running = true;
        try {
            const localHash = await runGit(['rev-parse', 'HEAD']);
            const remoteLine = await runGit(['ls-remote', remote, `refs/heads/${branch}`]);
            const upstreamHash = (remoteLine.split(/\s+/)[0] ?? '').trim();

            let behind = false;
            if (upstreamHash && upstreamHash !== localHash) {
                // 本地有没有上游这个提交对象：没有 = 肯定没拉取，直接判落后
                let hasObject = true;
                try {
                    await runGit(['cat-file', '-e', `${upstreamHash}^{commit}`]);
                } catch {
                    hasObject = false;
                }
                if (!hasObject) {
                    behind = true;
                } else {
                    try {
                        await runGit(['merge-base', '--is-ancestor', upstreamHash, 'HEAD']);
                        // 退出 0：上游是本地祖先 → 本地领先（未推送），不提示
                        behind = false;
                    } catch (error) {
                        if (error?.code === 1) {
                            // 退出 1：上游对象在本地，但不在 HEAD 祖先链 → 落后或分叉
                            behind = true;
                        } else {
                            throw error;
                        }
                    }
                }
            }

            state = {
                enabled: true,
                localHash,
                upstreamHash,
                behind,
                checkedAt: Date.now(),
                lastError: ''
            };
            logLine('update', `上游检测：本地 ${localHash.slice(0, 7)} / 上游 ${upstreamHash.slice(0, 7)} · ${behind ? '有新代码待拉取' : '已是最新'}`);
        } catch (error) {
            state = {
                ...state,
                checkedAt: Date.now(),
                lastError: String(error?.message ?? error)
            };
            logLine('update', `上游检测失败：${state.lastError}`);
        } finally {
            running = false;
        }
        return state;
    }

    /**
     * 手动立即检查一次（页面「定时任务」页的「立即跑」）。
     * 只回「有没有启动」不 await：git ls-remote 打 GitHub 最慢 10 秒，页面不该为此等回包。
     * 正在检查就回 running，不排队、不叠跑。
     */
    function runNow() {
        if (!gitPath) {
            return { ok: false, reason: 'disabled' };
        }
        if (running) {
            return { ok: false, reason: 'running' };
        }
        check().catch(() => {});
        return { ok: true, reason: 'started' };
    }

    /**
     * 启动：5 分钟后查一次，之后每 6 小时一次。
     * 用自排程链而不是 setInterval：真实触发时刻记进 scheduledAt，页面「下次预计」读它；
     * 手动触发不会带偏这个时刻。
     */
    function start() {
        if (timer) {
            return;
        }
        if (!gitPath) {
            logLine('update', '未找到 git.exe（config.json 的 git.path 可指定），上游更新检测已禁用');
            return;
        }
        logLine('update', `上游检测已启动（${gitPath}），首次 5 分钟后检查`);
        const arm = (delayMs) => {
            scheduledAt = Date.now() + delayMs;
            timer = setTimeout(() => {
                check()
                    .catch(() => {})
                    .finally(() => arm(CHECK_INTERVAL_MS));
            }, delayMs);
            timer.unref?.();
        };
        arm(FIRST_DELAY_MS);
    }

    /** 停止定时器（测试 / 优雅关闭用）。 */
    function stop() {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    }

    /** 接口展示用状态。 */
    function status() {
        return { ...state, running, intervalSec: Math.floor(CHECK_INTERVAL_MS / 1000) };
    }

    /** 「定时任务」页的任务行数据。 */
    function task() {
        let lastDetail = '尚未检查';
        if (!state.enabled) {
            lastDetail = '未找到 git.exe，检测已禁用';
        } else if (state.lastError) {
            lastDetail = state.lastError;
        } else if (state.checkedAt) {
            lastDetail = state.behind ? '上游有新代码待拉取' : '已是最新';
        }

        return {
            label: '上游更新检测',
            desc: '检查 GitHub 上游仓库是否有新代码',
            descDetail: `每 6 小时对比本地 HEAD 与 ${remote}/${branch}；上游领先时顶栏提示拉取代码（git pull → 构建 → 重启）`,
            source: `${remote}/${branch}`,
            /** 任务类型：只跑 git ls-remote 比对，不碰网关 */
            kind: '外部检测',
            intervalSec: Math.floor(CHECK_INTERVAL_MS / 1000),
            lastAt: state.checkedAt,
            lastMs: null,
            lastOk: state.checkedAt ? !state.lastError : null,
            lastDetail,
            /** 下次时刻读排程链挂的真实触发时刻：手动跑一次不会把「下次预计」带偏 */
            nextAt: scheduledAt,
            /** 正在跑（页面「立即跑」按钮置灰用） */
            running,
            runs: []
        };
    }

    return { start, stop, check, runNow, status, task };
}
