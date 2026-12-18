import Redis from 'ioredis';

/**
 * 运行时惩罚状态的 Redis 持久化（重启恢复）。
 *
 * 持久化的是「绝对截止时刻」直到毫秒值；Redis TTL 只负责到期自动清键，
 * 恢复与判定都以 until 值为准（TTL 被 NOEVICT / 时钟差异扰动也不影响正确性）。
 *
 * 持久化范围（架构师定的）：
 * - 账号冷却 cool / 渠道退避 chan / 429 升级计数 strike / 特性限制 feat / 模型条目排除 mexcl /
 *   号×模型排除 amexcl / 图片能力屏蔽 novis / 上下文上限 ctxcap；
 * - 活跃号 act + 换号锁 slock 成对持久化（2026-12-01 起）：只存锁是空操作——重启后活跃号丢了，
 *   首个请求会「首次激活」当场发新锁盖掉恢复出来的旧锁；成对存、成对恢复锁才真跨重启；
 * - 处理中、轮换游标不持久化：处理中重启本来就该归零，游标丢一轮无碍。
 *
 * 失败口径：Redis 不是转发的依赖 —— 写穿 fire-and-forget（吞错记日志）、
 * 连不上降级纯内存照跑，ioredis 后台重连，连上后写入自动恢复。
 */

/** 键分类（keyPrefix 之后的第二段），恢复时按类灌回 channelState。 */
export const KINDS = {
    /** 账号本侧冷却：value = until ms */
    ACCOUNT_COOLDOWN: 'cool',
    /** 渠道短退避：value = until ms */
    CHANNEL_BACKOFF: 'chan',
    /** 429 升级计数：value = 窗口内撞车时刻列表（JSON 数组，毫秒时间戳） */
    RATE_LIMIT_STRIKES: 'strike',
    /** 账号特性限制：value = 该特性的 until ms */
    FEATURE_BLOCK: 'feat',
    /** 模型条目排除：value = until ms */
    MODEL_EXCLUSION: 'mexcl',
    /** 号 × 模型排除：value = until ms（这个号没这个模型的权限） */
    ACCOUNT_MODEL_EXCLUSION: 'amexcl',
    /** 图片能力屏蔽：value = until ms（model 为 '*' 表示整条渠道） */
    VISION_BLOCK: 'novis',
    /** 上下文上限：value = { until, reason, tokens } */
    CONTEXT_CAP: 'ctxcap',
    /** 渠道活跃号：value = accountId 原文（与 slock 成对写） */
    ACTIVE_ACCOUNT: 'act',
    /** 渠道换号锁：value = until ms（与 act 成对写） */
    SWITCH_LOCK: 'slock'
};

/** 活跃号键的兜底 TTL：没有自然到期时刻，给个长窗防孤儿键。 */
const ACTIVE_ACCOUNT_TTL_SEC = 7 * 24 * 3600;

/**
 * 锁值序列化：`{ until, reason }`。
 * 旧版本写的是纯数字（until ms），读取端两种都认——升级过程中不会把老锁丢掉。
 */
function lockValue(untilMs, reason) {
    return JSON.stringify({
        until: Math.round(Number(untilMs) || 0),
        reason: typeof reason === 'string' ? reason : ''
    });
}

/**
 * 锁值解析：新格式 JSON 对象或旧格式纯数字；非法返回 null。
 * 只用于冷却 / 退避 / 特性 / 条目排除四类，换号锁仍按纯数字走。
 */
function parseLockValue(raw) {
    if (typeof raw === 'string' && raw.trim().startsWith('{')) {
        try {
            const decoded = JSON.parse(raw);
            const until = Number(decoded?.until);
            if (Number.isFinite(until) && until > 0) {
                return {
                    until,
                    reason: typeof decoded.reason === 'string' ? decoded.reason : ''
                };
            }
        } catch {
            // 坏 JSON 落回数字解析
        }
    }
    const until = Number(raw);
    if (!Number.isFinite(until) || until <= 0) {
        return null;
    }
    return { until, reason: '' };
}

