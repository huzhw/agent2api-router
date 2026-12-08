import { logLine as defaultLogLine } from './config.js';

/**
 * 渠道排序表（router_channel_order）：所有页面「渠道先后」的唯一真源。
 *
 * 口径：每渠道历史累计调用数从多到少（消耗账本 = 已折叠的日/月账 + 今天活水，永久累计），
 * 同数按 token 降序、再按网关官方顺序、最后按渠道名 —— 编 1 起的 sort_no。
 *
 * 为什么要落表：
 * - 网关 requests 明细按它自己的保留期滚动（2026-12-03 起 3 天），拿它当「累计」会变成
 *   「近 3 天调用数」，卡片上的累计数（账本口径）与排序键对不上；
 * - 排序由定时任务统一刷，页面只读这一份，重启 / 面板暂时离线都不翻牌。
 *
 * 表结构：
 *   provider   渠道 id（主键）
 *   requests   历史累计调用数（写表时刻的读数）
 *   tokens     历史累计 token（同一次读数）
 *   sort_no    渠道顺位（1 起，越小越前）
 *   updated_at 本轮刷新时刻
 */

/** 建表语句（幂等）；表归 Router 自己，与配置表同库。 */
const TABLE_DDL = `CREATE TABLE IF NOT EXISTS router_channel_order (
    provider VARCHAR(64) NOT NULL PRIMARY KEY,
    requests BIGINT NOT NULL DEFAULT 0,
    tokens BIGINT NOT NULL DEFAULT 0,
    sort_no INT NOT NULL,
    updated_at DATETIME NOT NULL,
    INDEX idx_router_channel_order_sort (sort_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

/**
 * 官方顺序归一：网关没给这个渠道排位时（registry 传 null）按「缺省垫底」处理。
 *
 * 不能直接 Number() —— Number(null) === 0 且 Number.isFinite(0) 为真，
 * 缺省会变成「官方第 0 名」，反而排到所有渠道最前面（同调用数 / 同 token 的平局里插队）。
 */
function officialRankOf(raw) {
    const value = raw?.officialRank;
    if (value === null || value === undefined || value === '') {
        return Number.MAX_SAFE_INTEGER;
    }
    const rank = Number(value);
    if (!Number.isFinite(rank)) {
        return Number.MAX_SAFE_INTEGER;
    }
    return rank;
}

/**
 * 纯排序：把「渠道 → 累计调用 / token」编成带 sort_no 的行。
 *
 * 排序键：requests 降序 → tokens 降序 → officialRank 升序（网关官方顺序，缺省垫底）
 * → provider 升序。同渠道重复出现时先合并（防主键冲突），数字按合计。
 *
 * 渠道族（2026-12-06 起）：同一家上游的插件条目（raccoon / raccoon-plugin）归一族，
 * 表里一行只记族键，成员的调用数合计进族行 —— 所有页面的渠道先后按族排。
 * 传 familyKeyOf 时按族归一；不传按真渠道（行为与改造前一致）。
 *
 * 显式别名（aliasOf）：渠道换了归属（删了旧渠道、同一上游改接成新接入）时，把旧 id 的历史
 * 并到新渠道上，避免排序表留一行「幽灵渠道」。这里不做存活性判断：目标不存活时只是把那一行改了名，
 * 数字不变（读侧的存活性判断在 channelHistory.resolveProviderAliases）。
 *
 * @param {Array<{provider:string, requests?:number, tokens?:number, officialRank?:number|null}>} entries
 * @param {Function} [familyKeyOf] 渠道 id → 族键
 * @param {Function} [aliasOf] 渠道 id → 显式别名归一后的渠道 id
 * @returns {Array<{provider:string, requests:number, tokens:number, sortNo:number}>}
 */
export function buildChannelOrderRows(entries, familyKeyOf = null, aliasOf = null) {
    const merged = new Map();
    for (const raw of Array.isArray(entries) ? entries : []) {
        const rawProvider = String(raw?.provider ?? '');
        if (!rawProvider) {
            continue;
        }
        const aliased = typeof aliasOf === 'function' ? (aliasOf(rawProvider) || rawProvider) : rawProvider;
        const provider = typeof familyKeyOf === 'function' ? (familyKeyOf(aliased) || aliased) : aliased;
        const current = merged.get(provider) || {
            provider,
            requests: 0,
            tokens: 0,
            officialRank: officialRankOf(raw)
        };
        current.requests += Math.max(0, Number(raw?.requests) || 0);
        current.tokens += Math.max(0, Number(raw?.tokens) || 0);
        const official = officialRankOf(raw);
        if (official < current.officialRank) {
            current.officialRank = official;
        }
        merged.set(provider, current);
    }
    const rows = [...merged.values()];
    rows.sort((left, right) => {
        if (left.requests !== right.requests) {
            return right.requests - left.requests;
        }
        if (left.tokens !== right.tokens) {
            return right.tokens - left.tokens;
        }
        if (left.officialRank !== right.officialRank) {
            return left.officialRank - right.officialRank;
        }
        return left.provider.localeCompare(right.provider);
    });
    return rows.map((row, index) => ({
        provider: row.provider,
        requests: row.requests,
        tokens: row.tokens,
        sortNo: index + 1
    }));
}

/**
 * 排序表读写（内存镜像 + MySQL 落盘）。
 *
 * - load()    启动时读回上一份顺序：账本一时读不到也有顺序可用，不翻牌；
 * - replace() 全量重写（事务）：一轮刷新 = 一份完整顺序，不留旧行；
 * - rankOf()  比较器用：命中返回 sort_no，没这个渠道返回 null（调用方走兜底）。
 *
 * 库不可用时读失败保留内存上一份、写失败保留表里旧行；错误按消息节流记日志，不刷屏。
 */
export function createChannelRank({ pool, logLine = defaultLogLine }) {
    /** provider → { requests, tokens, sortNo } */
    let byProvider = new Map();
    let updatedAt = 0;
    let lastLoggedError = '';

    function logThrottled(scope, message) {
        if (message === lastLoggedError) {
            return;
        }
        lastLoggedError = message;
        logLine('channelRank', `${scope}：${message}`);
    }

    /** 建表兜底：库在启动时没连上、后来恢复的场景也能自愈。 */
    async function ensureSchema() {
        await pool.query(TABLE_DDL);
    }

    /** 读回表里的顺序（启动 / 库恢复后调用）。失败不清内存里的上一份。 */
    async function load() {
        try {
            await ensureSchema();
            const [rows] = await pool.query(
                'SELECT provider, requests, tokens, sort_no, updated_at FROM router_channel_order ORDER BY sort_no ASC'
            );
            const next = new Map();
            let at = 0;
            for (const row of rows) {
                const provider = String(row.provider ?? '');
                if (!provider) {
                    continue;
                }
                next.set(provider, {
                    requests: Number(row.requests) || 0,
                    tokens: Number(row.tokens) || 0,
                    sortNo: Number(row.sort_no) || 0
                });
                const stamp = row.updated_at instanceof Date ? row.updated_at.getTime() : Date.parse(row.updated_at);
                if (Number.isFinite(stamp) && stamp > at) {
                    at = stamp;
                }
            }
            byProvider = next;
            updatedAt = at;
            lastLoggedError = '';
            return { ok: true, count: next.size, updatedAt: at };
        } catch (error) {
            const message = String(error?.message ?? error);
            logThrottled('渠道排序读取失败', message);
            return { ok: false, count: byProvider.size, updatedAt, error: message };
        }
    }

    /**
     * 全量重写：一个事务里先清空再插入，成功后才替换内存镜像。
     * 失败时表与内存都保持上一份，不出现「写了一半」的顺序。
     */
    async function replace(rows) {
        await ensureSchema();
        const list = Array.isArray(rows) ? rows : [];
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            await connection.query('DELETE FROM router_channel_order');
            if (list.length > 0) {
                const now = new Date();
                const values = list.map(row => [
                    String(row.provider),
                    Math.max(0, Number(row.requests) || 0),
                    Math.max(0, Number(row.tokens) || 0),
                    Number(row.sortNo) || 0,
                    now
                ]);
                await connection.query(
                    'INSERT INTO router_channel_order (provider, requests, tokens, sort_no, updated_at) VALUES ?',
                    [values]
                );
            }
            await connection.commit();
        } catch (error) {
            try {
                await connection.rollback();
            } catch {
                // 回滚失败保留原始错误
            }
            throw error;
        } finally {
            connection.release();
        }
        byProvider = new Map(list.map(row => [
            String(row.provider),
            {
                requests: Math.max(0, Number(row.requests) || 0),
                tokens: Math.max(0, Number(row.tokens) || 0),
                sortNo: Number(row.sortNo) || 0
            }
        ]));
        updatedAt = Date.now();
        lastLoggedError = '';
        return { ok: true, count: byProvider.size, updatedAt };
    }

    /** 渠道顺位：命中返回 sort_no（1 起），没登记返回 null。 */
    function rankOf(provider) {
        const hit = byProvider.get(String(provider ?? ''));
        return hit ? hit.sortNo : null;
    }

    /** 已登记的渠道数（0 = 表里还没有顺序，调用方按网关口径兜底）。 */
    function size() {
        return byProvider.size;
    }

    /** 只读快照（诊断 / 接口用）。 */
    function list() {
        return [...byProvider.entries()]
            .map(([provider, value]) => ({ provider, ...value }))
            .sort((left, right) => left.sortNo - right.sortNo);
    }

    return { ensureSchema, load, replace, rankOf, size, list, updatedAt: () => updatedAt };
}