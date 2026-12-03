import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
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
 * 创建上游更新检测器。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（读 git.path / git.remote / git.branch）
 * @param {(scope: string, message: string) => void} [options.logLine] 日志函数
 */
export function createUpdateCheck({ config, logLine = () => {} }) {
    const configuredPath = String(config?.git?.path ?? '').trim();
    const gitPath = configuredPath || GIT_CANDIDATES.find(candidate => existsSync(candidate)) || '';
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
    /** 启动时刻：首次检查还没跑时，任务行用它算下次时刻 */
    let startedAt = 0;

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
        }
        return state;
    }

    /** 启动：5 分钟后查一次，之后每 6 小时一次。 */
    function start() {
        if (timer) {
            return;
        }
        if (!gitPath) {
            logLine('update', '未找到 git.exe（config.json 的 git.path 可指定），上游更新检测已禁用');
            return;
        }
        logLine('update', `上游检测已启动（${gitPath}），首次 5 分钟后检查`);
        startedAt = Date.now();
        const firstDelay = setTimeout(() => {
            check().catch(() => {});
        }, FIRST_DELAY_MS);
        firstDelay.unref?.();
        timer = setInterval(() => {
            check().catch(() => {});
        }, CHECK_INTERVAL_MS);
        timer.unref?.();
    }

    /** 停止定时器（测试 / 优雅关闭用）。 */
    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    /** 接口展示用状态。 */
    function status() {
        return { ...state, intervalSec: Math.floor(CHECK_INTERVAL_MS / 1000) };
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

        let nextAt = 0;
        if (startedAt) {
            if (state.checkedAt) {
                nextAt = state.checkedAt + CHECK_INTERVAL_MS;
            } else {
                nextAt = startedAt + FIRST_DELAY_MS;
            }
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
            nextAt,
            runs: []
        };
    }

    return { start, stop, check, status, task };
}
