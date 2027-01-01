import fs from 'node:fs';
import path from 'node:path';
import { describeReason } from '../../shared/switchReasons.js';
import { resolveModelGroup } from '../../shared/modelMeta.js';
import { rawChannelIdOf } from '../../shared/accessKey.js';

/**
 * 监控页统计（只读）：把当天的两份流水折成页面要看的几组数。
 *
 * 输出来源只有 Router 自己的落盘流水，不查库、不打网关：
 * - `requests-YYYYMMDD.jsonl`：每行一次尝试（同一请求重试多次就有多行）；
 * - `switches-YYYYMMDD.jsonl`：每行一次换号事件。
 *
 * 口径（页面与注释必须一致，否则会和「账与签到」对不上）：
 * - **按 requestId 归并**：一次客户端请求算一次，结果取最后一次尝试。直接按行数算会把重试
 *   当成多次请求、成功率虚低；
 * - 成功 = `ok === true` 或 `status` 在 200–299；流式中断记 `status=0` 算失败；
 * - token 取最后一次尝试的 `totalTokens`（缺失时用输入 + 输出补），重试的中间行不重复累计；
 * - 首字 / 耗时只用成功请求，失败尝试的耗时没有参考价值；
 * - 逐渠道响应时间（`channelRates` 的 msMin / msAvg / msMax）同样只收成功请求的
 *   `durationMs`（总耗时，含生成）；最小 / 最大用真实样本，平均按样本数取整；
 * - 「今日按小时」按请求完成时刻（`ts`）落桶；「近 60 分钟」按同一时刻落分钟桶。
 *
 * 文件超过 maxFileBytes 时返回 partial=true 且统计为空：调用方据此显示「仅按内存流水」，
 * 不能把不完整读数画成完整今日。
 */

/** 单份流水文件参与聚合的上限：超过就退回内存环形（页面标「仅按内存」） */
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const MINUTE_MS = 60000;

/**
 * 本地日期戳 YYYYMMDD（与 jsonlStore 的文件名口径一致）。
 *
 * @param {Date} date 日期
 * @returns {string} 形如 20261210
 */
