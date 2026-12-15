#!/usr/bin/env node
/**
 * 路由失败规则定期审计：只读采集器。
 *
 * 干的是机械活 —— 把「近 N 天的失败流水、现行配置、此刻的暂停状态、规则表与页面目录的对应关系」
 * 一次性摊平成底稿，判断留给 SKILL.md 的判据。
 *
 * 只读保证：
 * - 只读 server/data/*.jsonl 与 router.log，不写任何文件（除非显式传 --out）；
 * - 只调 Router 的 GET 接口，不碰任何 POST / PUT（配置保存、恢复名单这类写接口一律不调）；
 * - 不写网关库、不写 MySQL。
 *
 * 判定口径（重要，别改错）：
 * - **主判据是流水里记的 failKind** —— 那是 proxy 当场用现行规则判出来的结果，
 *   provider 传的是裸渠道 id（规则表按族键匹配），与线上行为一致；
 * - **重判（classifyFailure）只作补充**，回答「现在这条错误会怎么处置」；
 *   但要注意流水的 error 字段历史上截断到 160 字符（2026-12-15 起放宽到 800）、
 *   且 provider 是复合键，重判必须先剥掉接入前缀（裸渠道 id）才准 —— 不剥前缀会让规则表整片失配，
 *   把「已覆盖」误报成「未覆盖」（这是本脚本第一版的真实 bug，已修）。
 *
 * 用法：
 *   node skills/router-rule-audit/scripts/audit.mjs
 *   node skills/router-rule-audit/scripts/audit.mjs --days 14 --min-count 2
 *   node skills/router-rule-audit/scripts/audit.mjs --json
 *   node skills/router-rule-audit/scripts/audit.mjs --out memory-ai/tmp/规则审计/report.json
 *
 * 退出码：0 = 采集完成（有没有问题都算成功）；1 = 参数错 / 找不到流水目录。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyFailure } from '../../../server/src/failurePolicy.js';
import { buildLockRules } from '../../../server/src/lockRules.js';
import { PROVIDER_FAILURE_RULES } from '../../../shared/providerFailureRules.js';
import { ROUTING_DURATION_DEFAULTS } from '../../../shared/failureDurations.js';
import { rawChannelIdOf } from '../../../shared/accessKey.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根：scripts → router-rule-audit → skills → 根 */
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/**
 * 这些 failKind 意味着「这条错误没有被任何规则或分级认领」——
 * 是「遗漏的错误没写惩罚 / 重试」的头号嫌疑，审计时必须逐条看。
 */
const UNCOVERED_KINDS = new Set(['unknown', 'none', 'badRequest', 'routeEmptyOther']);

/** 客户端主动断开不是上游错误，不算缺规则（Router 只是把连接关了） */
const CLIENT_GONE_TEXT = '客户端断开';

/** 响应头已发出去之后的流中断：不是分级问题，单独统计 */
const STREAM_BROKEN_PREFIX = '流中断';

/** 解析命令行参数（只认这几个，别加隐式行为）。 */
function parseArgs(argv) {
    const options = {
        days: 7,
        minCount: 3,
        json: false,
        out: '',
        dataDir: path.join(REPO_ROOT, 'server', 'data'),
        baseUrl: 'http://127.0.0.1:18796'
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        const next = argv[index + 1];
        if (arg === '--days' && next) {
            options.days = Math.max(1, Number(next) || 7);
            index += 1;
        } else if (arg === '--min-count' && next) {
            options.minCount = Math.max(1, Number(next) || 3);
            index += 1;
        } else if (arg === '--data-dir' && next) {
            options.dataDir = path.resolve(next);
            index += 1;
        } else if (arg === '--base' && next) {
            options.baseUrl = String(next).replace(/\/+$/, '');
            index += 1;
        } else if (arg === '--out' && next) {
            options.out = path.resolve(next);
            index += 1;
        } else if (arg === '--json') {
            options.json = true;
        } else if (arg === '--help' || arg === '-h') {
            printUsage();
            process.exit(0);
        } else {
            console.error(`未知参数：${arg}`);
            printUsage();
            process.exit(1);
        }
    }
    return options;
}

