import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './config.js';

/**
 * 更新日志（迭代版本）：管理台「更新日志」页的数据源。
 *
 * 做法与日报管家一致：
 * - 表 router_iter_log 存每个版本的发布日期、条目与来源提交；
 * - 每天 12:00（北京时间）读一次 .git/logs/HEAD，把基线之后的新提交合并成一条版本记录，
 *   版本号按 v1.x 自动递增；
 * - 首次运行只记基线、不回溯历史（否则一上来会把全部既有提交叠成一条巨型记录）；
 * - 页面上可手动「立即收录」，也可删除误录记录。
 *
 * 表落在 daily_panel 库、router_ 前缀内，符合「Router 只写 router_* 表」的边界。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根：server/src → server → 仓库根 */
const REPO_ROOT = path.resolve(__dirname, '../..');
/** 收录基线（已收到哪个提交）：独立小文件，不进 git */
const SYNC_HEAD_FILE = path.join(DATA_DIR, '.iterSyncHead');

/** 调度 tick：每 15 分钟看一次到没到 12 点 */
const TICK_MS = 15 * 60 * 1000;
/** 每天几点自动收录（北京时间，24 小时制） */
const RUN_HOUR = 12;
/** 北京时区偏移（毫秒） */
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS router_iter_log (
    id BIGINT UNSIGNED AUTO_INCREMENT COMMENT '主键',
    version VARCHAR(32) NOT NULL COMMENT '迭代版本号，如 v1.2',
    release_date DATE NOT NULL COMMENT '发布日期',
    items TEXT NOT NULL COMMENT '本次迭代条目（换行分隔）',
    note VARCHAR(255) DEFAULT NULL COMMENT '备注',
    source_commit VARCHAR(40) DEFAULT NULL COMMENT '自动收录来源提交 hash',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
    PRIMARY KEY (id),
    KEY idx_router_iter_version (version),
    KEY idx_router_iter_commit (source_commit)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='迭代记录表'`;

/** 补零：2 位数字。 */
function pad2(value) {
    return String(value).padStart(2, '0');
}

/** 北京时间的「日期 + 小时」，定时判断用（不依赖本机时区设置）。 */
function beijingClock() {
    const bj = new Date(Date.now() + BEIJING_OFFSET_MS);
    return {
        date: `${bj.getUTCFullYear()}-${pad2(bj.getUTCMonth() + 1)}-${pad2(bj.getUTCDate())}`,
        hour: bj.getUTCHours()
    };
}

/** 下一次计划时刻（毫秒）：北京时间的 12:00，今天没过算今天，过了算明天。 */
function nextRunAt() {
    const now = Date.now();
    const bj = new Date(now + BEIJING_OFFSET_MS);
    const todayRun = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), RUN_HOUR) - BEIJING_OFFSET_MS;
    if (now < todayRun) {
        return todayRun;
    }
    return todayRun + 24 * 60 * 60 * 1000;
}

/**
 * 解析 .git/logs/HEAD 的 reflog。
 * 每行格式：旧 hash 新 hash 姓名 <邮箱> 时间戳 时区<TAB>操作说明。
 * 只保留 commit 操作（commit / commit (initial) / commit (amend) / commit (merge)）：
 * checkout / reset / merge 等操作行不是一次提交，收进版本清单只会制造噪音。
 *
 * @param {string} text reflog 文件内容
 * @returns {{hash: string, subject: string}[]} 按时间旧→新
 */
export function parseReflog(text) {
    const entries = [];
    for (const line of String(text ?? '').split('\n')) {
        if (!line.trim()) {
            continue;
        }
        const tab = line.indexOf('\t');
        if (tab < 0) {
            continue;
        }
        const meta = line.slice(0, tab).split(' ');
        // 第 2 列是本次操作后的提交 hash；格式不对的行直接跳过
        if (meta.length < 2 || !/^[0-9a-f]{40}$/.test(meta[1])) {
            continue;
        }
        const message = line.slice(tab + 1).trim();
        const match = message.match(/^commit(?: \((?:initial|amend|merge)\))?:\s*(.+)$/);
        if (!match) {
            continue;
        }
        const subject = match[1].trim();
        if (subject) {
            entries.push({ hash: meta[1], subject });
        }
    }
    return entries;
}

/**
 * 取基线之后的新提交。
 * - 基线为空 → null：首次运行，调用方只记基线、不回溯；
 * - 基线不在 reflog 里（rebase / 删过 data 目录）→ 'baseline-lost'：调用方只重置基线，
 *   绝不退化成「全部重收」（那样一次会把所有历史提交叠成一条）。
 *
 * @param {{hash: string}[]} entries
 * @param {string} baseline
 * @returns {{hash: string, subject: string}[]|null|'baseline-lost'}
 */
export function sliceFresh(entries, baseline) {
    const head = String(baseline ?? '').trim();
    if (!head) {
        return null;
    }
    const startIndex = entries.findIndex(entry => entry.hash === head);
    if (startIndex < 0) {
        return 'baseline-lost';
    }
    return entries.slice(startIndex + 1);
}

/**
 * 从现有版本清单算下一个版本号：只认 v1.x，取最大 minor + 1。
 * 空清单返回 v1.0；删除过最新记录也不会撞号（按最大值算，不按最新一条算）。
 *
 * @param {string[]} versions
 * @returns {string}
 */
export function nextVersionFrom(versions) {
    let maxMinor = -1;
    for (const version of versions) {
        const match = String(version ?? '').match(/^v1\.(\d+)$/);
        if (!match) {
            continue;
        }
        maxMinor = Math.max(maxMinor, Number(match[1]));
    }
    return `v1.${maxMinor + 1}`;
}

/**
 * 创建更新日志模块。
 *
 * @param {object} options
 * @param {object} options.routingStore 路由配置存储：借用它的 MySQL 连接池，不另建连接
 * @param {(scope: string, message: string) => void} [options.logLine] 日志函数
 */
export function createIterLog({ routingStore, logLine = () => {} }) {
    const pool = routingStore.pool;

    /** 内存里的最新版本号：healthz / 侧栏 / 更新提示都读它，不反复查库 */
    let latestVersion = '';
    /** 收录互斥：定时与手动同时触发时，第二个直接返回「正在收录」 */
    let syncing = false;
    /** 定时器 */
    let timer = null;
    /** 当天已自动收录的日期（北京时间），防一天跑多次 */
    let lastRunDate = '';
    /** 最近一次收录结果，给「定时任务」页看 */
    let lastAt = 0;
    let lastOk = null;
    let lastError = '';
    let lastResult = '';

    /** 建表：重复执行无副作用；库晚恢复时 sync 会再调一次自愈。 */
    async function ensureTable() {
        await pool.query(CREATE_SQL);
    }

    /** 读当前最新版本号（没有记录返回空串）。 */
    async function readLatestVersion() {
        const [rows] = await pool.query(
            'SELECT version FROM router_iter_log ORDER BY release_date DESC, id DESC LIMIT 1'
        );
        if (rows.length === 0) {
            return '';
        }
        return String(rows[0].version);
    }

    /** 首次建表时写一条起始记录，页面不至于空白。 */
    async function seedIfEmpty() {
        const [rows] = await pool.query('SELECT COUNT(*) AS n FROM router_iter_log');
        if (Number(rows[0]?.n ?? 0) > 0) {
            return false;
        }
        const items = [
            '更新日志模块上线',
            '自动收录 git 提交并叠版本',
            '侧栏版本号与更新提示'
        ].join('\n');
        await pool.query(
            'INSERT INTO router_iter_log (version, release_date, items, note) VALUES (?, ?, ?, ?)',
            ['v1.0', beijingClock().date, items, '起始版本（历史提交不回溯）']
        );
        return true;
    }

    /** 初始化：建表、补起始记录、把最新版本读进内存。库不可用时抛错，由调用方决定降级。 */
    async function init() {
        await ensureTable();
        await seedIfEmpty();
        latestVersion = await readLatestVersion();
        return latestVersion;
    }

    /** 列表：版本倒序，附带拆好的条目数组（前端直接渲染）。 */
    async function list() {
        const [rows] = await pool.query(
            `SELECT id, version, DATE_FORMAT(release_date, '%Y-%m-%d') AS release_date, items, note,
                    source_commit, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS created_at
             FROM router_iter_log ORDER BY release_date DESC, id DESC`
        );
        return rows.map(row => ({
            ...row,
            itemList: String(row.items ?? '').split('\n').map(item => item.trim()).filter(Boolean)
        }));
    }

    /** 删除一条记录（误录整理用）；删完刷新内存版本号。 */
    async function remove(id) {
        const [result] = await pool.query('DELETE FROM router_iter_log WHERE id = ?', [Number(id)]);
        latestVersion = await readLatestVersion();
        return { ok: result.affectedRows > 0, deleted: result.affectedRows };
    }

    /** 读收录基线（已收到哪个提交）。 */
    function readSyncHead() {
        try {
            if (!fs.existsSync(SYNC_HEAD_FILE)) {
                return '';
            }
            return fs.readFileSync(SYNC_HEAD_FILE, 'utf8').trim();
        } catch {
            return '';
        }
    }

    /** 写收录基线；写不进去只影响下次是否重收，不挡收录流程。 */
    function writeSyncHead(hash) {
        try {
            fs.writeFileSync(SYNC_HEAD_FILE, hash, 'utf8');
        } catch {
            // 忽略：基线写失败最多导致下次重复检查同一批提交
        }
    }

    /**
     * 自动收录：把基线之后的新提交合并成一条版本记录。
     * 幂等：基线推进后同一批提交不会重放；并发调用由 syncing 锁挡回。
     */
    async function sync() {
        if (syncing) {
            return { ok: true, added: 0, reason: 'running' };
        }
        syncing = true;
        try {
            await ensureTable();
            const logFile = path.join(REPO_ROOT, '.git', 'logs', 'HEAD');
            if (!fs.existsSync(logFile)) {
                lastAt = Date.now();
                lastOk = true;
                lastResult = '没有 git 仓库，跳过收录';
                return { ok: true, added: 0, reason: 'no-git' };
            }
            const entries = parseReflog(fs.readFileSync(logFile, 'utf8'));
            if (entries.length === 0) {
                lastAt = Date.now();
                lastOk = true;
                lastResult = 'reflog 里没有提交记录';
                return { ok: true, added: 0, reason: 'no-git' };
            }

            const head = entries[entries.length - 1].hash;
            const baseline = readSyncHead();
            if (!baseline) {
                // 首次：只记基线不回溯，避免把全部历史提交一次叠成一条
                writeSyncHead(head);
                latestVersion = await readLatestVersion();
                lastAt = Date.now();
                lastOk = true;
                lastResult = '首次收录，已记基线（历史提交不回溯）';
                return { ok: true, added: 0, reason: 'first-baseline' };
            }

            const fresh = sliceFresh(entries, baseline);
            if (fresh === 'baseline-lost') {
                // rebase / 删过 data 目录：只重置基线，绝不重收全部历史
                writeSyncHead(head);
                lastAt = Date.now();
                lastOk = true;
                lastResult = '收录基线丢失，已重置（不回溯历史）';
                return { ok: true, added: 0, reason: 'baseline-lost' };
            }
            if (fresh.length === 0) {
                writeSyncHead(head);
                lastAt = Date.now();
                lastOk = true;
                lastResult = '没有新提交';
                return { ok: true, added: 0, reason: 'up-to-date' };
            }

            const [versionRows] = await pool.query(
                'SELECT version FROM router_iter_log ORDER BY id DESC LIMIT 500'
            );
            const version = nextVersionFrom(versionRows.map(row => row.version));
            const items = fresh.map(entry => entry.subject).filter(Boolean).join('\n');
            const note = `自动收录 ${fresh.length} 提交（${head.slice(0, 7)}）`;
            // 幂等兜底：库里已经有这个 head 的收录记录（上次 INSERT 成功但基线文件没写成），
            // 说明这批提交已经叠过版本 —— 只补写基线，不再插第二条。
            // 基线文件与 MySQL 不在一个事务里，靠 source_commit 唯一性来防重更可靠。
            const [existing] = await pool.query(
                'SELECT version FROM router_iter_log WHERE source_commit = ? LIMIT 1',
                [head]
            );
            if (existing.length > 0) {
                writeSyncHead(head);
                latestVersion = await readLatestVersion();
                lastAt = Date.now();
                lastOk = true;
                lastResult = `这批提交已收录过（${existing[0].version}），只补基线`;
                return { ok: true, added: 0, version: existing[0].version, reason: 'already-recorded' };
            }
            await pool.query(
                `INSERT INTO router_iter_log (version, release_date, items, note, source_commit)
                 VALUES (?, ?, ?, ?, ?)`,
                [version, beijingClock().date, items, note, head]
            );
            writeSyncHead(head);
            latestVersion = version;
            lastAt = Date.now();
            lastOk = true;
            lastResult = `已收录 ${fresh.length} 个提交 → ${version}`;
            logLine('iter', `更新日志已叠版本 ${version}（${fresh.length} 个提交）`);
            return { ok: true, added: 1, version, reason: 'added' };
        } catch (error) {
            lastAt = Date.now();
            lastOk = false;
            lastError = String(error?.message ?? error);
            lastResult = `收录失败：${lastError}`;
            logLine('iter', `更新日志收录失败：${lastError}`);
            return { ok: false, added: 0, message: lastError };
        } finally {
            syncing = false;
        }
    }

    /** 定时 tick：每天 12:00 后跑一次，跨天重置。 */
    function tick() {
        const clock = beijingClock();
        if (clock.hour < RUN_HOUR) {
            return;
        }
        if (lastRunDate === clock.date) {
            return;
        }
        sync().then((result) => {
            if (result?.ok) {
                lastRunDate = clock.date;
            }
        }).catch(() => {
            // sync 内部已兜错，这里只防未捕获的 Promise
        });
    }

    /** 启动：先收一次（首次只记基线），之后每 15 分钟看一眼到没到 12 点。 */
    function start() {
        if (timer) {
            return;
        }
        sync().catch(() => {});
        timer = setInterval(tick, TICK_MS);
        timer.unref?.();
    }

    /** 停止定时器（测试 / 优雅关闭用）。 */
    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    /** 当前内存版本号（healthz / 侧栏 / 更新提示读这个）。 */
    function latest() {
        return latestVersion;
    }

    /** 「定时任务」页的任务行数据。 */
    function status() {
        return {
            version: latestVersion,
            lastAt,
            lastOk,
            lastError,
            lastResult,
            /** 正在收录（页面「立即跑」按钮置灰用；定时与手动共用同一把锁） */
            running: syncing,
            nextAt: nextRunAt()
        };
    }

    return { init, start, stop, list, sync, remove, latest, status };
}
