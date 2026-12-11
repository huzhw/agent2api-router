/**
 * AIHOT 官方价（2026-12-11 加）：Agent2API 归档/折叠时算成本用。
 *
 * 与日报面板 server/src/services/aihotPricing.js 同一套算法（那边给 WorkBuddy 用）：
 *   · 价表 = 本库 router_aihot_model（任务 13 每天落库的 AIHOT 榜单）；
 *   · 三档 = 缓存命中 / 未命中输入 / 输出，单位「元 / 百万 token」；
 *   · DeepSeek 系榜单价是谷时价，统一按忙时（峰）价给出：峰谷比读同库 sys_cfg 的
 *     aitask.costPeakInput / costOffPeakInput（面板「系统配置 → AI 任务」维护），
 *     读不到按官方口径回退 2（空闲时段价 = 高峰时段价的一半）。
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

/** 价表缓存：60 秒内复用，别每行都去读一次库。 */
const PRICE_TTL_MS = 60_000;

/** 渠道前缀（上游模型 id 自带，不是型号的一部分） */
const STRIP_PREFIXES = ['sn-', 'person-', 'deepseek-ai/'];
/** 推理档 / 渠道变体后缀（reasoning:"max" 是档位；Trial 是同一款的渠道变体标记；legal 是 flashx 的内容合规变体） */
const STRIP_SUFFIXES = ['-max', '-trial', '-legal'];

/** 别名表：上游写法 → 榜单里的模型名（只登记人工核对过的对应关系）。 */
const ALIASES = {
    // 面板里叫 deepseek-v4-pro，榜单上是「DeepSeek V4 Pro 0813」（Preview 是另一个模型，不混）
    'deepseekv4pro': ['deepseekv4pro0813']
};

/**
 * 按倍率推导的价（2026-12-11 架构师确认）：榜单没收录、但确认是某款模型 N 倍价的变体。
 * glm-5.3-flashx = glm-5.3-flash × 2.5（网关官方目录同口径：2.0/7.0 对 0.8/2.8）。
 * 三档一起乘（缓存价同比例）；基础款缺哪档就保持 null，不凭空造。
 */
const PRICE_MULTIPLIERS = {
    'glm53flashx': { base: 'glm53flash', factor: 2.5 }
};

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
    /** 查询返回 rows */
    async function q(sql, params = []) {
        const [rows] = await pool.query(sql, params);
        return rows;
    }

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
        const keys = modelKeyCandidates(model);
        if (!keys.length) {
            return null;
        }
        const map = await loadPriceMap();
        let hit = null;
        for (const candidate of keys) {
            hit = map.get(candidate) || cache.alias?.get(candidate) || null;
            if (hit) {
                break;
            }
        }
        if (!hit) {
            for (const candidate of keys) {
                const targets = ALIASES[candidate] || [];
                for (const target of targets) {
                    const found = map.get(target);
                    if (found) {
                        hit = found;
                        break;
                    }
                }
                if (hit) {
                    break;
                }
            }
        }
        if (!hit) {
            // 倍率推导（2026-12-11）：榜单没收录、但确认是某款模型 N 倍价的变体。
            // 基础价走同一个 priceOf（已折过峰），三档一起乘；基础款缺哪档就保持 null。
            for (const candidate of keys) {
                const rule = PRICE_MULTIPLIERS[candidate];
                if (!rule) {
                    continue;
                }
                const base = await priceOf(rule.base);
                if (base) {
                    hit = {
                        model: base.model,
                        vendor: base.vendor,
                        input: base.input == null ? null : base.input * rule.factor,
                        output: base.output == null ? null : base.output * rule.factor,
                        cache: base.cache == null ? null : base.cache * rule.factor,
                        priceText: base.priceText,
                        snapshotDate: base.snapshotDate,
                        band: base.band || '',
                        derived: `${rule.base} × ${rule.factor}`
                    };
                }
                break;
            }
        }
        if (!hit) {
            return null;
        }
        // 折峰：DeepSeek 榜单价是谷时价，统一按忙时（峰）价给出
        // （倍率推导来的价已经沿用了基础款的折峰结果，不再乘第二次）
        if (!hit.derived && nameKey(hit.vendor) === 'deepseek') {
            const r = cache.ratio || 2;
            return {
                model: hit.model,
                vendor: hit.vendor,
                input: hit.input == null ? null : hit.input * r,
                output: hit.output == null ? null : hit.output * r,
                cache: hit.cache == null ? null : hit.cache * r,
                priceText: hit.priceText,
                snapshotDate: hit.snapshotDate,
                band: 'peak'
            };
        }
        return { ...hit, band: hit.band || '' };
    }

    /**
     * 一行调用的官方价成本（元）。返回 { cny, band }，算不出返回 null。
     * row 需要：model / prompt_tokens / completion_tokens / cached_tokens。
     * 一个 token 都没有 = 这行没 usage 块，算不出（不拿 0 元冒充）。
     */
    async function costOfRow(row) {
        const price = await priceOf(row?.model);
        if (!price) {
            return null;
        }
        const hit = num(row?.cached_tokens);
        const miss = Math.max(0, num(row?.prompt_tokens) - hit);
        const out = num(row?.completion_tokens);
        if (hit === 0 && miss === 0 && out === 0) {
            return null;
        }
        // 用到的档位缺价就算不出（不拿别的档顶替）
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
        ) / 1e6;
        return { cny: Math.round(cny * 1e6) / 1e6, band: price.band || '' };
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

    return { priceOf, costOfRow, costOfRows, reload: () => loadPriceMap(true) };
}
