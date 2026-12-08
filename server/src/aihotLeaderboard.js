import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { resolveModelGroup } from '../../shared/modelMeta.js';

/**
 * AIHOT 模型榜单同步（第三方实测聚合榜）。
 *
 * 数据源：aihot.news 的 5 个 Markdown 榜（综合 + 编程 / 科研 / 专业办公 / 知识问答），
 * 每行含名次 / 模型 / 厂商 / 各领域 AIHOT 评分 / 上线日期 / 官方 API 价格。
 * 落两份：内存快照（server/data/aihot-leaderboard.json）与 MySQL 两张表
 * （router_aihot_model 存榜单行、router_aihot_md 存原始 Markdown）。
 * 口径提醒：AIHOT 评分是聚合折算分，与知识库的 DeepSWE 权威参考分不是一把尺子；
 * 其中「编程分」是**调度基础分的一档**（人工分 → AIHOT 编程分 → 知识库 bench，
 * 见 channelOrder.baseCapabilityScoreOf），其余维度只做展示，不进调度。
 *
 * - 每天 12:00（北京时间）自动抓一次；启动时缓存为空则立即抓一次；
 * - 综合榜失败保留上次快照；单个分类榜失败只空该列，不拖垮主表；
 * - 榜单列表页没有「缓存命中价」，逐模型抓详情页补；详情页抓不到就留空，绝不补 0；
 * - 原始 Markdown 也存一份：以后字段变了不用重抓历史快照。
 */

const SOURCE_URLS = {
    overall: 'https://aihot.news/leaderboard.md',
    coding: 'https://aihot.news/leaderboard/category/coding.md',
    reasoning: 'https://aihot.news/leaderboard/category/reasoning.md',
    professional: 'https://aihot.news/leaderboard/category/professional.md',
    knowledge: 'https://aihot.news/leaderboard/category/knowledge.md'
};

/** 分项榜：键 = 快照里的字段名，与页面列一一对应。 */
const CATEGORY_KEYS = ['coding', 'reasoning', 'professional', 'knowledge'];

/** 国内厂商（榜单厂牌口径）：页面「国内 / 国外」筛选用。 */
const CN_VENDORS = [
    'DeepSeek', 'Z.ai', 'Moonshot AI', 'MiniMax', 'Alibaba',
    'Tencent', 'Xiaomi', 'Baidu', 'StepFun', 'InclusionAI', 'ByteDance'
];

/** 详情页抓取节奏：站点限流「每分钟约 60 次、每小时 150 次」，串行 1.2 秒一页（≈50 次/分）。 */
const DETAIL_GAP_MS = 1200;
/** 详情页失败重试次数与退避。 */
const DETAIL_RETRY = 1;
const DETAIL_RETRY_WAIT_MS = 3000;
/** 一轮最多抓多少个模型详情（榜单 86 个，留余量）。 */
const DETAIL_LIMIT = 120;

/** 榜单「归一化模型名 → 编程分」索引：调度评分直接查它（纯内存，随抓取更新）。 */
let codingIndex = new Map();

