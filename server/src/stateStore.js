import { createJsonlStore } from './jsonlStore.js';
import { DATA_DIR } from './config.js';

/**
 * 请求流水（阶段 2）：内存环形最近 N 条 + 按天 JSONL 落盘（滚动保留 7 天）。
 * 字段：ts / poolModel / accessId / provider / account / accountName / upstreamModel / status / durationMs /
 * firstResponseMs / promptTokens / completionTokens / totalTokens / error / attempt。
 * 换号流水是另一套（switchLog.js），这里只记「谁接的活」。
 */
export function createStateStore(config) {
    const keep = Number(config?.routing?.requestLogKeep ?? 200);
    const store = createJsonlStore({ prefix: 'requests', keep, keepDays: 7, dir: DATA_DIR });
    // 启动预热：把当天（不够再昨天）的流水尾部读回内存环形，重启后页面立刻有历史可看
    store.preload();

    return {
        /**
         * 记一条请求流水。
         */
        record(entry) {
            return store.record(entry);
        },
        /**
         * 最近若干条请求流水（新 → 旧）。
         */
        recentRequests(limit = 50) {
            return store.recentEntries(limit);
        }
    };
}
