/**
 * AIHOT 官方价（2026-12-11 加）：Agent2API 归档/折叠时算成本用。
 *
 * 与日报面板 server/src/services/aihotPricing.js 同一套算法（那边给 WorkBuddy 用）：
 *   · 价表 = 本库 router_aihot_model（任务 13 每天落库的 AIHOT 榜单）；
 *   · 三档 = 缓存命中 / 未命中输入 / 输出，单位「元 / 百万 token」；
 *   · DeepSeek 系榜单价是**谷时价**，峰不峰按**请求发生的时刻**判：
 *     工作日 09:00–12:00、14:00–18:00（北京时间，法定节假日除外）算峰时，价 × 峰谷比；
 *     其余时段按榜单价。峰谷比读同库 sys_cfg 的 aitask.costPeakInput / costOffPeakInput
 *     （面板「系统配置 → AI 任务」维护），读不到按官方口径回退 2（空闲时段价 = 高峰时段价的一半）。
 *     判据与网关 peak.rs 一致（网关按 UTC 1–3 / 6–9 点算，换算过来正是北京 9–12 / 14–18）。
 *
 * ⚠️ 两处同源：改这里的匹配或折峰口径，必须同改面板的 aihotPricing.js（反之亦然）——
 *    否则 WorkBuddy 与 Agent2API 两本账会用两把尺，同一个模型算出两个价。
 *
 * 为什么放在 Router：Agent2API 的明细归档与日/月折叠都在 Router（与 WorkBuddy 在面板归档
 * 是同一条路子），成本要在入库那一刻算好冻结，历史金额不随后续调价变化。
 *
 * 名字匹配（与面板同一套）：上游模型 id 常带渠道自己的前后缀，榜单里没有这些写法 ——
 *   sn-minimax-m4                         → MiniMax-M4
 *   person-glm-5-3-flash-261111           → GLM-5.3 Flash
 *   deepseek-ai/DeepSeek-V4.1-Flash-1017  → DeepSeek V4.1 Flash 1017
 *   deepseek-v4.1-flash-max               → DeepSeek V4.1 Flash（max 是 reasoning 档位）
 *   GLM-5.4-Trial                         → GLM-5.4（Trial 是同一款的渠道变体标记，2026-12-11 架构师确认）
 *   glm-5.3-flashx / -flashx-max / -flashx-legal → GLM-5.3 Flash × 2.5（倍率表，见 PRICE_MULTIPLIERS）
 * 只剥上面这几种已核实的写法；其余认不准的后缀不剥 —— 宁可算不出（NULL，页面标「未计价」），
 * 也不拿基础款的价格冒充。
 */
import { queryRows } from './db.js';

/** 价表缓存：60 秒内复用，别每行都去读一次库。 */
const PRICE_TTL_MS = 60_000;

/** 渠道前缀（上游模型 id 自带，不是型号的一部分） */
const STRIP_PREFIXES = ['sn-', 'person-', 'deepseek-ai/'];
/** 推理档 / 渠道变体后缀（reasoning:"max" 是档位；Trial 是同一款的渠道变体标记；legal 是 flashx 的内容合规变体） */
const STRIP_SUFFIXES = ['-max', '-trial', '-legal'];

/** 别名表：上游写法 → 榜单里的模型名（只登记人工核对过的对应关系）。 */
const ALIASES = {
    // 面板里叫 deepseek-v4-pro，榜单上是「DeepSeek V4 Pro 0813」（Preview 是另一个模型，不混）
    'deepseekv4pro': ['deepseekv4pro0813'],
    // 渠道叫 DeepSeek-Flash / deepseek-flash（quwork、minimax-code），榜单上是「DeepSeek V4.1 Flash」：
    // 官方 API 名就是 deepseek-flash（知识库 ds-v41f 条目），同名指回基础款，目录价也同口径 ¥1/¥4
    'deepseekflash': ['deepseekv41flash'],
    // trae-cn 的上下文档位变体（350K / 400K / 450K / 500K，带不带 -max 各一份）：
    // 模型本身是 DeepSeek V4.1 Flash，只是渠道按上下文窗口分了档；
    // 候选键剥不掉「-450K」这种档位（结尾是字母不是纯数字），只能逐档登记。
    // 带 -max 的变体不用单列：剥离规则先去 -max，就落到下面这四个键上。
    'deepseekv41flash350k': ['deepseekv41flash'],
    'deepseekv41flash400k': ['deepseekv41flash'],
    'deepseekv41flash450k': ['deepseekv41flash'],
    'deepseekv41flash500k': ['deepseekv41flash'],
    // loomy 的 deepseek-v4-flash-1017：知识库已归到 ds-v41f-1017 快照行（V4 系 1017 快照），
    // 榜上那一行叫「DeepSeek V4.1 Flash 1017」，价格同口径 ¥1/¥4
    'deepseekv4flash1017': ['deepseekv41flash1017']
};