function printUsage() {
    console.log([
        '路由失败规则审计（只读）',
        '',
        '  --days <N>        看最近几天的流水（默认 7）',
        '  --min-count <N>   未覆盖错误至少出现几次才报（默认 3）',
        '  --data-dir <dir>  流水目录（默认 <仓库>/server/data）',
        '  --base <url>      Router 地址（默认 http://127.0.0.1:18796）',
        '  --out <file>      把完整报告另存一份 JSON',
        '  --json            只输出 JSON（不打印人读版）'
    ].join('\n'));
}

/** 北京时间日期串 YYYYMMDD：流水文件名与日志日期都按它算。 */
function beijingDateKey(ms) {
    const shifted = new Date(Number(ms) + 8 * 3600 * 1000);
    const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const day = String(shifted.getUTCDate()).padStart(2, '0');
    return `${shifted.getUTCFullYear()}${month}${day}`;
}

/** 最近 N 天的日期键集合（含今天）。 */
function recentDateKeys(days) {
    const keys = new Set();
    const now = Date.now();
    for (let offset = 0; offset < days; offset += 1) {
        keys.add(beijingDateKey(now - offset * 86400 * 1000));
    }
    return keys;
}

/**
 * 从错误正文里提取「错误签名」：优先用错误码，其次用上游业务码，没有码就用文案前 60 字。
 *
 * 为什么按码优先：同一个上游错误的文案里常带变量（N MiB、上限 3、账号名），
 * 按原文聚合会把同一个问题拆成十几条小样本，反而漏报。
 *
 * 为什么必须带上 upstream_code：插件把上游业务码放在 upstream_code（raccoon 的 1000007 =
 * 积分不足、CodeArts 的 TM.00001050 = 积分耗尽），不带上就会把「已认领的额度错」
 * 和「没认领的裸 400」并成一条 —— 一次错误被算成两次统计，判定也就失真。
 *
 * 为什么要有正则兜底（重要）：2026-12-15 之前流水的 error 截断在 160 字符（之后放宽到 800），
 * 老行的截断点落在 JSON 中间时 `JSON.parse` 直接失败 → 签名回退成「原文前 60 字」→
 * 同一渠道的不同错误（modelscope 的「无推理 provider」与「多模态下载超时」）被并成一条 →
 * 取最新一条的分级当结论 → 已修的老错和没修的新错混在一起，漏报。
 * 实测这个坑让 6 次 modelscope 误判没被报出来（那批行截断在 160）。
 * 所以解析失败时用正则把 code / upstream_code / message 抠出来，宁可粗一点也别合并。
 */
function errorSignature(status, errorText) {
    const text = String(errorText ?? '');
    let code = '';
    let message = text;
    let upstreamCode = '';
    if (text.trim().startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            const inner = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
            code = String(inner?.code ?? '');
            upstreamCode = String(inner?.upstream_code ?? inner?.upstreamCode ?? '');
            message = String(inner?.message ?? parsed?.error ?? '');
        } catch {
            // 截断的 JSON：正则兜底，抠出能认的字段
            const codeMatch = /"code"\s*:\s*"([^"]*)"/.exec(text);
            if (codeMatch) {
                code = codeMatch[1];
            }
            const upstreamMatch = /"upstream_code"\s*:\s*"?(\d+)"?/.exec(text);
            if (upstreamMatch) {
                upstreamCode = upstreamMatch[1];
            }
            const messageMatch = /"message"\s*:\s*"([^"]*)/.exec(text);
            if (messageMatch) {
                message = messageMatch[1];
            }
        }
    }
    // 码相同但文案不同 → 不同的错误（modelscope 的 modelscope_upstream 罩着多种错误）。
    // 只按 code 归一会把「多模态超时」与「无推理 provider」并成一条，两者的处置完全不同。
    // 所以签名带上文案里的关键语义片段（去掉变量：数字、路径、账号）。
    const semantics = message
        .replace(/\d+/g, '#')
        .slice(0, 48)
        .replace(/\s+/g, ' ')
        .trim();
    const identity = code !== ''
        ? (semantics === '' ? code : `${code}|${semantics}`)
        : (upstreamCode !== '' ? `upstream:${upstreamCode}|${semantics}` : semantics);
    return {
        code,
        upstreamCode,
        identity,
        signature: `${status}|${identity}`,
        sample: message.slice(0, 160).replace(/\s+/g, ' ').trim()
    };
}