/** 模型名归一化：两边命名格式不同（DeepSeek-V4.1-Flash-1017 ↔ DeepSeek V4.1 Flash 1017）。 */
function nameKeyOf(value) {
    return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 用榜单行重建编程分索引。 */
function rebuildCodingIndex(rows) {
    const next = new Map();
    for (const row of rows ?? []) {
        if (row.coding === null || row.coding === undefined) {
            continue;
        }
        next.set(nameKeyOf(row.model), row.coding);
    }
    codingIndex = next;
}

/**
 * 查某「渠道 × 模型」的 AIHOT 编程分：先按归类后的版本名匹配，再按原始 id 匹配。
 * 归类映射（modelAliases）要一起传：架构师把某模型归到别的家族后，AIHOT 分跟着家族走，
 * 不能页面按家族显示一个分、调度按原 id 回退知识库拿到另一个分。
 * 榜单没收录 / 还没同步时返回 null（调用方回退知识库 bench）。
 */
export function aihotCodingOf(provider, model, aliases = {}) {
    if (codingIndex.size === 0) {
        return null;
    }
    const resolved = resolveModelGroup(provider, model, aliases);
    for (const candidate of [resolved?.meta?.version, model]) {
        const key = nameKeyOf(candidate);
        if (key && codingIndex.has(key)) {
            return codingIndex.get(key);
        }
    }
    return null;
}
const SNAPSHOT_FILE = path.join(DATA_DIR, 'aihot-leaderboard.json');
/** 调度 tick：每 15 分钟看一次到没到 12 点 */
const TICK_MS = 15 * 60 * 1000;
/** 每天几点抓（北京时间，24 小时制） */
const RUN_HOUR = 12;
/** 抓取超时 */
const FETCH_TIMEOUT_MS = 20 * 1000;
/** 北京时区偏移（毫秒） */
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 补零：2 位数字。 */
function pad2(value) {
    return String(value).padStart(2, '0');
}

/** 北京时间的「日期 + 小时」，定时判断用（不依赖本机时区设置）。 */
function beijingClock() {
    const bj = new Date(Date.now() + BEIJING_OFFSET_MS);
    return {
        date: `${bj.getUTCFullYear()}-${pad2(bj.getUTCMonth() + 1)}-${pad2(bj.getUTCDate())}`,
        hour: bj.getUTCHours()
    };
}

/** 下一次计划时刻（毫秒）：北京时间的 12:00，今天没过算今天，过了算明天。 */
function nextRunAt() {
    const now = Date.now();
    const bj = new Date(now + BEIJING_OFFSET_MS);
    const todayRun = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), RUN_HOUR) - BEIJING_OFFSET_MS;
    if (now < todayRun) {
        return todayRun;
    }
    return todayRun + 24 * 60 * 60 * 1000;
}

/** 空快照：页面首次启动、还没抓到数据时的样子。 */
function emptySnapshot() {
    return {
        fetchedAt: 0,
        lastAttemptAt: 0,
        lastRunDate: '',
        updatedText: '',
        total: 0,
        rows: [],
        lastError: ''
    };
}

/**
 * 解析价格原文：形如「¥53.36 / ¥266.82（$8 / $40）」或「¥5 / ¥20」。
 * 只拆人民币那一份（面板按人民币算），美元那份原样留在 price_text 里。
 */
export function parsePriceText(text) {
    const matched = String(text ?? '').match(/¥\s*([\d.]+)\s*\/\s*¥\s*([\d.]+)/);
    if (!matched) {
        return { input: null, output: null };
    }
    const input = Number(matched[1]);
    const output = Number(matched[2]);
    return {
        input: Number.isFinite(input) ? input : null,
        output: Number.isFinite(output) ? output : null
    };
}

/**
 * 解析模型详情页的价格段（榜单列表页没有缓存命中价，只有详情页有）：
 *   ## 官方 API 价格（每百万 Token）
 *   - 输入：¥53.36（$8）
 *   - 输出：¥266.82（$40）
 *   - 缓存命中：¥1.33（$0.2）
 *   - 说明：空闲时段价；……
 */
export function parseDetailPrice(markdown) {
    const text = String(markdown ?? '');
    /** 取「- 标签：¥数字」里的数字；没有就 null（不补 0）。 */
    const grab = (label) => {
        const matched = text.match(new RegExp(`^- ${label}：¥\\s*([\\d.]+)`, 'm'));
        if (!matched) {
            return null;
        }
        const value = Number(matched[1]);
        return Number.isFinite(value) ? value : null;
    };
    const note = text.match(/^- 说明：(.+)$/m);
    return {
        input: grab('输入'),
        output: grab('输出'),
        cache: grab('缓存命中'),
        note: note ? note[1].trim() : ''
    };
}

/**
 * 解析 leaderboard.md：
 * - 更新时间行：`- 更新：2026-12-02 08:06（北京时间）`
 * - 「## 排名」下的 Markdown 表格：名次 / 模型（带链接）/ 厂商 / 评分 / 上线日期 / 价格
 * 只认固定格式，认不出直接抛错（保留旧快照，不写半截数据）。
 */
