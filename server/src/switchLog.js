import { createJsonlStore } from './jsonlStore.js';
import { DATA_DIR } from './config.js';

/**
 * 换号事件流水：每次换号落一条，带决策快照（候选渠道 + 排序键 + 淘汰原因）。
 *
 * 与请求流水分开两个文件：
 * - 请求流水是「谁接的活」，每请求一条，体积小；
 * - 换号流水是「为什么换、当时排过谁」，只在发生换号时才写，可以带快照。
 *
 * 落盘：data/switches-YYYYMMDD.jsonl，滚动保留 7 天；内存环形最近 N 条（默认 200）。
 */
export function createSwitchLog(config) {
    const keep = Number(config?.routing?.switchLogKeep ?? 200);
    const store = createJsonlStore({ prefix: 'switches', keep, keepDays: 7, dir: DATA_DIR });
    // 启动预热：把当天（不够再昨天）的换号流水尾部读回内存环形，重启后「换号监控」立刻有历史可看
    store.preload();

    return {
        /**
         * 记一次换号事件。
         */
        record(event) {
            return store.record(event);
        },
        /**
         * 最近若干条换号事件（新 → 旧）。
         */
        recentSwitches(limit = 50) {
            return store.recentEntries(limit);
        }
    };
}