/**
 * 从错误正文里取上游给的恢复时间（秒）。
 *
 * 支持两种形态（与 failurePolicy.upstreamRecoverAtMs 同一口径）：
 * - 绝对时间戳：reset_at / resetAt / resets_at / resetsAt（毫秒或秒）；
 * - 相对秒数：retry_after_secs / retryAfterSecs / resets_in_seconds / retryAfter。
 *
 * 超出 24 小时的按「上游没给时间」处理（与 Router 的信任上限一致，避免异常值把统计带偏）。
 *
 * @param {string} errorText 错误正文
 * @param {number} nowMs 该次失败的时刻
 * @returns {number|null} 等待秒数；没给时间或不可信返回 null
 */
function upstreamRecoverSec(errorText, nowMs) {
    const text = String(errorText ?? '');
    const TRUST_MAX_SEC = 24 * 3600;
    const absoluteKeys = ['reset_at', 'resetAt', 'resets_at', 'resetsAt'];
    for (const key of absoluteKeys) {
        const match = new RegExp(`"${key}"\\s*:\\s*"?(\\d+)"?`).exec(text);
        if (!match) {
            continue;
        }
        const raw = Number(match[1]);
        if (!Number.isFinite(raw) || raw <= 0) {
            continue;
        }
        // 小于 10^11 的是秒级时间戳，大的是毫秒级
        const at = raw < 1e11 ? raw * 1000 : raw;
        const diff = Math.round((at - nowMs) / 1000);
        if (diff > 0 && diff <= TRUST_MAX_SEC) {
            return diff;
        }
    }
    const relativeKeys = ['retry_after_secs', 'retryAfterSecs', 'resets_in_seconds', 'retryAfter'];
    for (const key of relativeKeys) {
        const match = new RegExp(`"${key}"\\s*:\\s*"?(\\d+)"?`).exec(text);
        if (!match) {
            continue;
        }
        const seconds = Number(match[1]);
        if (Number.isFinite(seconds) && seconds > 0 && seconds <= TRUST_MAX_SEC) {
            return seconds;
        }
    }
    return null;
}

/** 逐行读 JSONL（大文件也不整份进内存）。 */
function readJsonl(file, onRecord) {
    const content = fs.readFileSync(file, 'utf8');
    for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '') {
            continue;
        }
        let record;
        try {
            record = JSON.parse(trimmed);
        } catch {
            // 半截行（进程被杀时最后一行可能不完整）跳过，不因此中断整轮审计
            continue;
        }
        // 回调放在 try 外面：回调里的 bug 必须炸出来，不能被「跳过坏行」的逻辑吞掉
        // （本脚本第一版就是这里吞了 ReferenceError，整份报告静默变空）
        onRecord(record);
    }
}

/** 取 Router 的只读接口；失败返回 null（审计要能离线跑）。 */
async function fetchJson(baseUrl, pathname) {
    try {
        const response = await fetch(`${baseUrl}${pathname}`, { signal: AbortSignal.timeout(4000) });
        if (!response.ok) {
            return null;
        }
        return await response.json();
    } catch {
        return null;
    }
}

/**
 * 扫一遍失败流水，聚合错误签名与 failKind 频次。
 *
 * @returns {object} 聚合结果
 */