export function parseLeaderboard(markdown) {
    const text = String(markdown ?? '');
    const updated = text.match(/^- 更新：(.+)$/m);
    const updatedText = updated ? updated[1].trim() : '';

    // 定位「排名」小节，避免把下面「暂不排名」表也吸进来
    const start = text.indexOf('## 排名');
    if (start < 0) {
        throw new Error('榜单格式变了：找不到「## 排名」小节');
    }
    const rest = text.slice(start);
    const end = rest.indexOf('\n## ', 1);
    const section = end >= 0 ? rest.slice(0, end) : rest;

    const rows = [];
    for (const line of section.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('|')) {
            continue;
        }
        // 跳表头与分隔行
        if (trimmed.includes('名次') || /^\|[\s|:-]+\|?$/.test(trimmed)) {
            continue;
        }
        const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
        if (cells.length < 6) {
            continue;
        }
        const rank = Number(cells[0]);
        const score = Number(cells[3]);
        if (!Number.isFinite(rank) || !Number.isFinite(score)) {
            continue;
        }
        // 模型名去掉 Markdown 链接，只留文字；链接地址留着（详情页要用来补缓存命中价）
        const link = cells[1].match(/\[([^\]]+)\]\(([^)]+)\)/);
        const model = (link ? link[1] : cells[1]).trim();
        const url = link ? link[2].trim() : '';
        const price = cells[5];
        const prices = parsePriceText(price);
        rows.push({
            rank,
            model,
            url,
            vendor: cells[2],
            score,
            released: cells[4],
            price,
            inputPrice: prices.input,
            outputPrice: prices.output,
            cachePrice: null
        });
    }
    if (rows.length === 0) {
        throw new Error('榜单格式变了：排名表没解析出任何一行');
    }
    rows.sort((left, right) => left.rank - right.rank);
    return { updatedText, total: rows.length, rows };
}

