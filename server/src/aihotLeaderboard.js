import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { resolveModelGroup } from '../../shared/modelMeta.js';

/**
 * AIHOT 模型榜单同步（只读参考，不参与调度评分）。
 *
 * 数据源：aihot.news 的 5 个 Markdown 榜（综合 + 编程 / 科研 / 专业办公 / 知识问答），
 * 每行含名次 / 模型 / 厂商 / 各领域 AIHOT 评分 / 上线日期 / 官方 API 价格。
 * 口径提醒：AIHOT 评分是聚合折算分，与知识库的 DeepSWE 权威参考分不是一把尺子，
 * 本模块只给页面做参考展示，绝不写进 routing 配置、不参与模型评分与调度。
 *
 * - 每天 12:00（北京时间）自动抓一次；启动时缓存为空则立即抓一次；
 * - 综合榜失败保留上次快照；单个分类榜失败只空该列，不拖垮主表；
 * - 快照落 server/data/aihot-leaderboard.json（data 目录不入 git）。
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
        // 模型名去掉 Markdown 链接，只留文字
        const model = cells[1].replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim();
        rows.push({
            rank,
            model,
            vendor: cells[2],
            score,
            released: cells[4],
            price: cells[5]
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

/**
 * 抓齐 5 个榜并合并：综合榜定主表与名次，分类榜按模型名补分。
 * 分类榜单个失败只记日志、该列留空；综合榜失败整体抛错（保留旧快照）。
 */
async function fetchAllBoards(logLine) {
    const overall = parseLeaderboard(await fetchMarkdown(SOURCE_URLS.overall));
    const categoryResults = await Promise.all(CATEGORY_KEYS.map(async (key) => {
        try {
            return { key, parsed: parseLeaderboard(await fetchMarkdown(SOURCE_URLS[key])) };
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
        rows
    };
}

export function createAihotLeaderboard({ logLine }) {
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
            snapshot = {
                ...snapshot,
                fetchedAt: Date.now(),
                // 12 点后抓的才算「今天已跑」；12 点前启动补抓不占用当天的定时名额
                lastRunDate: clock.hour >= RUN_HOUR ? clock.date : snapshot.lastRunDate,
                updatedText: parsed.updatedText,
                total: parsed.total,
                rows: parsed.rows,
                lastError: ''
            };
            // 抓成功：刷新调度评分用的编程分索引
            rebuildCodingIndex(parsed.rows);
            saveCache();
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

    function start() {
        loadCache();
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

    return { start, stop, status, runNow };
}