/**
 * 按倍率推导的价（2026-12-11 架构师确认）：榜单没收录、但确认是某款模型 N 倍价的变体。
 * glm-5.3-flashx = glm-5.3-flash × 2.5（网关官方目录同口径：2.0/7.0 对 0.8/2.8）。
 * 三档一起乘（缓存价同比例）；基础款缺哪档就保持 null，不凭空造。
 */
const PRICE_MULTIPLIERS = {
    'glm53flashx': { base: 'glm53flash', factor: 2.5 }
};

/**
 * 2026 年法定节假日（`MM-DD`，与网关 peak.rs 的名单逐条一致）：
 * DeepSeek 峰谷判据里节假日不算工作日。跨年要补下一年的名单 —— 漏一天，那天的账就按峰价算错。
 */
const CN_HOLIDAYS_2026 = [
    '01-01', '01-02', '01-03',
    '02-15', '02-16', '02-17', '02-18', '02-19', '02-20', '02-21', '02-22', '02-23',
    '04-04', '04-05', '04-06',
    '05-01', '05-02', '05-03', '05-04', '05-05',
    '06-19', '06-20', '06-21',
    '09-25', '09-26', '09-27',
    '10-01', '10-02', '10-03', '10-04', '10-05', '10-06', '10-07'
];

/**
 * 缓存代理（2026-12-18 加，架构师定）：上游不回传缓存读数的渠道，按同类渠道的
 * 实测缓存率折算，不再整段按输入原价计。
 *
 * 背景（2026-12-18 实锤）：trae（= Trae Global）的计费插件在 Global 站没有结算接口
 * （billing host 不解析，「这个 realm 不读结算」），token_usage 的缓存计数恒为 0 ——
 * 插件注释原话：真实缓存计数 token_usage 常报 0，要去结算接口拿。trae-cn 有接口，
 * 实测加权缓存率 99.15%；同款模型（DeepSeek V4.1 Flash 系）在 trae-cn 98.72%、
 * 在 trae 全部 976 行明细里 cache_read 一行非 0 都没有 —— 是「读不到」，不是「没缓存」。
 * 整段按输入原价计曾把 trae 20.8 亿 token 算成 ¥4340（占 Agent2API 累计 55%）。
 *
 * 规则：provider 命中 CACHE_PROXY 且该行 cached_tokens=0 且有输入量时，
 * 未命中输入按「输入 × (1 - 率)」折算（即按率折出命中段走缓存价）。率钉死成常数：
 * 结算接口哪天恢复了，把对应条目删掉就回到原口径；历史金额用回填脚本重算。
 *
 * ⚠️ 率的出处要可复算：trae-cn 日聚合（agent2api_usage_daily, provider='trae-cn'）
 *    SUM(cached_tokens)/SUM(prompt_tokens)，2026-12-18 实测 0.9915，clamp 到 0.989
 *    留未命中余量。改率要连回填脚本（server/scripts/backfill-cache-proxy.mjs）一起改。
 */
const CACHE_PROXY = {
    // provider → 代理缓存率（0~1）。trae-cn 实测 99.15%，clamp 0.989 留余量。
    trae: 0.989
};

/** 代理规则只读副本（回填脚本按它决定只重算哪些渠道的历史） */
export function cacheProxyProviders() {
    return Object.keys(CACHE_PROXY);
}