/** 抓一个榜单的 Markdown 原文。 */
async function fetchMarkdown(url) {
    const response = await fetch(url, {
        headers: {
            // 标明来源用途；该站点只读公开页面
            'user-agent': 'agent2api-router/0.2 (+leaderboard-reference)'
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.text();
}

/** 等一小会儿（限速用）。 */
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 抓齐 5 个榜并合并：综合榜定主表与名次，分类榜按模型名补分。
 * 分类榜单个失败只记日志、该列留空；综合榜失败整体抛错（保留旧快照）。
 * 原始 Markdown 一起带回来（要存一份到库里）。
 */
async function fetchAllBoards(logLine) {
    const overallRaw = await fetchMarkdown(SOURCE_URLS.overall);
    const overall = parseLeaderboard(overallRaw);
    const raw = { overall: overallRaw };
    const categoryResults = await Promise.all(CATEGORY_KEYS.map(async (key) => {
        try {
            const text = await fetchMarkdown(SOURCE_URLS[key]);
            raw[key] = text;
            return { key, parsed: parseLeaderboard(text) };
        } catch (e) {
            logLine(`[aihot] 分类榜 ${key} 抓取失败：${e.message}`);
            return { key, parsed: null };
        }
    }));
    // 每个分类榜建「模型名 → 分」索引
    const scoreMaps = new Map(categoryResults.map((item) => [
        item.key,
        new Map((item.parsed?.rows ?? []).map((row) => [row.model, row.score]))
    ]));
    const rows = overall.rows.map((row) => {
        const merged = { ...row };
        for (const key of CATEGORY_KEYS) {
            merged[key] = scoreMaps.get(key)?.get(row.model) ?? null;
        }
        return merged;
    });
    return {
        updatedText: overall.updatedText,
        total: rows.length,
        rows,
        raw
    };
}

/**
 * 详情页地址 → Markdown 地址。
 *
 * 链接来自第三方榜单页（外部输入，不可信）：只允许 https://aihot.news/ 本站地址。
 * 原来直接拼 `.md` 就 fetch —— 榜单页被投毒 / 被接管时写一个 `http://127.0.0.1:xxxx/…`
 * 或内网地址，Router 会拿着服务进程的身份去 GET 它（SSRF，响应里的「说明」行还会落库展示）。
 * 相对路径按榜单站点解析；非本站 / 非 https 一律返回空串（调用方跳过这一条）。
 */
function detailMdUrl(url) {
    if (!url) {
        return '';
    }
    let parsed = null;
    try {
        parsed = new URL(String(url), SOURCE_URLS.overall);
    } catch {
        return '';
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'aihot.news') {
        return '';
    }
    const target = parsed.toString();
    return target.endsWith('.md') ? target : `${target}.md`;
}

/**
 * 读库里上一版的价格：价格原文没变且缓存命中价已有，就直接复用，不再抓详情页。
 * 每天真正需要抓的只有「新上榜 / 调价 / 上次没抓到缓存价」的那几个，站点限流也扛得住。
 */
async function loadCachedPrices(pool) {
    const cached = new Map();
    if (!pool) {
        return cached;
    }
    try {
        const [rows] = await pool.query(
            `SELECT model_key, price_text, input_cny, output_cny, cache_cny, price_note
               FROM router_aihot_model`
        );
        for (const row of rows || []) {
            cached.set(String(row.model_key), {
                priceText: String(row.price_text || ''),
                input: row.input_cny == null ? null : Number(row.input_cny),
                output: row.output_cny == null ? null : Number(row.output_cny),
                cache: row.cache_cny == null ? null : Number(row.cache_cny),
                note: String(row.price_note || '')
            });
        }
    } catch {
        // 读不到就当没有缓存，全量抓
    }
    return cached;
}

/**
 * 逐模型抓详情页补价格（缓存命中价只有详情页有）。
 * 串行 + 间隔：站点按分钟/小时限流，并发打过去会拿到「没有价格段」的页面。
 * 单个失败只空这个模型，不拖垮整轮；解析出空价格也按失败重试一次。
 */
async function fetchDetailPrices(rows, cached, logLine) {
    // 地址先过 detailMdUrl 白名单：非本站的链接直接跳过，不去 fetch（防 SSRF）
    const targets = rows
        .map(row => ({ row, url: detailMdUrl(row.url) }))
        .filter(item => item.url)
        .slice(0, DETAIL_LIMIT);
    const prices = new Map();
    for (const { row, url } of targets) {
        // 价格原文没变、缓存命中价也还在：直接复用，省一次请求
        const old = cached.get(nameKeyOf(row.model));
        if (old && old.priceText === String(row.price || '') && old.cache != null) {
            prices.set(row.model, { input: old.input, output: old.output, cache: old.cache, note: old.note });
            continue;
        }
        let parsed = null;
        for (let attempt = 0; attempt <= DETAIL_RETRY; attempt++) {
            try {
                const text = await fetchMarkdown(url);
                const candidate = parseDetailPrice(text);
                // 连输入/输出都没解析出来 = 拿到的不是正常详情页（多半被限流），重试
                if (candidate.input !== null || candidate.output !== null || candidate.cache !== null) {
                    parsed = candidate;
                    break;
                }
                if (attempt < DETAIL_RETRY) {
                    await sleep(DETAIL_RETRY_WAIT_MS);
                }
            } catch (e) {
                if (attempt >= DETAIL_RETRY) {
                    logLine(`[aihot] 模型详情抓取失败（${row.model}）：${e.message}`);
                } else {
                    await sleep(DETAIL_RETRY_WAIT_MS);
                }
            }
        }
        if (parsed) {
            prices.set(row.model, parsed);
        } else {
            logLine(`[aihot] 模型详情没解析出价格（${row.model}），这一轮留空`);
        }
        await sleep(DETAIL_GAP_MS);
    }
    return prices;
}

/**
 * 落库：榜单行整表刷新（这一版没有的旧模型删掉）+ 原始 Markdown 存档。
 * 缓存命中价这轮没抓到就沿用库里上一版（COALESCE），不把它冲成空。
 */
async function saveToDb(pool, rows, raw, clock, fetchedAt) {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        for (const row of rows) {
            await conn.execute(
                `INSERT INTO router_aihot_model
                   (model_key, model, vendor, rank_no, score, coding, reasoning, professional, knowledge,
                    released, price_text, input_cny, output_cny, cache_cny, price_note, source_url,
                    raw_json, snapshot_date, fetched_at, updated_at)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                 ON DUPLICATE KEY UPDATE
                   model = VALUES(model), vendor = VALUES(vendor), rank_no = VALUES(rank_no),
                   score = VALUES(score), coding = VALUES(coding), reasoning = VALUES(reasoning),
                   professional = VALUES(professional), knowledge = VALUES(knowledge),
                   released = VALUES(released), price_text = VALUES(price_text),
                   input_cny = VALUES(input_cny), output_cny = VALUES(output_cny),
                   cache_cny = COALESCE(VALUES(cache_cny), cache_cny),
                   price_note = COALESCE(NULLIF(VALUES(price_note), ''), price_note),
                   source_url = VALUES(source_url), raw_json = VALUES(raw_json),
                   snapshot_date = VALUES(snapshot_date), fetched_at = VALUES(fetched_at),
                   updated_at = VALUES(updated_at)`,
                [
                    nameKeyOf(row.model), row.model, row.vendor || '', row.rank ?? null,
                    row.score ?? null, row.coding ?? null, row.reasoning ?? null,
                    row.professional ?? null, row.knowledge ?? null,
                    row.released || '', row.price || '',
                    row.inputPrice ?? null, row.outputPrice ?? null, row.cachePrice ?? null,
                    row.priceNote || '', row.url || '',
                    JSON.stringify(row), clock.date, new Date(fetchedAt), new Date(fetchedAt)
                ]
            );
        }
        if (rows.length > 0) {
            const keys = rows.map((row) => nameKeyOf(row.model));
            await conn.query(
                `DELETE FROM router_aihot_model WHERE model_key NOT IN (${keys.map(() => '?').join(',')})`,
                keys
            );
        }
        for (const [board, text] of Object.entries(raw)) {
            await conn.execute(
                `INSERT INTO router_aihot_md (board, snapshot_date, raw_md, fetched_at)
                 VALUES (?,?,?,?)
                 ON DUPLICATE KEY UPDATE raw_md = VALUES(raw_md), fetched_at = VALUES(fetched_at)`,
                [board, clock.date, text, new Date(fetchedAt)]
            );
        }
        await conn.commit();
    } catch (e) {
        await conn.rollback();
        throw e;
    } finally {
        conn.release();
    }
}

/** 从库里回填编程分索引：JSON 快照丢了也还能按 AIHOT 编程分评分。 */
async function loadCodingIndexFromDb(pool) {
    if (!pool) {
        return 0;
    }
    try {
        const [rows] = await pool.query('SELECT model, coding FROM router_aihot_model WHERE coding IS NOT NULL');
        rebuildCodingIndex(rows);
        return Array.isArray(rows) ? rows.length : 0;
    } catch {
        return 0;
    }
}

/** 库里的行 → 页面/接口用的行（字段名与旧的内存快照保持一致）。 */
function dbRowToItem(row) {
    return {
        rank: row.rank_no == null ? null : Number(row.rank_no),
        model: row.model,
        vendor: row.vendor || '',
        score: row.score == null ? null : Number(row.score),
        coding: row.coding == null ? null : Number(row.coding),
        reasoning: row.reasoning == null ? null : Number(row.reasoning),
        professional: row.professional == null ? null : Number(row.professional),
        knowledge: row.knowledge == null ? null : Number(row.knowledge),
        released: row.released || '',
        price: row.price_text || '',
        inputPrice: row.input_cny == null ? null : Number(row.input_cny),
        outputPrice: row.output_cny == null ? null : Number(row.output_cny),
        cachePrice: row.cache_cny == null ? null : Number(row.cache_cny),
        priceNote: row.price_note || '',
        sourceUrl: row.source_url || '',
        snapshotDate: row.snapshot_date ? String(row.snapshot_date).slice(0, 10) : ''
    };
}

export function createAihotLeaderboard({ logLine, pool = null }) {
    let snapshot = emptySnapshot();
    let timer = null;
    /** 正在抓：手动与定时共用，撞上就跳过（同一份快照不叠着写） */
    let running = false;

    /** 读本地快照（不存在或读坏都按空快照，等抓取）。 */
    function loadCache() {
        try {
            const raw = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
            if (!Array.isArray(raw.rows)) {
                return;
            }
            snapshot = {
                fetchedAt: Number(raw.fetchedAt) || 0,
                lastAttemptAt: Number(raw.lastAttemptAt) || 0,
                lastRunDate: String(raw.lastRunDate ?? ''),
                updatedText: String(raw.updatedText ?? ''),
                total: Number(raw.total) || raw.rows.length,
                rows: raw.rows,
                lastError: ''
            };
            // 缓存里带编程分：调度评分立刻可用
            rebuildCodingIndex(snapshot.rows);
        } catch {
            // 没有缓存：保持空快照
        }
    }

    /** 写本地快照（失败只记日志，不影响服务）。 */
    function saveCache() {
        try {
            fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2));
        } catch (e) {
            logLine(`[aihot] 快照写盘失败：${e.message}`);
        }
    }

    /** 抓一次并更新快照；失败保留上次数据、记下错误。 */
    async function run(reason) {
        if (running) {
            return;
        }
        running = true;
        const clock = beijingClock();
        snapshot = { ...snapshot, lastAttemptAt: Date.now() };
        try {
            const parsed = await fetchAllBoards(logLine);
            // 榜单列表页没有缓存命中价：逐模型抓详情页补（价格没变的直接复用库里的）
            const cached = await loadCachedPrices(pool);
            const details = await fetchDetailPrices(parsed.rows, cached, logLine);
            const rows = parsed.rows.map((row) => {
                const detail = details.get(row.model);
                if (!detail) {
                    return row;
                }
                return {
                    ...row,
                    inputPrice: detail.input ?? row.inputPrice,
                    outputPrice: detail.output ?? row.outputPrice,
                    cachePrice: detail.cache,
                    priceNote: detail.note
                };
            });
            snapshot = {
                ...snapshot,
                fetchedAt: Date.now(),
                // 12 点后抓的才算「今天已跑」；12 点前启动补抓不占用当天的定时名额
                lastRunDate: clock.hour >= RUN_HOUR ? clock.date : snapshot.lastRunDate,
                updatedText: parsed.updatedText,
                total: parsed.total,
                rows,
                lastError: ''
            };
            // 抓成功：刷新调度评分用的编程分索引
            rebuildCodingIndex(rows);
            saveCache();
            // 落库：榜单行 + 原始 Markdown；落库失败不丢快照，只记日志
            try {
                await saveToDb(pool, rows, parsed.raw, clock, snapshot.fetchedAt);
            } catch (e) {
                logLine(`[aihot] 榜单落库失败：${e.message}`);
            }
            logLine(`[aihot] 榜单已同步：${parsed.total} 个模型（${parsed.updatedText || '更新时间未识别'}，触发 ${reason}）`);
        } catch (e) {
            snapshot = { ...snapshot, lastError: e.message || String(e) };
            saveCache();
            logLine(`[aihot] 榜单同步失败：${snapshot.lastError}（保留上次快照，触发 ${reason}）`);
        } finally {
            running = false;
        }
    }

    /**
     * 手动立即抓一次（页面「定时任务」页的「立即跑」）。
     * 只回「有没有启动」不 await：抓 5 个榜单可能要十几秒，页面不该为此等回包。
     * 正在抓就回 running，不排队、不叠跑。
     */
    function runNow() {
        if (running) {
            return { ok: false, reason: 'running' };
        }
        // run() 在第一个 await 之前就置 running=true，这里返回后页面能立刻置灰
        run('manual').catch(() => {});
        return { ok: true, reason: 'started' };
    }

    /** 到点判断：每天 12:00 后跑一次，跨天重置。 */
    function tick() {
        const clock = beijingClock();
        if (clock.hour < RUN_HOUR) {
            return;
        }
        if (snapshot.lastRunDate === clock.date) {
            return;
        }
        run('schedule');
    }

    /**
     * 榜单分页读表：页面展示用（模型 / 厂商 / 各维度分 / 价格三档）。
     * 库里还没数据时退回内存快照（首次安装、还没抓到）。
     */
    async function modelsPage({ page = 1, pageSize = 20, q = '', scope = 'all' } = {}) {
        const size = Math.min(100, Math.max(5, Number(pageSize) || 20));
        const current = Math.max(1, Number(page) || 1);
        const keyword = String(q ?? '').trim();
        const where = [];
        const args = [];
        if (keyword) {
            where.push('(model LIKE ? OR vendor LIKE ?)');
            args.push(`%${keyword}%`, `%${keyword}%`);
        }
        if (scope === 'cn') {
            where.push(`vendor IN (${CN_VENDORS.map(() => '?').join(',')})`);
            args.push(...CN_VENDORS);
        }
        if (scope === 'intl') {
            where.push(`vendor NOT IN (${CN_VENDORS.map(() => '?').join(',')})`);
            args.push(...CN_VENDORS);
        }
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        if (pool) {
            try {
                const [countRows] = await pool.query(
                    `SELECT COUNT(*) AS n FROM router_aihot_model ${whereSql}`,
                    args
                );
                const total = Number(countRows?.[0]?.n || 0);
                if (total > 0) {
                    const [rows] = await pool.query(
                        `SELECT model_key, model, vendor, rank_no, score, coding, reasoning, professional, knowledge,
                                released, price_text, input_cny, output_cny, cache_cny, price_note, source_url,
                                snapshot_date
                           FROM router_aihot_model ${whereSql}
                          ORDER BY (rank_no IS NULL), rank_no, model
                          LIMIT ? OFFSET ?`,
                        [...args, size, (current - 1) * size]
                    );
                    return { total, page: current, pageSize: size, rows: rows.map(dbRowToItem), from: 'db' };
                }
            } catch (e) {
                logLine(`[aihot] 榜单读表失败：${e.message}`);
            }
        }
        // 兜底：内存快照（库里还没数据时）
        const filtered = snapshot.rows.filter((row) => {
            if (scope === 'cn' && !CN_VENDORS.includes(row.vendor)) {
                return false;
            }
            if (scope === 'intl' && CN_VENDORS.includes(row.vendor)) {
                return false;
            }
            if (!keyword) {
                return true;
            }
            return `${row.model} ${row.vendor}`.toLowerCase().includes(keyword.toLowerCase());
        });
        return {
            total: filtered.length,
            page: current,
            pageSize: size,
            rows: filtered.slice((current - 1) * size, current * size),
            from: 'snapshot'
        };
    }

    async function start() {
        loadCache();
        // JSON 快照不在了也照样能从库里回填编程分（评分不因文件丢失回退知识库）
        const restored = await loadCodingIndexFromDb(pool);
        if (restored > 0) {
            logLine(`[aihot] 编程分索引已从数据库回填：${restored} 个模型`);
        }
        timer = setInterval(tick, TICK_MS);
        timer.unref();
        // 首次安装没有缓存：立即抓一次，页面马上有数据可看
        if (!snapshot.fetchedAt) {
            run('boot');
        } else {
            // 有缓存但要补跑今天的 12 点（服务在 12 点后才拉起）
            tick();
        }
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    /** 页面读的快照：只读、不含任何写能力。 */
    function status() {
        return {
            ok: !snapshot.lastError,
            fetchedAt: snapshot.fetchedAt,
            lastAttemptAt: snapshot.lastAttemptAt,
            updatedText: snapshot.updatedText,
            total: snapshot.total,
            rows: snapshot.rows,
            lastError: snapshot.lastError,
            /** 正在抓（页面「立即跑」按钮置灰用） */
            running,
            nextAt: nextRunAt()
        };
    }

    return { start, stop, status, runNow, modelsPage };
}