/**
 * 键名片段编码：provider / 账号 / 模型可能带冒号、反斜杠、中文，统一 encodeURIComponent
 * 防止片段自带分隔符导致串键。
 *
 * toWellFormed 兜底：上游目录里的模型 id / 账号名可能带孤立代理字符（JSON 里的 "\ud800"），
 * 直接 encodeURIComponent 会抛 URIError。写穿是 fire-and-forget 的钩子，异常会从
 * channelState 的失败处理（那里没有 try）穿透出去 —— 一次受控的上游失败就变成未捕获异常。
 * toWellFormed 把孤立代理换成 U+FFFD 再编码，正常字符串完全不受影响。
 */
function encodePart(part) {
    return encodeURIComponent(String(part).toWellFormed());
}

/**
 * 拼一条状态的完整键（不含 keyPrefix —— ioredis 的 keyPrefix 选项会自动补）。
 */
export function buildKey(kind, parts) {
    return `${KINDS[kind] ? KINDS[kind] : kind}:${parts.map(encodePart).join(':')}`;
}

/**
 * 解析恢复出来的键：[kind, ...parts（已解码）]。不认识的分类返回 null。
 * 单个片段解码失败（手工塞进去的非法百分号编码）只丢那个片段——
 * 抛错会让整个 SCAN 恢复中断，一枚坏键连累全部惩罚状态。
 */
export function parseKey(key) {
    const segments = key.split(':');
    const kind = segments[0];
    const known = Object.values(KINDS).includes(kind);
    if (!known || segments.length < 2) {
        return null;
    }
    try {
        return { kind, parts: segments.slice(1).map(decodeURIComponent) };
    } catch {
        return null;
    }
}

/**
 * 创建持久化层。
 *
 * @param {object} options
 * @param {object} options.redis    config.redis 分区（enabled/host/port/password/keyPrefix/…）
 * @param {Function} options.logLine  日志工具（scope, message）
 */
