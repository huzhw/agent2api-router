import fs from 'node:fs';
import path from 'node:path';

/**
 * 通用「按天 JSONL 流水」存储（请求流水、换号流水共用一套）。
 *
 * 行为：
 * - 内存环形最近 keep 条（新 → 旧），进程内读，不查库；
 * - 按天追加落盘 <prefix>-YYYYMMDD.jsonl；
 * - 滚动清理超过保留天数的旧文件（每天最多扫一次目录：原来每条记录都 readdirSync，
 *   实测每请求约 0.3ms 同步 IO 压事件循环；清理本来就是按天的活，没必要每条都扫）。
 *
 * 写盘失败不影响主流程（吞异常）：转发比记账重要。
 */
export function createJsonlStore({ prefix, keep = 200, keepDays = 7, dir }) {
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
        if (recent.length > keep) {
            recent.length = keep;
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
     * 取最近若干条（新 → 旧），条数受内存环形上限约束。
     */
    function recentEntries(limit = 50) {
        return recent.slice(0, Math.max(1, Math.min(limit, keep)));
    }

    return { record, recentEntries, fileFor };
}