function dayStampOf(date) {
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * 读一整个 JSONL 文件并按行拆开。
 *
 * @param {string} file 文件路径
 * @param {number} maxBytes 允许读取的最大字节数
 * @returns {{lines: string[], truncated: boolean}} 行数组与「文件过大被跳过」标记
 */
function readJsonl(file, maxBytes) {
    try {
        const stat = fs.statSync(file);
        if (stat.size > maxBytes) {
            return { lines: [], truncated: true };
        }
        const text = fs.readFileSync(file, 'utf8');
        return { lines: text.split('\n'), truncated: false };
    } catch {
        // 文件不存在（今天还没请求）按空处理，不是异常
        return { lines: [], truncated: false };
    }
}

/**
 * 一行尝试是否算成功。
 *
 * @param {object} row 请求流水行
 * @returns {boolean} true = 成功
 */
function isOkRow(row) {
    if (row?.ok === true) {
        return true;
    }
    const status = Number(row?.status);
    if (!Number.isFinite(status)) {
        return false;
    }
    if (status >= 200 && status < 300) {
        return true;
    }
    return false;
}

/**
 * 一次尝试的 token 合计：优先 totalTokens，缺了用输入 + 输出补。
 *
 * @param {object} row 请求流水行
 * @returns {number} token 数（读不到按 0，不参与累加）
 */
function tokenOf(row) {
    const total = Number(row?.totalTokens);
    if (Number.isFinite(total) && total > 0) {
        return total;
    }
    const prompt = Number(row?.promptTokens);
    const completion = Number(row?.completionTokens);
    let sum = 0;
    if (Number.isFinite(prompt) && prompt > 0) {
        sum += prompt;
    }
    if (Number.isFinite(completion) && completion > 0) {
        sum += completion;
    }
    return sum;
}

/**
 * 失败类型分档：页面「今日 Top → 失败」用，按 HTTP 状态归成五类。
 *
 * @param {object} row 请求流水行
 * @returns {{code: string, label: string}} 类型码与文案
 */
function failKindOf(row) {
    // 额度耗尽与风控限流分开统计：两者都可能是 429，但前者是号没额度（Router 只冷号），
    // 后者才是渠道被限流。流水行带 failKind，有就按语义分，不再一律写成「429 限流」。
    if (String(row?.failKind || '') === 'quota') {
        return { code: 'quota', label: '额度耗尽' };
    }
    // 上游过载（流式首帧错误帧，HTTP 200、流水 status 0）：不按「中断 / 无响应」算，
    // 否则页面看不出这是可达但繁忙的上游。
    if (String(row?.failKind || '') === 'upstreamOverloaded') {
        return { code: 'upstream_overloaded', label: '上游过载' };
    }
    // 模型容量满（首帧 / 流内错误帧，HTTP 200 或 429、流水 status 0）：单独一档，不混进「中断 / 无响应」。
    if (String(row?.failKind || '') === 'modelCapacity') {
        return { code: 'model_capacity', label: '模型容量满' };
    }
    // 推理内容循环（Trae CN 流内错误帧，HTTP 200、流水 status 0）：单独一档，不混进「中断 / 无响应」。
    if (String(row?.failKind || '') === 'reasoningLoop') {
        return { code: 'reasoning_loop', label: '推理循环' };
    }
    // Trae 空收尾（agent 任务 turn 结束但零输出，流内错误帧，HTTP 200、流水 status 0）：单独一档。
    if (String(row?.failKind || '') === 'emptyTurn') {
        return { code: 'empty_turn', label: '空收尾' };
    }
    const status = Number(row?.status);
    if (status === 429) {
        return { code: 'rate_limit', label: '429 限流' };
    }
    if (status === 401 || status === 403) {
        return { code: 'auth', label: '鉴权 / 权限' };
    }
    if (Number.isFinite(status) && status >= 500) {
        return { code: 'server', label: '5xx 上游故障' };
    }
    if (!Number.isFinite(status) || status === 0) {
        return { code: 'interrupted', label: '中断 / 无响应' };
    }
    return { code: 'other', label: '其他失败' };
}

/**
 * 取一组数的分位数（升序排序后按 ceil(n*p)-1 取，样本少时落到最后一个）。
 *
 * @param {number[]} values 样本
 * @param {number} p 0–1 之间的分位
 * @returns {number|null} 分位数；没有样本回 null（页面写「—」）
 */
function percentile(values, p) {
    if (values.length === 0) {
        return null;
    }
    const sorted = [...values].sort((left, right) => left - right);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
    return sorted[index];
}

/**
 * 会话换号明细（按需查询，大屏点击链路时用）。
 *
 * 换号流水本身不带 sessionId，先读当天请求流水建「requestId → sessionId」映射，
 * 再筛出该会话命中的换号事件；也支持直接按 requestId 查匿名链路（无 sessionId 的请求）。
 * 返回前去掉体积很大的 `decision` 决策快照，只留页面展示需要的字段。
 *
 * @param {object} options 参数
 * @param {string} options.dataDir 流水目录（server/data）
 * @param {string} [options.sessionId] 会话 id（空串表示不按会话筛）
 * @param {string} [options.requestId] 请求 id（空串表示不按单请求筛）
 * @param {number} [options.now] 当前时刻（毫秒），测试可注入
 * @param {number} [options.maxFileBytes] 单份文件读取上限
 * @returns {{switches: object[], total: number, partial: boolean}} 该会话 / 请求的换号事件（新 → 旧）与完整度标记
 */
export function collectSessionSwitches({
    dataDir,
    sessionId = '',
    requestId = '',
    now = Date.now(),
    maxFileBytes = DEFAULT_MAX_FILE_BYTES
} = {}) {
    const sid = String(sessionId ?? '').trim();
    const rid = String(requestId ?? '').trim();
    if (!sid && !rid) {
        return { switches: [], total: 0, partial: false };
    }
    const today = new Date(now);
    const stamp = dayStampOf(today);
    const requestsRead = readJsonl(path.join(dataDir, `requests-${stamp}.jsonl`), maxFileBytes);
    const switchesRead = readJsonl(path.join(dataDir, `switches-${stamp}.jsonl`), maxFileBytes);

    /** 该会话 / 请求命中的 requestId 集合：换号流水只有 requestId，靠它和请求流水对齐 */
    const matchedRequestIds = new Set();
    if (rid) {
        matchedRequestIds.add(rid);
    }
    if (sid) {
        for (const line of requestsRead.lines) {
            const text = line.trim();
            if (!text) {
                continue;
            }
            let row = null;
            try {
                row = JSON.parse(text);
            } catch {
                continue;
            }
            if (!row || typeof row !== 'object') {
                continue;
            }
            if (String(row.sessionId ?? '') !== sid) {
                continue;
            }
            const id = String(row.requestId ?? '');
            if (id) {
                matchedRequestIds.add(id);
            }
        }
    }

    const matches = [];
    for (const line of switchesRead.lines) {
        const text = line.trim();
        if (!text) {
            continue;
        }
        let row = null;
        try {
            row = JSON.parse(text);
        } catch {
            continue;
        }
        if (!row || typeof row !== 'object') {
            continue;
        }
        const rowRequestId = String(row.requestId ?? '');
        let hit = false;
        if (rid && rowRequestId === rid) {
            hit = true;
        }
        if (!hit && sid) {
            if (String(row.sessionId ?? '') === sid) {
                hit = true;
            } else if (matchedRequestIds.has(rowRequestId)) {
                hit = true;
            }
        }
        if (!hit) {
            continue;
        }
        // 决策快照体积大（单条约 16KB），列表页只展示换号事实，去掉它避免响应膨胀
        const { decision, ...rest } = row;
        matches.push(rest);
    }
    matches.sort((left, right) => Number(right?.ts ?? 0) - Number(left?.ts ?? 0));
    return {
        switches: matches,
        total: matches.length,
        partial: requestsRead.truncated || switchesRead.truncated
    };
}

/**
 * 汇总监控读数。
 *
 * @param {object} options 参数
 * @param {string} options.dataDir 流水目录（server/data）
 * @param {number} [options.now] 当前时刻（毫秒），测试可注入
 * @param {number} [options.maxFileBytes] 单份文件读取上限
 * @param {object} [options.modelAliases] 架构师的模型归类映射（routing.modelAliases），供 byModelFamily 归家族行
 * @returns {object} 监控读数
 */
export function collectMonitor({
    dataDir,
    now = Date.now(),
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    modelAliases = {}
} = {}) {
    const today = new Date(now);
    const stamp = dayStampOf(today);
    const requestsRead = readJsonl(path.join(dataDir, `requests-${stamp}.jsonl`), maxFileBytes);
    const switchesRead = readJsonl(path.join(dataDir, `switches-${stamp}.jsonl`), maxFileBytes);

    /** requestId → 最后一次尝试；没有 requestId 的旧行按行计一次，不丢数 */
    const finalRows = new Map();
    let anonymous = 0;
    for (const line of requestsRead.lines) {
        const text = line.trim();
        if (!text) {
            continue;
        }
        let row = null;
        try {
            row = JSON.parse(text);
        } catch {
            continue;
        }
        if (!row || typeof row !== 'object') {
            continue;
        }
        let key = '';
        if (typeof row.requestId === 'string') {
            key = row.requestId;
        }
        if (!key) {
            anonymous += 1;
            key = `anon-${anonymous}`;
        }
        // 文件按时间追加：后写覆盖前写 = 该请求的最后一次尝试
        finalRows.set(key, row);
    }

    /** 今日 24 个小时桶 */
    const hourly = [];
    for (let hour = 0; hour < 24; hour += 1) {
        hourly.push({ hour, requests: 0, ok: 0, fail: 0, tokens: 0 });
    }

    /** 近 60 分钟：每根柱一根分钟桶（最旧 → 最新） */
    const floorNow = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    const minutes = [];
    for (let index = 0; index < 60; index += 1) {
        minutes.push({
            ts: floorNow - (59 - index) * MINUTE_MS,
            requests: 0,
            ok: 0,
            fail: 0
        });
    }

    let requests = 0;
    let ok = 0;
    let fail = 0;
    let tokens = 0;
    const ttftSamples = [];
    const durationSamples = [];
    /** 按接入分账：accessId → 今日读数（页面接入卡用 Router 自己的流水，不在各接入账本之间混算） */
    const byAccessMap = new Map();
    /** 今日 Top：渠道 / 模型 / 失败类型（页面「今日 Top」块用；渠道这一份同时供「渠道成功率」用） */
    const byChannelMap = new Map();
    const byModelMap = new Map();
    /** 「渠道 × 模型」对：按 provider 应用归类映射后，再并成家族行（byModelFamily） */
    const modelPairMap = new Map();
    const failMap = new Map();

    for (const row of finalRows.values()) {
        const ts = Number(row?.ts);
        if (!Number.isFinite(ts)) {
            continue;
        }
        const rowTime = new Date(ts);
        // 当天的文件里理论上只有今天的行；跨零点写入的旧行不算今天
        if (rowTime.getFullYear() !== today.getFullYear()
            || rowTime.getMonth() !== today.getMonth()
            || rowTime.getDate() !== today.getDate()) {
            continue;
        }
        const rowOk = isOkRow(row);
        const rowTokens = tokenOf(row);
        const accessId = String(row.accessId ?? '') || 'agent2api';
        requests += 1;
        tokens += rowTokens;
        if (rowOk) {
            ok += 1;
        } else {
            fail += 1;
        }

        // 接入分账：同一份最终结果，只按接入多记一笔
        const accessBucket = byAccessMap.get(accessId) ?? { accessId, requests: 0, ok: 0, fail: 0, tokens: 0 };
        accessBucket.requests += 1;
        accessBucket.tokens += rowTokens;
        if (rowOk) {
            accessBucket.ok += 1;
        } else {
            accessBucket.fail += 1;
        }
        byAccessMap.set(accessId, accessBucket);

        // 渠道 / 模型 Top：按今日请求数排
        const provider = String(row.provider ?? '');
        if (provider) {
            const channelBucket = byChannelMap.get(provider) ?? {
                provider,
                requests: 0,
                ok: 0,
                fail: 0,
                tokens: 0,
                /** 成功请求的总耗时（毫秒）累计：页面「响应时间」卡的最小 / 平均 / 最大 */
                msCount: 0,
                msSum: 0,
                msMin: null,
                msMax: null
            };
            channelBucket.requests += 1;
            channelBucket.tokens += rowTokens;
            if (rowOk) {
                channelBucket.ok += 1;
            } else {
                channelBucket.fail += 1;
            }
            // 响应时间只收成功行：失败 / 中断的耗时常是「一直等到断」，混进来会把均值带歪
            if (rowOk) {
                const duration = Number(row.durationMs);
                if (Number.isFinite(duration) && duration >= 0) {
                    channelBucket.msCount += 1;
                    channelBucket.msSum += duration;
                    if (channelBucket.msMin === null || duration < channelBucket.msMin) {
                        channelBucket.msMin = duration;
                    }
                    if (channelBucket.msMax === null || duration > channelBucket.msMax) {
                        channelBucket.msMax = duration;
                    }
                }
            }
            byChannelMap.set(provider, channelBucket);
        }
        const model = String(row.upstreamModel ?? '');
        if (model) {
            const modelBucket = byModelMap.get(model) ?? { model, requests: 0, fail: 0, tokens: 0 };
            modelBucket.requests += 1;
            modelBucket.tokens += rowTokens;
            if (!rowOk) {
                modelBucket.fail += 1;
            }
            byModelMap.set(model, modelBucket);

            // 「渠道 × 模型」对：归类按渠道配（modelAliases 键是 provider|模型），不能先按模型名合并
            const pairKey = `${provider}\u0000${model}`;
            const pairBucket = modelPairMap.get(pairKey) ?? { provider, model, requests: 0, fail: 0, tokens: 0 };
            pairBucket.requests += 1;
            pairBucket.tokens += rowTokens;
            if (!rowOk) {
                pairBucket.fail += 1;
            }
            modelPairMap.set(pairKey, pairBucket);
        }

        // 失败类型：只统计失败请求（最后一次尝试的结果）
        if (!rowOk) {
            const kind = failKindOf(row);
            const failBucket = failMap.get(kind.code) ?? { code: kind.code, label: kind.label, count: 0 };
            failBucket.count += 1;
            failMap.set(kind.code, failBucket);
        }

        const bucket = hourly[rowTime.getHours()];
        bucket.requests += 1;
        bucket.tokens += rowTokens;
        if (rowOk) {
            bucket.ok += 1;
        } else {
            bucket.fail += 1;
        }

        const minuteDiff = floorNow - Math.floor(ts / MINUTE_MS) * MINUTE_MS;
        if (minuteDiff >= 0 && minuteDiff < 60 * MINUTE_MS) {
            const target = minutes[59 - minuteDiff / MINUTE_MS];
            if (target) {
                target.requests += 1;
                if (rowOk) {
                    target.ok += 1;
                } else {
                    target.fail += 1;
                }
            }
        }

        if (rowOk) {
            const ttft = Number(row.firstResponseMs);
            if (Number.isFinite(ttft) && ttft >= 0) {
                ttftSamples.push(ttft);
            }
            const duration = Number(row.durationMs);
            if (Number.isFinite(duration) && duration >= 0) {
                durationSamples.push(duration);
            }
        }
    }

    /** 账号 id → 账号名：换号流水只存 id，补名字给页面（查不到页面退短号） */
    const accountNames = new Map();
    /** requestId → 会话 id：把换号流水按会话汇总（换号流水本身不带 sessionId） */
    const sessionOfRequest = new Map();
    for (const row of finalRows.values()) {
        if (row?.account && row?.accountName) {
            accountNames.set(row.account, row.accountName);
        }
        const id = String(row?.requestId ?? '');
        const sessionId = String(row?.sessionId ?? '');
        if (id && sessionId) {
            sessionOfRequest.set(id, sessionId);
        }
    }

    let switchCount = 0;
    const reasonMap = new Map();
    const pairMap = new Map();
    /** 会话 → 今日换号次数：换号流水只有 requestId，靠请求流水的 requestId→sessionId 映射归到会话 */
    const sessionSwitchMap = new Map();
    for (const line of switchesRead.lines) {
        const text = line.trim();
        if (!text) {
            continue;
        }
        let row = null;
        try {
            row = JSON.parse(text);
        } catch {
            continue;
        }
        if (!row || typeof row !== 'object') {
            continue;
        }
        switchCount += 1;

        // 按会话归：先查 requestId 对应的会话 id（当天请求流水里带 sessionId 的）
        const sessionId = sessionOfRequest.get(String(row.requestId ?? '')) ?? '';
        if (sessionId) {
            sessionSwitchMap.set(sessionId, (sessionSwitchMap.get(sessionId) ?? 0) + 1);
        }

        const code = String(row.reason ?? row.cause ?? 'unknown');
        const reason = reasonMap.get(code) ?? { code, text: describeReason(code), count: 0 };
        reason.count += 1;
        reasonMap.set(code, reason);

        const fromAccount = String(row.fromAccount ?? '');
        const toAccount = String(row.toAccount ?? '');
        // 首次激活没有旧号，不算「从谁换到谁」
        if (!fromAccount || !toAccount) {
            continue;
        }
        const fromProvider = String(row.fromProvider ?? row.provider ?? '');
        const toProvider = String(row.provider ?? '');
        const key = `${fromProvider}::${fromAccount}->${toProvider}::${toAccount}`;
        const pair = pairMap.get(key) ?? {
            fromProvider,
            fromAccount,
            fromAccountName: accountNames.get(fromAccount) ?? '',
            toProvider,
            toAccount,
            toAccountName: accountNames.get(toAccount) ?? '',
            count: 0
        };
        pair.count += 1;
        pairMap.set(key, pair);
    }

    const reasons = [...reasonMap.values()].sort((left, right) => right.count - left.count);
    const pairs = [...pairMap.values()].sort((left, right) => right.count - left.count);

    // 模型家族榜：先按「渠道 × 模型」应用架构师归类映射（modelAliases）定家族行，再并请求 / 失败 / token；
    // 展示名用知识库的官方版本号，认不出的保留原名；members 留合并进来的原始模型名供页面悬浮说明。
    const byModelFamilyMap = new Map();
    for (const pair of modelPairMap.values()) {
        // 流水里的 provider 是复合键（接入id::渠道id）；归类映射的键是裸渠道 id，先剥掉接入前缀再查
        const resolved = resolveModelGroup(rawChannelIdOf(pair.provider), pair.model, modelAliases);
        const groupKey = resolved.key !== '' ? resolved.key : pair.model;
        const family = byModelFamilyMap.get(groupKey) ?? {
            key: groupKey,
            model: resolved.meta?.version ?? pair.model,
            requests: 0,
            fail: 0,
            tokens: 0,
            members: new Set()
        };
        family.requests += pair.requests;
        family.fail += pair.fail;
        family.tokens += pair.tokens;
        family.members.add(pair.model);
        byModelFamilyMap.set(groupKey, family);
    }
    const byModelFamily = [...byModelFamilyMap.values()]
        .sort((left, right) => right.requests - left.requests)
        .slice(0, 10)
        .map(row => ({ ...row, members: [...row.members] }));

    return {
        at: now,
        /** 任一流水文件超限被跳过：页面标「仅按内存流水」，不把不完整读数当完整今日 */
        partial: requestsRead.truncated || switchesRead.truncated,
        today: { requests, ok, fail, tokens },
        /** 各接入今日读数（按流水里的 accessId；旧行没有 accessId 记到 Agent2API） */
        byAccess: [...byAccessMap.values()],
        /** 今日 Top 渠道（按请求数，最多 10 条） */
        byChannel: [...byChannelMap.values()]
            .sort((left, right) => right.requests - left.requests)
            .slice(0, 10)
            .map(row => ({
                provider: row.provider,
                requests: row.requests,
                fail: row.fail,
                tokens: row.tokens
            })),
        /**
         * 今日各渠道成功率（全部有量渠道，不截断）。
         *
         * 与 byChannel 的区别：byChannel 是「量最大的 10 个渠道」，只够画榜；
         * 这份是当天所有接过请求的渠道，供大屏「渠道成功率」逐条列。
         * 口径与 today 相同（按 requestId 去重、结果取最后一次尝试），ok 就是成功数。
         *
         * 同时带响应时间读数（`msCount / msMin / msAvg / msMax`，毫秒）：
         * 只统计成功请求的 `durationMs`（总耗时，含生成），失败 / 中断的耗时不计；
         * 没样本时三个值都是 null，页面写「—」，不拿 0 冒充。
         */
        channelRates: [...byChannelMap.values()]
            .sort((left, right) => right.requests - left.requests)
            .map(row => ({
                provider: row.provider,
                requests: row.requests,
                ok: row.ok,
                fail: row.fail,
                msCount: row.msCount,
                msMin: row.msMin,
                msMax: row.msMax,
                msAvg: row.msCount > 0 ? Math.round(row.msSum / row.msCount) : null
            })),
        /** 今日 Top 模型（按请求数，最多 10 条） */
        byModel: [...byModelMap.values()]
            .sort((left, right) => right.requests - left.requests)
            .slice(0, 10),
        /**
         * 今日 Top 模型（按知识库 / 架构师归类并成家族行，最多 10 条）。
         * 与 byModel 的区别：byModel 保留上游原始模型名（运行监控页仍用），
         * 这份把同一家族的变体（如 deepseek-v4.1-flash 各后缀）并成一行，供大屏「Top 模型」。
         */
        byModelFamily,
        /** 今日失败类型（按次数） */
        failKinds: [...failMap.values()].sort((left, right) => right.count - left.count),
        latency: {
            ttftP50: percentile(ttftSamples, 0.5),
            ttftP95: percentile(ttftSamples, 0.95),
            durationP95: percentile(durationSamples, 0.95)
        },
        hourly,
        minutes,
        switches: {
            count: switchCount,
            reasons: reasons.slice(0, 6),
            pairs: pairs.slice(0, 5),
            /** 会话 id → 今日换号次数（页面会话行显示「换号 N 次」） */
            bySession: [...sessionSwitchMap.entries()].map(([sessionId, count]) => ({ sessionId, count }))
        }
    };
}