export function createStatePersistence({ redis, logLine }) {
    const cfg = redis ?? {};
    const enabled = cfg.enabled !== false;
    /**
     * 键前缀：空值回落默认 a2a:router:。
     * 原来直接 String(cfg.keyPrefix ?? 'a2a:router:') —— 配成空串 / 空白时前缀就是空，
     * 后果有两个：① SCAN MATCH '*' 会把共享实例上别的系统的键全扫一遍（红线是只碰 a2a:router:），
     * ② 写穿键落到裸键名上，与本机其它程序撞名。空值一律当「没配」。
     */
    const configuredPrefix = String(cfg.keyPrefix ?? '').trim();
    const keyPrefix = configuredPrefix || 'a2a:router:';
    const prefixWasBlank = cfg.keyPrefix !== undefined && cfg.keyPrefix !== null && !configuredPrefix;
    if (enabled && prefixWasBlank) {
        logLine('state', `Redis keyPrefix 配成空值，已回落默认 ${keyPrefix}（空前缀会扫到共享实例上别的系统的键）`);
    }
    let client = null;
    /** 已知断开 = true（连接就绪后翻转 false）；初值乐观：就绪前的写尝试失败也会被吞掉，不丢主流程 */
    let degraded = false;
    /** 写失败日志节流时刻：Redis 长时间不可用时别每条冷却都刷一行 */
    let lastWriteErrorLogAt = 0;
    /** 活跃号续期周期：每小时把 act 键 TTL 顶回满窗，别让长期稳定的渠道掉键 */
    const ACTIVE_ACCOUNT_REFRESH_MS = 60 * 60 * 1000;
    let lastActiveRefreshAt = 0;

    if (enabled) {
        client = new Redis({
            host: cfg.host ?? '127.0.0.1',
            port: Number(cfg.port) || 6379,
            password: cfg.password || undefined,
            keyPrefix,
            connectTimeout: Number(cfg.connectTimeoutMs) || 2000,
            retryStrategy: () => Math.max(500, Number(cfg.reconnectDelayMs) || 3000),
            // 不排队：Redis 不通时写立即失败（吞掉），避免恢复瞬间积压一波过期写
            enableOfflineQueue: false,
            // 共享实例上别改全局配置，也别被别人 maxmemory-policy 误伤后重试到死
            maxRetriesPerRequest: 1,
            lazyConnect: false
        });
        client.on('ready', () => {
            degraded = false;
            logLine('state', `Redis 已连接（${cfg.host ?? '127.0.0.1'}:${cfg.port ?? 6379}，前缀 ${keyPrefix}*），惩罚状态持久化生效`);
        });
        client.on('error', (error) => {
            // 断连是常态：只降级不刷屏，恢复时打一条
            if (!degraded) {
                degraded = true;
                logLine('state', `Redis 断开，惩罚状态降级为纯内存（重启会丢）：${error.message}`);
            }
        });
    }

    /**
     * 写穿：TTL 秒数 > 0 才写（<= 0 说明已经过期，写了也是垃圾）。
     * fire-and-forget：失败只记日志，绝不阻塞转发主流程。
     */
    function writeThrough(key, value, ttlSec) {
        if (!enabled || degraded || !client) {
            return;
        }
        const seconds = Math.ceil(Number(ttlSec) || 0);
        if (seconds <= 0) {
            return;
        }
        const payload = typeof value === 'string' ? value : JSON.stringify(value);
        client.set(key, payload, 'EX', seconds).catch((error) => {
            // 节流：同一分钟最多记一条，Redis 长时间断开时不刷屏
            const now = Date.now();
            if (now - lastWriteErrorLogAt > 60000) {
                lastWriteErrorLogAt = now;
                logLine('state', `Redis 写穿失败（不影响转发）：${error.message}`);
            }
        });
    }

    /**
     * 等连接就绪（最多 timeoutMs）：启动恢复时 SCAN 必须等连接建好再发，
     * 否则 enableOfflineQueue=false 会把没就绪的命令直接拒掉（2026-12-01 实踩）。
     * 等不到返回 false，调用方按空状态启动，不阻塞服务。
     */
    function waitForReady(timeoutMs) {
        if (!client) {
            return Promise.resolve(false);
        }
        if (client.status === 'ready') {
            return Promise.resolve(true);
        }
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                client.off('ready', onReady);
                resolve(false);
            }, Math.max(500, timeoutMs));
            function onReady() {
                clearTimeout(timer);
                resolve(true);
            }
            client.once('ready', onReady);
        });
    }

    /**
     * 启动恢复：SCAN 本前缀全部键，解析分类灌回 channelState.restoreFromPersistence。
     * 过期判定在 restore 里做（until > now 才收），这里只搬运。
     * options.accountExists(provider, accountId)：可选校验，活跃号已删的号与锁整对丢弃。
     * options.mapProvider(provider)：可选，把旧裸渠道 id 映射成复合键（多接入命名空间迁移）。
     * Redis 不可用返回 { ok: false, restored: 0 }，启动照常。
     */
    async function restore(channelState, options = {}) {
        if (!enabled || !client) {
            return { ok: false, restored: 0, reason: 'disabled' };
        }
        try {
            const ready = await waitForReady(Number(cfg.connectTimeoutMs) || 2000);
            if (!ready) {
                logLine('state', `Redis 连接未就绪（${Math.round((Number(cfg.connectTimeoutMs) || 2000) / 1000)}s 超时），按空状态启动；连上后写穿自动生效`);
                return { ok: false, restored: 0, reason: 'connectTimeout' };
            }
            const batches = [];
            let cursor = '0';
            do {
                // MATCH 显式带全前缀（ioredis 不给 SCAN 的 MATCH 自动补 keyPrefix，2026-12-01 实踩），
                // 共享实例上只扫本服务的键，别把别的系统扫进来
                const [next, keys] = await client.scan(cursor, 'MATCH', `${keyPrefix}*`, 'COUNT', 500);
                cursor = next;
                if (keys.length > 0) {
                    batches.push(keys);
                }
            } while (cursor !== '0');
            // 先把所有批次收齐再一次性灌回：act 与 slock 可能落在不同 SCAN 批，
            // 分批恢复会让「锁先到、号后到」的渠道把锁丢掉
            const entries = [];
            for (const keys of batches) {
                if (keys.length === 0) {
                    continue;
                }
                // scan 返回的键自带 keyPrefix 全名；mget 又会自动补一次前缀（同样实踩），
                // 这里剥掉前缀再喂给 mget，两边正好对齐
                const relativeKeys = keys
                    .filter(key => key.startsWith(keyPrefix))
                    .map(key => key.slice(keyPrefix.length));
                if (relativeKeys.length === 0) {
                    continue;
                }
                const values = await client.mget(...relativeKeys);
                for (let index = 0; index < relativeKeys.length; index++) {
                    const parsed = parseKey(relativeKeys[index]);
                    const raw = values[index];
                    if (!parsed || raw === null) {
                        continue;
                    }
                    let value = raw;
                    if (parsed.kind === KINDS.RATE_LIMIT_STRIKES) {
                        try {
                            value = JSON.parse(raw);
                        } catch {
                            continue;
                        }
                        if (!Array.isArray(value)) {
                            continue;
                        }
                    } else if (parsed.kind === KINDS.ACTIVE_ACCOUNT) {
                        // 活跃号是账号 id 原文（字符串），不走数值归一；空串丢弃
                        if (!raw) {
                            continue;
                        }
                    } else if (parsed.kind === KINDS.SWITCH_LOCK) {
                        // 换号锁仍是纯数字 until（与活跃号成对写）
                        value = Number(raw);
                        if (!Number.isFinite(value) || value <= 0) {
                            continue;
                        }
                    } else if (parsed.kind === KINDS.CONTEXT_CAP) {
                        // 上下文上限：{ until, reason, tokens }，tokens 必填
                        try {
                            value = JSON.parse(raw);
                        } catch {
                            continue;
                        }
                        if (!value || typeof value !== 'object' || !Number.isFinite(Number(value.tokens))) {
                            continue;
                        }
                        value.tokens = Number(value.tokens);
                    } else {
                        // 冷却 / 退避 / 特性 / 条目排除：新格式 { until, reason }；旧格式纯数字
                        value = parseLockValue(raw);
                        if (!value) {
                            continue;
                        }
                    }
                    // 多接入命名空间迁移：旧键的 provider 是裸渠道 id，交给调用方映射成
                    // `agent2api::<旧provider>`；不映射会恢复出读不到状态的孤儿键
                    let parts = parsed.parts;
                    if (typeof options.mapProvider === 'function' && parts.length > 0) {
                        const mapped = options.mapProvider(parts[0]);
                        if (typeof mapped === 'string' && mapped !== '') {
                            parts = [mapped, ...parts.slice(1)];
                        }
                    }
                    entries.push({ kind: parsed.kind, parts, value });
                }
            }
            const restored = channelState.restoreFromPersistence(entries, Date.now(), options);
            degraded = false;
            logLine('state', `惩罚状态恢复完成：${restored} 条（键前缀 ${keyPrefix}*）`);
            return { ok: true, restored };
        } catch (error) {
            logLine('state', `Redis 恢复失败，按空状态启动（不影响转发）：${error.message}`);
            return { ok: false, restored: 0, reason: error.message };
        }
    }

    /**
     * 健康读数：管理台展示当前模式（redis / memory / disabled）。
     */
    function info() {
        return {
            enabled,
            mode: !enabled ? 'disabled' : (degraded ? 'memory' : 'redis'),
            keyPrefix
        };
    }

    /**
     * 活跃号续期：把「内存里在场」的活跃号键重写一遍（SET 同值 + 满窗 TTL），节流到每小时一次。
     * 渠道可能几周不换号，没有续期的话键 7 天后自然过期，重启就丢活跃号。
     * 用 SET 而不是 EXPIRE：键被清过 / 当初没写进去也能顺手补上；
     * 只续内存里认得的号，Redis 里的孤儿键（已不在本进程）不续，交给 TTL 自然清掉。
     *
     * @param {Array<{provider: string, accountId: string}>} entries 在场的活跃号
     */
    function refreshActiveAccounts(entries) {
        if (!enabled || degraded || !client) {
            return;
        }
        const now = Date.now();
        if (now - lastActiveRefreshAt < ACTIVE_ACCOUNT_REFRESH_MS) {
            return;
        }
        lastActiveRefreshAt = now;
        for (const entry of entries ?? []) {
            if (!entry?.provider || !entry?.accountId) {
                continue;
            }
            writeThrough(buildKey(KINDS.ACTIVE_ACCOUNT, [entry.provider]), entry.accountId, ACTIVE_ACCOUNT_TTL_SEC);
        }
    }

    /**
     * 429 升级计数清零：升级锁号后内存里删了计数，Redis 键也得跟着删 ——
     * 只删内存的话，锁号期间重启会把旧计数灌回来，锁一到期首次 429 就直接再升级。
     * fire-and-forget：删失败不影响转发，最坏情况回到「重启后多锁一轮」的老行为。
     */
    function deleteRateLimitStrikes(provider) {
        if (!enabled || degraded || !client) {
            return;
        }
        client.del(buildKey(KINDS.RATE_LIMIT_STRIKES, [provider])).catch(() => {
            // 吞错：Redis 不在时内存仍是真源，不影响转发
        });
    }

    return {
        /** 各分类写穿入口（channelState 的钩子直接调） */
        /**
         * 账号冷却写穿：parts = [provider, accountId]（按号锁）。
         * 出口级锁多带一段出口：parts = [provider, egress, accountId] —— 恢复端按段数区分。
         */
        saveAccountCooldown(provider, accountId, untilMs, now, reason = '', egress = '') {
            const parts = egress
                ? [provider, egress, accountId]
                : [provider, accountId];
            writeThrough(buildKey(KINDS.ACCOUNT_COOLDOWN, parts), lockValue(untilMs, reason), (untilMs - now) / 1000);
        },
        saveChannelBackoff(provider, untilMs, now, reason = '') {
            writeThrough(buildKey(KINDS.CHANNEL_BACKOFF, [provider]), lockValue(untilMs, reason), (untilMs - now) / 1000);
        },
        /**
         * 429 升级计数写穿：records 是 `[{ at, accountId }]`（见 channelState.noteRateLimit），
         * 过期时间按「最后一条记录时刻 + 窗口」算 —— 窗口滑过之后这条键就没有意义了。
         */
        saveRateLimitStrikes(provider, records, windowSec, now) {
            const list = Array.isArray(records) ? records : [];
            const lastAt = list.length > 0 ? Number(list[list.length - 1]?.at) : NaN;
            const last = Number.isFinite(lastAt) ? lastAt : now;
            writeThrough(buildKey(KINDS.RATE_LIMIT_STRIKES, [provider]), list, (last - now) / 1000 + Math.max(1, windowSec));
        },
        deleteRateLimitStrikes,
        saveFeatureBlock(provider, accountId, feature, untilMs, now, reason = '') {
            writeThrough(buildKey(KINDS.FEATURE_BLOCK, [provider, accountId, feature]), lockValue(untilMs, reason), (untilMs - now) / 1000);
        },
        saveModelExclusion(provider, model, untilMs, now, reason = '') {
            writeThrough(buildKey(KINDS.MODEL_EXCLUSION, [provider, model]), lockValue(untilMs, reason), (untilMs - now) / 1000);
        },
        saveAccountModelExclusion(provider, accountId, model, untilMs, now, reason = '') {
            writeThrough(
                buildKey(KINDS.ACCOUNT_MODEL_EXCLUSION, [provider, accountId, model]),
                lockValue(untilMs, reason),
                (untilMs - now) / 1000
            );
        },
        saveVisionBlock(provider, model, untilMs, now, reason = '') {
            writeThrough(buildKey(KINDS.VISION_BLOCK, [provider, model]), lockValue(untilMs, reason), (untilMs - now) / 1000);
        },
        saveContextCap(provider, model, tokens, untilMs, now, reason = '') {
            writeThrough(
                buildKey(KINDS.CONTEXT_CAP, [provider, model]),
                { until: Math.round(Number(untilMs) || 0), reason: typeof reason === 'string' ? reason : '', tokens: Math.round(Number(tokens) || 0) },
                (untilMs - now) / 1000
            );
        },
        /** 活跃号写穿：值是账号 id 原文；锁与号成对，调用方先写号再写锁。 */
        saveActiveAccount(provider, accountId) {
            writeThrough(buildKey(KINDS.ACTIVE_ACCOUNT, [provider]), accountId, ACTIVE_ACCOUNT_TTL_SEC);
        },
        /** 换号锁写穿：value = until ms，TTL 就是剩余锁窗。 */
        saveSwitchLock(provider, untilMs, now) {
            writeThrough(buildKey(KINDS.SWITCH_LOCK, [provider]), untilMs, (untilMs - now) / 1000);
        },
        /** 活跃号续期入口（registry 账号同步成功后调用）。 */
        refreshActiveAccounts,
        restore,
        info
    };
}