function scanRequests(options) {
    const dateKeys = recentDateKeys(options.days);
    const files = fs.readdirSync(options.dataDir)
        .filter(name => /^requests-\d{8}\.jsonl$/.test(name))
        .filter(name => dateKeys.has(name.slice('requests-'.length, 'requests-'.length + 8)))
        .sort();

    /** signature → 聚合行 */
    const buckets = new Map();
    /** failKind（流水当场判的）→ provider → 次数 */
    const kindByProvider = new Map();
    /** provider → { count, seconds[] }：上游给的恢复时间分布（判据一的数据源） */
    const recoverStats = new Map();
    /** 供 JSON 报告用的恢复时间样本（每渠道只留头几条） */
    const recoverSamples = [];
    let totalAttempts = 0;
    let failedAttempts = 0;
    let clientGone = 0;
    let streamBroken = 0;

    for (const name of files) {
        readJsonl(path.join(options.dataDir, name), (record) => {
            totalAttempts += 1;
            const status = Number(record.status ?? 0);
            const errorText = String(record.error ?? '');
            // 成功 = 2xx 且没有 error：与账本、请求日志页同一口径
            const succeeded = status >= 200 && status < 300 && errorText === '';
            if (succeeded) {
                return;
            }
            failedAttempts += 1;
            if (errorText === CLIENT_GONE_TEXT) {
                clientGone += 1;
                return;
            }
            if (errorText.startsWith(STREAM_BROKEN_PREFIX)) {
                streamBroken += 1;
                return;
            }

            const provider = String(record.provider ?? '');
            const accessId = String(record.accessId ?? 'agent2api') || 'agent2api';
            // 流水当场记的 failKind 是真实判定结果（proxy 用裸渠道 id 匹配规则表）
            const recordedKind = String(record.failKind ?? 'none');
            // 重判只作补充：provider 要剥掉接入前缀（规则表按裸渠道 id / 族键匹配）
            const decision = classifyFailure({
                status,
                bodyText: errorText,
                routing: options.routing,
                provider: rawChannelIdOf(provider),
                accessId
            });
            const replayKind = String(decision?.kind ?? 'unknown');
            const { code, upstreamCode, identity, signature, sample } = errorSignature(status, errorText);

            // 上游给的恢复时间：429 / 402 类错误里带 reset_at / retry_after 时，上游说了「等多久」。
            // 2026-12-15 起 429 按它冷却（保 60 秒下限），这组数用来核对冷却是否跟着上游走、
            // 以及升级线是不是被「短冷却后快速回撞」顶起来了（判据一重点观察项）。
            const recoverSec = upstreamRecoverSec(errorText, Number(record.ts ?? 0));
            if (recoverSec !== null) {
                const stat = recoverStats.get(provider) ?? { count: 0, seconds: [] };
                stat.count += 1;
                stat.seconds.push(recoverSec);
                recoverStats.set(provider, stat);
                recoverSamples.push({ provider, recoverSec, status, kind: recordedKind });
            }

            const key = `${provider}\u0000${signature}`;
            const bucket = buckets.get(key) ?? {
                provider,
                accessId,
                status,
                code,
                upstreamCode,
                identity,
                sample,
                count: 0,
                // 分级会随规则上线而变：同一个错误签名，早期的判定与现在不同。
                // 「首次出现」的分级不能代表现状 —— 只用它做未覆盖判据会一直误报已修的问题。
                kinds: new Map(),
                kind: recordedKind,
                replayKind,
                replayDiffers: recordedKind !== replayKind,
                cooldownSec: decision?.accountCooldownSec ?? null,
                backoffSec: decision?.channelBackoffSec ?? null,
                retryable: decision?.retryable === true,
                models: new Set(),
                accounts: new Set(),
                firstAt: 0,
                lastAt: 0
            };
            bucket.count += 1;
            bucket.kinds.set(recordedKind, (bucket.kinds.get(recordedKind) ?? 0) + 1);
            const at = Number(record.ts ?? 0);
            if (at > 0) {
                bucket.firstAt = bucket.firstAt === 0 ? at : Math.min(bucket.firstAt, at);
                // 最近一条的分级 = 当前现行规则下的行为
                if (at >= bucket.lastAt) {
                    bucket.lastAt = at;
                    bucket.kind = recordedKind;
                    bucket.replayKind = replayKind;
                    bucket.replayDiffers = recordedKind !== replayKind;
                    bucket.cooldownSec = decision?.accountCooldownSec ?? null;
                    bucket.backoffSec = decision?.channelBackoffSec ?? null;
                    bucket.retryable = decision?.retryable === true;
                }
            }
            if (record.upstreamModel) {
                bucket.models.add(String(record.upstreamModel));
            }
            if (record.account) {
                bucket.accounts.add(String(record.account));
            }
            buckets.set(key, bucket);

            if (!kindByProvider.has(recordedKind)) {
                kindByProvider.set(recordedKind, new Map());
            }
            const perProvider = kindByProvider.get(recordedKind);
            perProvider.set(provider, (perProvider.get(provider) ?? 0) + 1);
        });
    }

    const rows = [...buckets.values()]
        .map(row => ({
            ...row,
            // 分级分布转成普通对象：JSON 报告要能序列化，Map 不行
            kinds: Object.fromEntries(row.kinds),
            models: [...row.models].slice(0, 5),
            accountCount: row.accounts.size,
            accounts: undefined
        }))
        .sort((left, right) => right.count - left.count);

    // 恢复时间分布：每渠道算分位数（样本少于 3 的不算，避免误导）
    const recover = [...recoverStats.entries()]
        .map(([provider, stat]) => {
            const seconds = stat.seconds.slice().sort((a, b) => a - b);
            const pick = ratio => seconds[Math.min(seconds.length - 1, Math.floor(seconds.length * ratio))];
            return {
                provider,
                count: stat.count,
                min: seconds[0],
                median: pick(0.5),
                max: seconds[seconds.length - 1],
                // 短于旧兜底值 1800 秒的比例：2026-12-15 起这些时间都已被采信，
                // 这个数字现在表示「单次冷却被缩短的 429 占比」—— 越高越要盯升级线次数
                belowFallbackPct: Math.round(seconds.filter(s => s < 1800).length / seconds.length * 100)
            };
        })
        .sort((left, right) => right.count - left.count);

    return {
        files,
        totalAttempts,
        failedAttempts,
        clientGone,
        streamBroken,
        rows,
        kindByProvider,
        recover
    };
}