/** 数字取值：拿不到就 0。 */
function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

/** 模型名归一化：小写 + 只留字母数字。 */
function nameKey(value) {
    return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 去掉结尾的日期/序号后缀（-1017、-0813、-20260813 之类），用于同名不同快照的匹配。 */
function stripDateSuffix(key) {
    return String(key || '').replace(/[0-9]{3,8}$/, '');
}

/**
 * 一个上游模型名 → 按优先级排好的候选键（都做过归一化）。
 * 依次是：原名、去日期后缀、剥渠道前缀、剥推理档后缀、前后缀都剥（各自再试一次去日期后缀）。
 */
function modelKeyCandidates(model) {
    const raw = String(model ?? '').trim().toLowerCase();
    const keys = [];
    const push = (value) => {
        const key = nameKey(value);
        if (key && !keys.includes(key)) {
            keys.push(key);
        }
    };
    push(raw);
    push(stripDateSuffix(nameKey(raw)));
    let cutHead = raw;
    for (const prefix of STRIP_PREFIXES) {
        if (cutHead.startsWith(prefix)) {
            cutHead = cutHead.slice(prefix.length);
        }
    }
    push(cutHead);
    push(stripDateSuffix(nameKey(cutHead)));
    let cutTail = raw;
    for (const suffix of STRIP_SUFFIXES) {
        if (cutTail.endsWith(suffix)) {
            cutTail = cutTail.slice(0, -suffix.length);
        }
    }
    push(cutTail);
    push(stripDateSuffix(nameKey(cutTail)));
    let cutBoth = cutHead;
    for (const suffix of STRIP_SUFFIXES) {
        if (cutBoth.endsWith(suffix)) {
            cutBoth = cutBoth.slice(0, -suffix.length);
        }
    }
    push(cutBoth);
    push(stripDateSuffix(nameKey(cutBoth)));
    return keys;
}

/**
 * 创建 AIHOT 计价器。
 *
 * @param {object} options
 * @param {object} options.pool MySQL 连接池（Router 的 routingStore.pool，库 daily_panel）
 * @returns {{priceOf: Function, costOfRow: Function, costOfRows: Function, reload: Function}}
 */
export function createAihotCost({ pool }) {
    /** 查询返回 rows（解包收敛进 db.js 的 queryRows，注入本模块的池） */
    const q = (sql, params = []) => queryRows(pool, sql, params);

    /** 价表缓存；map = 归一化模型名 → 价，alias = 去日期后缀的备用索引 */
    let cache = { at: 0, map: null, alias: null, ratio: 2 };

    /**
     * DeepSeek 峰谷比：读面板维护的 sys_cfg（同一个库），读不到按官方 2。
     * 与面板 aihotPricing.deepseekPeakRatio 同一口径（默认值也一致）。
     */
    async function readPeakRatio() {
        try {
            const rows = await q(
                `SELECT cfg_key, cfg_value FROM sys_cfg WHERE cfg_key IN (?, ?)`,
                ['aitask.costPeakInput', 'aitask.costOffPeakInput']
            );
            const values = new Map((rows || []).map((row) => [String(row.cfg_key), Number(row.cfg_value)]));
            const peak = values.get('aitask.costPeakInput');
            const off = values.get('aitask.costOffPeakInput');
            if (peak > 0 && off > 0) {
                const ratio = peak / off;
                if (ratio > 0 && ratio <= 10) {
                    return ratio;
                }
            }
        } catch {
            // sys_cfg 表不存在 / 读不到：按官方口径
        }
        return 2;
    }

    /** 读价表：一次把整张表读进内存（表不大，一天一个快照）。 */
    async function loadPriceMap(force = false) {
        const now = Date.now();
        if (!force && cache.map && now - cache.at < PRICE_TTL_MS) {
            return cache.map;
        }
        const rows = await q(
            `SELECT model_key, model, vendor, input_cny, output_cny, cache_cny, price_text, snapshot_date
               FROM router_aihot_model`
        ).catch(() => []);
        const map = new Map();
        const alias = new Map();
        for (const row of rows || []) {
            const key = String(row.model_key || nameKey(row.model));
            const item = {
                model: String(row.model || ''),
                vendor: String(row.vendor || ''),
                input: row.input_cny == null ? null : Number(row.input_cny),
                output: row.output_cny == null ? null : Number(row.output_cny),
                cache: row.cache_cny == null ? null : Number(row.cache_cny),
                priceText: String(row.price_text || ''),
                snapshotDate: row.snapshot_date ? String(row.snapshot_date).slice(0, 10) : ''
            };
            map.set(key, item);
            // 去日期后缀的第二个索引：「DeepSeek V4 Pro 0813」与「deepseek-v4-pro」这样能对上
            const bare = stripDateSuffix(key);
            if (bare && bare !== key && !map.has(bare)) {
                alias.set(bare, item);
            }
        }
        cache = { at: now, map, alias, ratio: await readPeakRatio() };
        return map;
    }

    /**
     * 查某个模型的官方价：按候选键顺序命中，最后走别名表；都不上返回 null。
     * DeepSeek 系返回折峰后的忙时价（band='peak'），其余原价（band=''）。
     */
    async function priceOf(model) {
        const found = await resolvePrice(model);
        return found?.price ?? null;
    }

    /**
     * 查价并说明「怎么命中的」：价格计算诊断页用。
     *
     * 命中路径（match 字段）：
     *   exact  = 候选键直接命中价表（含价表内的「去日期后缀」第二索引）
     *   alias  = 靠人工别名表 ALIASES 指过去的
     *   derive = 靠倍率表 PRICE_MULTIPLIERS 推出来的（基础款 × 倍率）
     *   none   = 榜上查无此名 → 计价器返回 null，这部分调用记「未计价」
     *
     * 返回 { price, match, matchedKey, matchedModel, candidates }：
     *   price        = 命中的价（没有则 null）
     *   matchedKey   = 命中的那个键（诊断页显示「按哪个键对上的」）
     *   matchedModel = 价表里的模型名（alias / derive 时是基础款名）
     *   candidates   = 本次试过的候选键（按顺序），页面里展开可看匹配过程
     */
    async function resolvePrice(model) {
        const keys = modelKeyCandidates(model);
        if (!keys.length) {
            return { price: null, match: 'none', matchedKey: '', matchedModel: '', candidates: [] };
        }
        const map = await loadPriceMap();
        // ① 价表直接命中（含「去日期后缀」第二索引）
        for (const candidate of keys) {
            const hit = map.get(candidate) || cache.alias?.get(candidate) || null;
            if (hit) {
                return {
                    price: { ...hit, band: '' },
                    match: 'exact',
                    matchedKey: candidate,
                    matchedModel: String(hit.model || ''),
                    candidates: keys
                };
            }
        }
        // ② 人工别名表
        for (const candidate of keys) {
            const targets = ALIASES[candidate] || [];
            for (const target of targets) {
                const found = map.get(target);
                if (found) {
                    return {
                        price: { ...found, band: '' },
                        match: 'alias',
                        matchedKey: candidate,
                        matchedModel: String(found.model || ''),
                        candidates: keys
                    };
                }
            }
        }
        // ③ 倍率推导
        for (const candidate of keys) {
            const rule = PRICE_MULTIPLIERS[candidate];
            if (!rule) {
                continue;
            }
            const base = await resolvePrice(rule.base);
            if (base.price) {
                const b = base.price;
                return {
                    price: {
                        model: b.model,
                        vendor: b.vendor,
                        input: b.input == null ? null : b.input * rule.factor,
                        output: b.output == null ? null : b.output * rule.factor,
                        cache: b.cache == null ? null : b.cache * rule.factor,
                        priceText: b.priceText,
                        snapshotDate: b.snapshotDate,
                        band: '',
                        derived: `${rule.base} × ${rule.factor}`
                    },
                    match: 'derive',
                    matchedKey: candidate,
                    matchedModel: String(b.model || ''),
                    candidates: keys
                };
            }
            break;
        }
        // ④ 榜上查无此名
        return { price: null, match: 'none', matchedKey: '', matchedModel: '', candidates: keys };
    }

    /**
     * 某时刻是不是 DeepSeek 的忙时（峰）：
     * 工作日 09:00–12:00、14:00–18:00（北京时间），法定节假日不算工作日。
     * 判据与网关 peak.rs 一致（网关按 UTC 1–3 / 6–9 点算，换算过来正好是北京 9–12 / 14–18）。
     *
     * @param {number} atMs 时刻（epoch 毫秒；Router 的 ts 列就是毫秒）
     * @returns {boolean} true = 峰时（价 × 峰谷比）
     */
    function isDeepSeekPeakAt(atMs) {
        const ms = Number(atMs);
        if (!Number.isFinite(ms) || ms <= 0) {
            return false;
        }
        const bj = new Date(ms + 8 * 60 * 60 * 1000);   // 毫秒 → 北京时间的 UTC 视角
        const day = bj.getUTCDay();
        if (day === 0 || day === 6) {
            return false;                                 // 周末不是工作日
        }
        const mmdd = `${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`;
        if (bj.getUTCFullYear() === 2026 && CN_HOLIDAYS_2026.includes(mmdd)) {
            return false;                                 // 法定节假日
        }
        const hour = bj.getUTCHours();
        return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
    }

    /**
     * 一组 token 按给定倍率算钱（元）。
     * @param {object} price 基准价 {input, output, cache}
     * @param {object} tokens {prompt_tokens, completion_tokens, cached_tokens}
     * @param {number} ratio 倍率（1 = 谷价，峰谷比 = 峰价）
     * @returns {number|null} 算不出（缺档位价 / 没有 token）返回 null
     */
    function costOfTokens(price, tokens, ratio) {
        const hit = num(tokens?.cached_tokens);
        const miss = Math.max(0, num(tokens?.prompt_tokens) - hit);
        const out = num(tokens?.completion_tokens);
        if (hit === 0 && miss === 0 && out === 0) {
            return null;
        }
        if (hit > 0 && price.cache == null) {
            return null;
        }
        if (miss > 0 && price.input == null) {
            return null;
        }
        if (out > 0 && price.output == null) {
            return null;
        }
        const cny = (
            hit * (price.cache ?? 0)
            + miss * (price.input ?? 0)
            + out * (price.output ?? 0)
        ) * ratio / 1e6;
        return Math.round(cny * 1e6) / 1e6;
    }

    /**
     * 缓存代理折算：provider 命中 CACHE_PROXY 且该组 token 的缓存读数为 0、有输入量时，
     * 按代理率把输入折成「命中 / 未命中」两段（只影响金额与 band，原始 token 读数不改）。
     * 返回 { tokens, proxy }：tokens 是折后的 token 对象，proxy=true 表示用了代理。
     */
    function applyCacheProxy(provider, tokens) {
        const rate = CACHE_PROXY[String(provider || '').trim().toLowerCase()];
        if (!(rate > 0)) {
            return { tokens, proxy: false };
        }
        const prompt = num(tokens?.prompt_tokens);
        const cached = num(tokens?.cached_tokens);
        // 上游已经报了缓存命中（哪怕很少）就不代理：有实测就用实测
        if (!(prompt > 0) || cached > 0) {
            return { tokens, proxy: false };
        }
        const hit = Math.round(prompt * rate);
        return { tokens: { ...tokens, cached_tokens: hit }, proxy: true };
    }

    /** 计价档位标记：peak=DeepSeek 忙时峰价；proxy=缓存代理折算；两者可叠加 */
    function bandOf(peak, proxy) {
        const parts = [];
        if (peak) parts.push('peak');
        if (proxy) parts.push('proxy');
        return parts.join('+');
    }

    /**
     * 一行调用的官方价成本（元）。返回 { cny, band }，算不出返回 null。
     * row 需要：model / prompt_tokens / completion_tokens / cached_tokens；
     * provider 可选（命中 CACHE_PROXY 时按代理缓存率折算）；
     * DeepSeek 系还要 at_ts（epoch 毫秒）—— 落在忙时按峰价 × 峰谷比，其余按榜单价（谷价）。
     * 一个 token 都没有 = 这行没 usage 块，算不出（不拿 0 元冒充）。
     */
    async function costOfRow(row) {
        const price = await priceOf(row?.model);
        if (!price) {
            return null;
        }
        const peak = nameKey(price.vendor) === 'deepseek' && isDeepSeekPeakAt(row?.at_ts);
        const ratio = peak ? (cache.ratio || 2) : 1;
        const px = applyCacheProxy(row?.provider, row);
        const cny = costOfTokens(price, px.tokens, ratio);
        if (cny === null) {
            return null;
        }
        return { cny, band: bandOf(peak, px.proxy) };
    }

    /**
     * 聚合行算钱：峰时段 token 按峰价、其余按谷价，分别算再相加。
     * 聚合行没有逐条时刻时用它（日/月的网关聚合、活水分组）。
     *
     * @param {string} model 模型名
     * @param {object} peak 峰时段 token {prompt_tokens, completion_tokens, cached_tokens}
     * @param {object} off 非峰时段 token（同上）
     * @param {string} [provider] 渠道（命中 CACHE_PROXY 时按代理缓存率折算）
     * @returns {Promise<{cny: number, band: string}|null>}
     */
    async function costOfSplit(model, peak, off, provider = '') {
        const price = await priceOf(model);
        if (!price) {
            return null;
        }
        const isDeepseek = nameKey(price.vendor) === 'deepseek';
        if (!isDeepseek) {
            // 非 DeepSeek 没有峰谷计费：峰/谷两组 token 合起来按基准价算
            const merged = {
                prompt_tokens: num(peak?.prompt_tokens) + num(off?.prompt_tokens),
                completion_tokens: num(peak?.completion_tokens) + num(off?.completion_tokens),
                cached_tokens: num(peak?.cached_tokens) + num(off?.cached_tokens)
            };
            const px = applyCacheProxy(provider, merged);
            const totalAll = costOfTokens(price, px.tokens, 1);
            return totalAll === null ? null : { cny: totalAll, band: bandOf(false, px.proxy) };
        }
        const ratio = cache.ratio || 2;
        const peakPx = applyCacheProxy(provider, peak);
        const offPx = applyCacheProxy(provider, off);
        const peakCost = costOfTokens(price, peakPx.tokens, ratio);
        const offCost = costOfTokens(price, offPx.tokens, 1);
        const total = peakCost === null
            ? null
            : (offCost === null ? peakCost : Math.round((peakCost + offCost) * 1e6) / 1e6);
        if (total === null) {
            return null;
        }
        return { cny: total, band: bandOf(true, peakPx.proxy || offPx.proxy) };
    }

    /** 批量算：一次读价表，逐行算。返回值与输入等长，元素 null 表示「算不出价」。 */
    async function costOfRows(rows) {
        if (!Array.isArray(rows) || rows.length === 0) {
            return [];
        }
        await loadPriceMap();
        const out = [];
        for (const row of rows) {
            out.push(await costOfRow(row));
        }
        return out;
    }

    return {
        priceOf,
        resolvePrice,
        costOfRow,
        costOfSplit,
        costOfRows,
        reload: () => loadPriceMap(true)
    };
}

/**
 * 别名表 / 倍率表的只读快照：价格计算诊断页要展示「当前有哪些兜底规则」。
 * 页面只读不改（要改得挪进 MySQL），这里把两份表原样交出去。
 */
export function priceFallbackRules() {
    return {
        aliases: Object.entries(ALIASES).map(([from, targets]) => ({ from, targets: [...targets] })),
        multipliers: Object.entries(PRICE_MULTIPLIERS).map(([key, rule]) => ({
            key,
            base: rule.base,
            factor: rule.factor
        })),
        stripPrefixes: [...STRIP_PREFIXES],
        stripSuffixes: [...STRIP_SUFFIXES],
        // 缓存代理（2026-12-18 加）：上游不回传缓存读数的渠道按此率折算命中段
        cacheProxy: Object.entries(CACHE_PROXY).map(([provider, rate]) => ({ provider, rate }))
    };
}
