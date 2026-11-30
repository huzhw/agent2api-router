import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

/**
 * 请求流水（阶段 2）：内存环形最近 N 条 + 按天 JSONL 落盘（滚动保留 7 天）。
 * 字段：ts / poolModel / provider / account / upstreamModel / status / durationMs /
 * firstResponseMs / promptTokens / completionTokens / totalTokens / error / attempt。
 */
export function createStateStore(config) {
    const keep = Number(config?.routing?.requestLogKeep ?? 200);
    const recent = [];

    function jsonlFile(now = new Date()) {
        const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
        return path.join(DATA_DIR, `requests-${stamp}.jsonl`);
    }

    /** 滚动清理 7 天前的 JSONL（低频调用，每次落盘顺手做）。 */
    function pruneOldFiles(now = new Date()) {
        try {
            for (const name of fs.readdirSync(DATA_DIR)) {
                const match = name.match(/^requests-(\d{8})\.jsonl$/);
                if (!match) {
                    continue;
                }
                const fileDate = new Date(
                    Number(match[1].slice(0, 4)),
                    Number(match[1].slice(4, 6)) - 1,
                    Number(match[1].slice(6, 8))
                );
                const ageDays = (now.getTime() - fileDate.getTime()) / 86400000;
                if (ageDays > 7) {
                    fs.unlinkSync(path.join(DATA_DIR, name));
                }
            }
        } catch {
            // 清理失败不影响主流程
        }
    }

    function record(entry) {
        const line = { ts: Date.now(), ...entry };
        recent.unshift(line);
        if (recent.length > keep) {
            recent.length = keep;
        }
        try {
            fs.appendFileSync(jsonlFile(), `${JSON.stringify(line)}\n`);
            pruneOldFiles();
        } catch {
            // 落盘失败不影响转发
        }
        return line;
    }

    function recentRequests(limit = 50) {
        return recent.slice(0, Math.max(1, Math.min(limit, keep)));
    }

    return { record, recentRequests };
}