/**
 * 从 router.log 里抓 429 升级锁号的触发记录（升级是最重的常规惩罚，值得单列）。
 * 日志时间戳是 ISO（UTC），按北京日期键过滤。
 */
function scanEscalations(options) {
    const logFile = path.join(options.dataDir, 'router.log');
    if (!fs.existsSync(logFile)) {
        return null;
    }
    const dateKeys = recentDateKeys(options.days);
    const hits = [];
    for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
        if (!line.includes('429 升级锁号')) {
            continue;
        }
        const utcMs = Date.parse(line.slice(0, 24));
        if (!Number.isFinite(utcMs) || !dateKeys.has(beijingDateKey(utcMs))) {
            continue;
        }
        const providerMatch = /429 升级锁号：(\S+)/.exec(line);
        hits.push({
            at: line.slice(0, 19),
            provider: providerMatch ? providerMatch[1] : '',
            text: line.slice(0, 200)
        });
    }
    return hits;
}

/**
 * 规则表 ↔ 页面规则目录的一致性：规则表里每一条都必须在 lockRules 里有一行，
 * 否则「管理台看不到这条规则」——按项目规矩，页面没写等于没交付。
 *
 * 按接入分别核对：规则表按接入隔离（agent2api / zcode2api / workbuddy / 通配），
 * 只查 agent2api 的话，另外几家接入的专属规则会被误报成「页面没写」。
 */
function checkRuleCoverage(routing) {
    const missing = [];
    const byAccess = new Map();
    for (const rule of PROVIDER_FAILURE_RULES) {
        const id = String(rule.id ?? '');
        const access = String(rule.access ?? '*');
        if (!byAccess.has(access)) {
            byAccess.set(access, []);
        }
        byAccess.get(access).push(rule);
    }
    const catalogs = new Map();
    for (const access of byAccess.keys()) {
        // 通配规则不出单独的目录：它跟着各接入的目录走，查任意一家都能看到
        const catalogAccess = access === '*' ? 'agent2api' : access;
        if (!catalogs.has(catalogAccess)) {
            catalogs.set(catalogAccess, buildLockRules(routing, { accessId: catalogAccess }));
        }
        const sources = catalogs.get(catalogAccess).groups
            .flatMap(group => group.rules ?? [])
            .map(rule => String(rule.source ?? ''))
            .join('\n');
        for (const rule of byAccess.get(access)) {
            const id = String(rule.id ?? '');
            // 外部并发闸的规则按闸目标动态展开，页面上合成一行（source 写的是通配 inflight-limit-*）
            if (id.startsWith('inflight-limit-')) {
                if (!sources.includes('inflight-limit-*') && !sources.includes('externalInflight')) {
                    missing.push({ id, access, label: rule.label ?? '' });
                }
                continue;
            }
            if (!sources.includes(id)) {
                missing.push({ id, access, label: rule.label ?? '' });
            }
        }
    }
    const agentCatalog = catalogs.get('agent2api');
    return {
        ruleCount: PROVIDER_FAILURE_RULES.length,
        catalogCount: agentCatalog.groups.reduce((sum, group) => sum + (group.rules?.length ?? 0), 0),
        missing
    };
}

