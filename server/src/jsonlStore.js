import fs from 'node:fs';
import path from 'node:path';

/**
 * 通用「按天 JSONL 流水」存储（请求流水、换号流水共用一套）。
 *
 * 行为：
 * - 内存环形最近 keep 条（新 → 旧），进程内读，不查库；
 * - 按天追加落盘 <prefix>-YYYYMMDD.jsonl；
 * - 启动预热（preload）：把当天（不够再昨天）的流水尾部读回内存环形，
 *   重启后「实时状态 / 换号监控」立刻有历史可看，不用空到有新流量为止；
 * - 滚动清理超过保留天数的旧文件（每天最多扫一次目录：原来每条记录都 readdirSync，
 *   实测每请求约 0.3ms 同步 IO 压事件循环；清理本来就是按天的活，没必要每条都扫）。
 *
 * 写盘失败不影响主流程（吞异常）：转发比记账重要。
 */

/** 启动预热最多读文件尾部多少字节：流水文件再大也只取尾部，够填满环形即可 */
const PRELOAD_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 读一个流水文件的尾部若干行（文件里是旧 → 新）。
 *
 * 只读尾部 PRELOAD_MAX_BYTES 字节：从中间截断时首行可能只有半截
 * （还可能切在多字节字符中间），整行丢掉；坏行跳过，一行脏数据不能把整份预热废掉。
 *
 * @param {string} file 文件路径
 * @param {number} limit 最多取多少行（取最新的）
 * @returns {Array<object>} 解析出来的行（旧 → 新）；文件不存在或读失败按空处理
 */
function readTailRows(file, limit) {
    let handle = null;
    try {
        const stat = fs.statSync(file);
        if (stat.size === 0) {
            return [];
        }
        const start = Math.max(0, stat.size - PRELOAD_MAX_BYTES);
        const length = stat.size - start;
        const buffer = Buffer.alloc(length);
        handle = fs.openSync(file, 'r');
        fs.readSync(handle, buffer, 0, length, start);
        const lines = buffer.toString('utf8').split('\n');
        if (start > 0) {
            lines.shift();
        }
        const rows = [];
        for (const line of lines) {
            if (!line.trim()) {
                continue;
            }
            try {
                rows.push(JSON.parse(line));
            } catch {
                // 坏行跳过
            }
        }
        return rows.slice(-limit);
    } catch {
        // 文件不存在（今天还没流水）/ 读失败：按空处理，不是异常
        return [];
    } finally {
        if (handle !== null) {
            try {
                fs.closeSync(handle);
            } catch {
                // 关闭失败忽略
            }
        }
    }
}

export function createJsonlStore({ prefix, keep = 200, keepDays = 7, dir }) {
    // 环形上限来自配置（requestLogKeep / switchLogKeep）：非数字 / 0 / 负数会让
    // `recent.length > keep` 永远不成立（内存无上限）或把环形一次清空；这里统一收成合法正整数
    const recentLimit = Number.isFinite(Number(keep)) && Number(keep) > 0 ? Math.floor(Number(keep)) : 200;
    const recent = [];
    /** 上次清理的日期（YYYYMMDD）：同一天只在第一次记录时扫目录 */
    let lastPruneDay = '';

    /**
     * 当天文件名：<dir>/<prefix>-YYYYMMDD.jsonl（按本地时区拼日期）。
     */
    function fileFor(now = new Date()) {
        const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
        return path.join(dir, `${prefix}-${stamp}.jsonl`);
    }

    /**
     * 清理超过保留天数的旧文件。文件名不匹配的（别的流水）一律跳过。
     */
    function pruneOldFiles(now = new Date()) {
        try {
            const pattern = new RegExp(`^${prefix}-(\\d{8})\\.jsonl$`);
            for (const name of fs.readdirSync(dir)) {
                const match = name.match(pattern);
                if (!match) {
                    continue;
                }
                const fileDate = new Date(
                    Number(match[1].slice(0, 4)),
                    Number(match[1].slice(4, 6)) - 1,
                    Number(match[1].slice(6, 8))
                );
                const ageDays = (now.getTime() - fileDate.getTime()) / 86400000;
                if (ageDays > keepDays) {
                    fs.unlinkSync(path.join(dir, name));
                }
            }
        } catch {
            // 清理失败不影响主流程
        }
    }

    /**
     * 记一条：进内存环形 + 追加落盘。返回落盘后的完整行（ts 已补）。
     */
    function record(entry) {
        const now = new Date();
        const line = { ts: Date.now(), ...entry };
        recent.unshift(line);
        if (recent.length > recentLimit) {
            recent.length = recentLimit;
        }
        try {
            fs.appendFileSync(fileFor(now), `${JSON.stringify(line)}\n`);
            // 目录清理按天节流：跨天后的第一次记录才扫一次目录，不再每条记录都 readdirSync
            const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
            if (day !== lastPruneDay) {
                pruneOldFiles(now);
                lastPruneDay = day;
            }
        } catch {
            // 落盘失败不影响转发
        }
        return line;
    }

    /**
     * 启动预热：把当天（不够再昨天）的流水尾部读回内存环形。
     * 只在环形还空时生效（重复调用不会把刚记的新行冲掉）。
     *
     * @param {Date} [now] 预热基准时刻（测试用）
     * @returns {number} 预热进环形的条数
     */
    function preload(now = new Date()) {
        if (recent.length > 0) {
            return 0;
        }
        const rows = [];
        // 先昨天后今天：拼起来正好是旧 → 新
        for (const offsetDays of [1, 0]) {
            const file = fileFor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - offsetDays));
            rows.push(...readTailRows(file, recentLimit));
        }
        // 文件里是旧 → 新，内存环形要新 → 旧
        recent.push(...rows.slice(-recentLimit).reverse());
        return recent.length;
    }

    /**
     * 取最近若干条（新 → 旧），条数受内存环形上限约束。
     *
     * limit 多来自查询串（`?limit=abc`）：非法 / 非正数统一按缺省 50 条，
     * 不能直接进 Math.min —— NaN 会让 slice(0, NaN) 返回空数组，页面看起来像「一条流水都没有」。
     */
    function recentEntries(limit = 50) {
        const wanted = Number(limit);
        // 有限数沿用旧口径（最少 1 条、最多环形上限）；非数字（NaN / Infinity）才回落缺省 50
        const size = Number.isFinite(wanted) ? Math.max(1, Math.floor(wanted)) : 50;
        return recent.slice(0, Math.min(size, recentLimit));
    }

    return { record, recentEntries, preload };
}