/** 现行配置与默认值逐项比对：改过的项列出来（审计要判断「改得对不对」）。 */
function checkConfigDrift(routing) {
    const rows = [];
    for (const [key, fallback] of Object.entries(ROUTING_DURATION_DEFAULTS)) {
        const raw = routing?.[key];
        if (raw === undefined || raw === null || raw === '') {
            continue;
        }
        const current = Number(raw);
        if (!Number.isFinite(current) || current === Number(fallback)) {
            continue;
        }
        rows.push({
            key,
            current,
            fallback: Number(fallback),
            // 倍数只对默认值非 0 的有意义（0 表示关闭，放大缩小无从谈起）
            ratio: Number(fallback) === 0 ? null : Number((current / Number(fallback)).toFixed(2))
        });
    }
    return rows.sort((left, right) => Math.abs(right.ratio ?? 0) - Math.abs(left.ratio ?? 0));
}

/** 此刻还挂着的暂停：按类型与原因聚合。 */
function summarizeLocks(locks) {
    const list = Array.isArray(locks?.locks) ? locks.locks : [];
    const byType = new Map();
    const byReason = new Map();
    for (const lock of list) {
        byType.set(lock.type, (byType.get(lock.type) ?? 0) + 1);
        const reason = String(lock.reason ?? '').slice(0, 60);
        byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
    }
    return {
        total: list.length,
        byType: [...byType.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
        byReason: [...byReason.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count)
    };
}

/** 人读版输出。 */
function printHuman(report) {
    const line = (text = '') => console.log(text);
    line('='.repeat(78));
    line(`路由失败规则审计（只读）  近 ${report.options.days} 天`);
    line('='.repeat(78));

    line('');
    line('## 采集范围');
    line(`  流水文件：${report.scan.files.length} 个（${report.scan.files.join(', ') || '无'}）`);
    line(`  尝试总数：${report.scan.totalAttempts}，失败：${report.scan.failedAttempts}`);
    line(`  其中客户端断开 ${report.scan.clientGone} 条（不计入审计）、流中断 ${report.scan.streamBroken} 条（响应头已发，另议）`);
    if (report.live.config === null) {
        line('  ⚠ 没取到 Router 配置，重判用的是默认值 —— 结论只作参考');
    }

    line('');
    line(`## 一、未覆盖的错误（流水判为 unknown / none / badRequest / routeEmptyOther，出现 ≥ ${report.options.minCount} 次）`);
    line('  「最近一次」超过 48 小时的标为「疑似已修」：规则上线前的历史行也会被统计进来，');
    line('  只看总数会把已经修好的问题一直报出来。');
    const uncovered = report.scan.rows.filter(row => UNCOVERED_KINDS.has(row.kind) && row.count >= report.options.minCount);
    if (uncovered.length === 0) {
        line('  无。');
    } else {
        const now = Date.now();
        for (const row of uncovered) {
            const hoursAgo = row.lastAt > 0 ? Math.round((now - row.lastAt) / 3600000) : null;
            const stale = hoursAgo !== null && hoursAgo > 48;
            const kindSpread = Object.entries(row.kinds).map(([kind, count]) => `${kind}×${count}`).join(' ');
            line(`  [${row.kind}] ${row.provider}  status=${row.status}  次数=${row.count}  号数=${row.accountCount}`);
            line(`     最近一次：${hoursAgo === null ? '—' : `${hoursAgo} 小时前`}${stale ? '  （疑似已修，规则上线前的历史行）' : '  ⚠ 仍在发生'}`);
            line(`     分级分布：${kindSpread}`);
            line(`     码/文案：${row.identity || '(空)'}`);
            line(`     样例：${row.sample}`);
            line(`     重判现行规则：${row.replayKind}  retryable=${row.retryable}`
                + `  号冷却=${row.cooldownSec ?? '—'} 渠道退避=${row.backoffSec ?? '—'}`
                + (row.replayDiffers ? '  ⚠ 与流水当时的判定不一致（规则改过 / 流水被截断）' : ''));
        }
    }

    line('');
    line('## 二、惩罚触发频次（按流水当场判的 failKind × 渠道）');
    const kinds = Object.entries(report.scan.kindByProvider)
        .map(([kind, perProvider]) => ({
            kind,
            total: Object.values(perProvider).reduce((sum, value) => sum + value, 0),
            top: Object.entries(perProvider).sort((a, b) => b[1] - a[1]).slice(0, 4)
        }))
        .sort((a, b) => b.total - a.total);
    for (const row of kinds) {
        const tops = row.top.map(([provider, count]) => `${provider.replace(/^[^:]+::/, '')}×${count}`).join('  ');
        line(`  ${row.kind.padEnd(22)} 合计 ${String(row.total).padStart(4)}   ${tops}`);
    }

    line('');
    line('## 三、429 升级锁号（最重的常规惩罚）');
    if (report.escalations === null) {
        line('  router.log 读不到，未采集。');
    } else if (report.escalations.length === 0) {
        line('  窗口内没触发。');
    } else {
        const perProvider = new Map();
        for (const hit of report.escalations) {
            perProvider.set(hit.provider, (perProvider.get(hit.provider) ?? 0) + 1);
        }
        for (const [provider, count] of [...perProvider.entries()].sort((a, b) => b[1] - a[1])) {
            line(`  ${provider}  ${count} 次`);
        }
        line(`  最近一次：${report.escalations[report.escalations.length - 1].text}`);
    }

    line('');
    line('## 三点五、上游给的恢复时间（429 / 402 带 reset_at，判据一的数据源）');
    line('  口径：上游说「等多久」。2026-12-15 起 429 按它冷却（保 60 秒下限），');
    line(`  只有没给时间才用兜底值 ${ROUTING_DURATION_DEFAULTS.accountCooldownSec} 秒 + 抖动。`);
    line('  下面的占比 = 单次冷却被缩短的 429 比例；越高越要盯「三、429 升级锁号」的次数变化。');
    if (!report.scan.recover || report.scan.recover.length === 0) {
        line('  窗口内没有带恢复时间的错误。');
    } else {
        for (const row of report.scan.recover) {
            line(`  ${row.provider}`);
            line(`     样本 ${row.count}  上游说等：最短 ${row.min}s / 中位 ${row.median}s / 最长 ${row.max}s`);
            line(`     短于兜底值的比例 ${row.belowFallbackPct}%${row.belowFallbackPct >= 50 ? '  ⚠ 多数 429 会在 1 小时内快速回撞，注意升级锁号次数' : ''}`);
        }
    }

    line('');
    line('## 四、现行配置 vs 默认值（只列改过的项）');
    if (report.drift.length === 0) {
        line('  全部等于默认值。');
    } else {
        for (const row of report.drift) {
            const ratio = row.ratio === null ? '' : `  ×${row.ratio}`;
            line(`  ${row.key.padEnd(32)} ${String(row.current).padStart(7)}  （默认 ${row.fallback}）${ratio}`);
        }
    }

    line('');
    line('## 五、规则表 ↔ 管理台规则目录（按接入核对）');
    line(`  规则表 ${report.coverage.ruleCount} 条，Agent2API 页面目录 ${report.coverage.catalogCount} 行`);
    if (report.coverage.missing.length === 0) {
        line('  每条规则都能在对应接入的页面上找到（source 对得上）。');
    } else {
        line('  ⚠ 以下规则在页面上没有对应行（页面没写等于没交付）：');
        for (const item of report.coverage.missing) {
            line(`     - [${item.access}] ${item.id}（${item.label}）`);
        }
    }

    line('');
    line('## 六、此刻挂着的暂停');
    if (report.live.locks === null) {
        line('  接口读不到，未采集。');
    } else {
        const locks = report.live.locks;
        line(`  共 ${locks.total} 条`);
        line(`  按类型：${locks.byType.map(row => `${row.type}×${row.count}`).join('  ') || '无'}`);
        for (const row of locks.byReason.slice(0, 8)) {
            line(`    ${String(row.count).padStart(3)}  ${row.reason}`);
        }
    }

    line('');
    line('## 七、可用渠道（纯文本小请求口径）');
    if (report.live.availability === null) {
        line('  接口读不到，未采集。');
    } else {
        const availability = report.live.availability;
        line(`  可用 ${availability.available} / ${availability.total}`);
        const rejected = (availability.rejected ?? []).map(row => `${row.reason}×${row.count}`).join('  ');
        const dropped = (availability.dropped ?? []).map(row => `${row.reason}×${row.count}`).join('  ');
        line(`  被挡：${rejected || '无'}`);
        line(`  掉队：${dropped || '无'}`);
    }

    line('');
    line('## 八、条目自动停用名单');
    if (report.live.modelDisable === null) {
        line('  接口读不到，未采集。');
    } else {
        const items = report.live.modelDisable.items ?? [];
        line(`  已停用 ${items.length} 条，观察中 ${(report.live.modelDisable.watching ?? []).length} 条`);
        for (const item of items.slice(0, 10)) {
            line(`    ${item.provider} × ${item.model}（${item.reason ?? ''}）`);
        }
    }

    line('');
    line('='.repeat(78));
    line('判断口径与建议格式见 SKILL.md：太保守 / 遗漏 / 一致性 三条判据。');
    line('本脚本只采集，不改任何配置与代码。');
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (!fs.existsSync(options.dataDir)) {
        console.error(`流水目录不存在：${options.dataDir}`);
        process.exit(1);
    }

    // 先取现行配置：重判必须按运行中的配置来，不能用默认值冒充
    const configResponse = await fetchJson(options.baseUrl, '/api/router/config');
    const routing = configResponse?.routing ?? {};
    options.routing = routing;

    const scan = scanRequests(options);
    const escalations = scanEscalations(options);
    const [locks, availability, modelDisable] = await Promise.all([
        fetchJson(options.baseUrl, '/api/router/locks'),
        fetchJson(options.baseUrl, '/api/router/availability'),
        fetchJson(options.baseUrl, '/api/router/model-disable')
    ]);

    const report = {
        at: new Date().toISOString(),
        options: { days: options.days, minCount: options.minCount, dataDir: options.dataDir, baseUrl: options.baseUrl },
        scan: {
            files: scan.files,
            totalAttempts: scan.totalAttempts,
            failedAttempts: scan.failedAttempts,
            clientGone: scan.clientGone,
            streamBroken: scan.streamBroken,
            rows: scan.rows,
            // 保持 Map：报告里要按 failKind 排序统计，转成普通对象会丢顺序
            kindByProvider: Object.fromEntries(
                [...scan.kindByProvider.entries()].map(([kind, perProvider]) => [kind, Object.fromEntries(perProvider)])
            ),
            recover: scan.recover
        },
        escalations,
        drift: checkConfigDrift(routing),
        coverage: checkRuleCoverage(routing),
        live: {
            config: configResponse === null ? null : 'ok',
            locks: locks === null ? null : summarizeLocks(locks),
            availability: availability ?? null,
            modelDisable: modelDisable ?? null
        }
    };

    if (options.out) {
        fs.mkdirSync(path.dirname(options.out), { recursive: true });
        fs.writeFileSync(options.out, JSON.stringify(report, null, 2), 'utf8');
    }
    if (options.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        printHuman(report);
        if (options.out) {
            console.log(`\n完整报告已存：${options.out}`);
        }
    }
}

main().catch((error) => {
    console.error(`审计失败：${error?.message ?? error}`);
    process.exit(1);
});
