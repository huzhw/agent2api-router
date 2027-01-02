import { createGatewayDb } from './gatewayDb.js';
import { queryRows, execSql } from './db.js';
import { logLine as defaultLogLine } from './config.js';
import {
    computeDailyAdded,
    groupSamplesByDay,
    localDayKey,
    previousDayKey,
    parseClaimAmount,
    summarizeByDay,
    summarizeByDayProvider,
    extractBalanceReading,
    shouldStoreSample,
    CREDIT_ADDED_CURVE
} from '../../shared/creditDaily.js';

/**
 * 每日新增积分 / 签到所得积分台账（Router 自有，只读网关库 + 写自己那张表）。
 *
 * ── 数据来源（全部只读网关 SQLite `~/.agent2api/agent2api.db`）────────────
 * - `account_credit_snapshots`（`wallet_type='balance:remaining'`）：网关逐次余额采样，
 *   用来算「余额曲线」；
 * - `account_usage_records`：各号最新余额读数（`usage` JSON）；网关见到
 *   `available: null` 就放弃、不为这类渠道（小浣熊 / Trae CN / CodeArts / OfficeAce）
 *   写采样，由 Router 用 `extractBalanceReading` 自采，补进 `router_credit_sample`；
 * - `account_credit_daily`：逐号逐日「当日已用」（网关每天结算完才写），用来算精确档；
 * - `checkin_records`：签到回执原文，兜底解析「签到所得」；
 * - `accounts`：账号 id → 渠道 / 显示名。
 *
 * ── 为什么自己落表 ───────────────────────────────────────────────────
 * 网关的采样与结算只留约 20 天（`account_credit_daily_days`），过了就查不到。
 * Router 落自己的表，历史不受网关保留期限制；网关清库也不影响这些表
 * （与消耗账本同一条红线：网关清台账不缩面板累计）。
 * `router_credit_sample` 只补网关没在采样的号：余额变了就记，没变满 30 分钟
 * 心跳记一条；网关近 24 小时有采样的号不重复采。
 *
 * ── 写入方只有本模块 ─────────────────────────────────────────────────
 * 只写 `router_credit_daily` / `router_credit_sample`；**绝不写网关库**（01-01 红线）。
 * `daily_panel.a2a_balance_snap` 是 daily-report-panel 写的，本模块不碰。
 *
 * ── 口径两档（判据在 shared/creditDaily.js，前后端同一份）──────────────
 * - `curve`：曲线值（余额上涨累计）> 0 —— 主口径；
 * - `settled`：曲线为 0 但结算值 > 0（余额被刷回固定值，当天确实动过额度）；
 * - 缺采样 / 缺结算 → 不落行（页面写「—」，不拿 0 冒充）。
 *
 * ── 已知的数据源限制（写清楚，别让人对不上账）──────────────────────
 * 多钱包渠道（如 modelscope 的每日 / 每月 / 长期积分）里，网关的余额采样
 * 只覆盖**一个**钱包，那天另一个钱包刷的额度曲线看不见 —— 实测 44 个号·天
 * 里对不上 4 个，全是这一类。页面上这类渠道的「当日新增」会偏小，
 * 悬浮说明里写明这一条。
 *
 * ── 时机 ──────────────────────────────────────────────────────────────
 * - 每天 04:20 结算前一天（网关此时已结算完 `account_credit_daily`）；
 * - 每 10 分钟补一次今天；
 * - 开机补一轮：上次同步超过 30 分钟才补。
 * 同一 (stat_date, account_id) 重复算用 upsert 覆盖，**不累加**（不重复计）。
 */

/** 结算时刻（每天几点结算前一天）：网关 04:00 前结算完，04:20 之后读才准。 */
const SETTLE_HOUR = 4;
const SETTLE_MINUTE = 20;

/** 每 10 分钟补一次今天。 */
const TICK_MS = 10 * 60 * 1000;

/** 开机补账门槛：距上次同步超过 30 分钟才补。 */
const BOOT_CATCHUP_MS = 30 * 60 * 1000;

/** 台账保留天数：一年多一点（逐号逐日，一年约 2 万行）。 */
const KEEP_DAYS = 400;

/** 单轮最多读多少个采样点：网关采样一天几百条 × 几十个号，一次全读会撑内存。 */
const MAX_SAMPLES = 20000;

/** 余额采样钱包类型：只认这一个（其余是上游的 meter 口径，与余额不同源）。 */
const BALANCE_WALLET = 'balance:remaining';

/** 网关近 24 小时内有余额采样 → 认为它在采这个号，Router 不再重复写自采。 */
const GATEWAY_COVER_MS = 24 * 60 * 60 * 1000;

/**
 * 取非空字符串。
 *
 * @param {unknown} value 待转换值
 * @returns {string} 字符串
 */
function textOf(value) {
    if (typeof value === 'string') {
        return value.trim();
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

/**
 * 数字归一：非有限数按 null（读不到）处理，绝不落成 0。
 *
 * @param {unknown} value 待转换值
 * @returns {number|null} 数字或 null
 */
function numberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/**
 * 创建每日积分台账模块。
 *
 * @param {object} options
 * @param {object} options.config 运行时配置（读 gateway.dbFile）
 * @param {object} options.pool MySQL 连接池（routingStore.pool，同库 daily_panel）
 * @param {object} [options.registry] registry 实例（只读）：取账号显示名与渠道
 * @param {Function} [options.claimsProvider] 取 Router 自己签到的结构化结果
 *   （账号 id → { credit, streak }）；缺省就只用回执解析
 * @param {Function} [options.logLine] 日志函数（测试可注入）
 */
export function createCreditDaily({ config, pool, registry = null, claimsProvider = null, logLine = defaultLogLine }) {
    const gateway = createGatewayDb({ config });
    const database = String(config.db?.database || 'daily_panel');
    /** 查询返回行 */
    const q = (sql, params = []) => queryRows(pool, sql, params);
    /** 写入 */
    const x = (sql, params = []) => execSql(pool, sql, params);

    let tableReady = false;
    let timer = null;
    let bootTimer = null;
    let syncing = false;
    /** 上次成功同步时刻 */
    let lastSync = { at: 0, ok: null, error: '', trigger: '' };
    /** 连续失败次数（只用于日志节流，不做退避） */
    let failStreak = 0;

    /**
     * 建表兜底：`router_credit_daily` + `router_credit_sample`（幂等）。
     *
     * 为什么建在 db.js 之外：这两张表只属于这个模块，建表语句跟着走更清楚
     * （消耗账本三张表也是各自建各自的）。
     *
     * @returns {Promise<void>}
     */
    async function ensureTable() {
        if (tableReady) {
            return;
        }
        await x(`CREATE TABLE IF NOT EXISTS router_credit_daily (
  stat_date     DATE NOT NULL COMMENT '本地日(网关结算口径)',
  provider      VARCHAR(64) NOT NULL DEFAULT '' COMMENT '渠道 id(=网关 accounts.provider)',
  account_id    VARCHAR(160) NOT NULL COMMENT '网关账号 id',
  account_name  VARCHAR(160) NOT NULL DEFAULT '' COMMENT '账号显示名(脱敏后写)',
  unit          VARCHAR(16) NOT NULL DEFAULT '积分' COMMENT '单位(积分/credits/魔粒;不跨渠道相加)',
  added         DECIMAL(20,4) NULL COMMENT '当日新增(余额涨的部分;NULL=算不出,不落 0)',
  added_kind    VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'curve=余额曲线;settled=网关结算',
  used          DECIMAL(20,4) NULL COMMENT '当日已用(网关结算值)',
  balance_start DECIMAL(20,4) NULL COMMENT '当日首笔采样余额',
  balance_end   DECIMAL(20,4) NULL COMMENT '当日末笔采样余额',
  samples       INT NOT NULL DEFAULT 0 COMMENT '当日采样点条数',
  checkin_credit DECIMAL(20,4) NULL COMMENT '本次签到所得(网关 claim.credit)',
  streak        INT NULL COMMENT '连签天数(网关 claim.streak)',
  checkin_source VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'claim=网关结构化字段;receipt=回执解析;none=无',
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (stat_date, account_id),
  KEY idx_router_credit_day (stat_date),
  KEY idx_router_credit_provider (provider, stat_date),
  KEY idx_router_credit_account (account_id, stat_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Router 每日新增积分台账(只读网关采样,自己落库;单位不跨渠道相加)'`);
        await x(`CREATE TABLE IF NOT EXISTS router_credit_sample (
  account_id    VARCHAR(160) NOT NULL COMMENT '网关账号 id',
  ts            BIGINT NOT NULL COMMENT '采样时刻(毫秒;取网关 last_success_at)',
  remaining     DECIMAL(20,4) NOT NULL COMMENT '余额读数',
  unit          VARCHAR(16) NOT NULL DEFAULT '' COMMENT '单位(credits/积分;不跨渠道相加)',
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id, ts),
  KEY idx_router_credit_sample_ts (ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Router 自采余额采样(补网关不写采样的渠道;按账号+时刻唯一)'`);
        tableReady = true;
    }

    /**
     * 读账号清单：账号 id → { provider, name }。
     *
     * 账号显示名**不能从网关库读** —— `accounts.data` 是加密串（`enc1:…`），
     * 库里没有明文名。名字要从 Router 的 registry 拿（它同步的是网关 HTTP 接口，
     * 那边已解密）。
     *
     * 渠道 id 两边都有：网关库的 `accounts.provider` 一直可靠，registry 的同步
     * 还没跑完时（刚启动几秒内 `state.accounts` 是空数组）就靠它兜底 ——
     * **不能因为 registry 给了空数组就整个放弃**，那会让台账的渠道列全空，
     * 按天 × 渠道矩阵直接空掉。
     *
     * @param {object} options
     * @param {object|null} [options.registry] registry 实例（只读）
     * @returns {Map<string, {provider: string, name: string}>} 账号索引
     */
    function readAccounts({ registry = null } = {}) {
        const index = new Map();
        // ① 网关库：渠道 id 的可靠来源（只读，不碰加密的 data 列）
        let rows = [];
        try {
            rows = gateway.withDb(db => db.prepare(
                'SELECT id, provider FROM accounts'
            ).all());
        } catch {
            rows = [];
        }
        for (const row of Array.isArray(rows) ? rows : []) {
            const id = textOf(row?.id);
            if (!id) {
                continue;
            }
            index.set(id, { provider: textOf(row?.provider), name: '' });
        }
        // ② registry：补账号显示名（它同步的是网关 HTTP 接口，那边已解密）
        const accounts = registry?.state?.accounts;
        if (Array.isArray(accounts)) {
            for (const account of accounts) {
                const id = textOf(account?.id);
                if (!id) {
                    continue;
                }
                const existing = index.get(id);
                const provider = textOf(account?.provider);
                const name = textOf(account?.name);
                index.set(id, {
                    provider: provider || existing?.provider || '',
                    name
                });
            }
        }
        return index;
    }

    /**
     * 把网关不写采样的号的余额读数补进 `router_credit_sample`。
     *
     * 网关的 `extract_remaining_balance` 见到 `available: null` 就直接放弃，
     * 小浣熊 / Trae CN / CodeArts / OfficeAce 这类插件渠道一条采样都没有；
     * 这里用 `extractBalanceReading` 从它们的 usage 里取数（继续看 quotaSources / windows）。
     * 规则：网关近 24 小时有采样的号跳过（它自己已经在写，不重复）；
     * 余额变了就记，没变满心跳（`shouldStoreSample`）才记一条。
     * 采样时刻取网关 `last_success_at`（查询失败不会更新它，避免把旧读数当新采样）。
     *
     * @returns {Promise<number>} 本轮落库条数
     */
    async function collectOwnSamples() {
        // ① 网关近 24 小时内有过余额采样的账号：跳过（它自己已经在写）
        let snapRows = [];
        try {
            snapRows = gateway.withDb(db => db.prepare(
                `SELECT account_id, MAX(ts) AS last_ts FROM account_credit_snapshots
                  WHERE wallet_type = ?
                  GROUP BY account_id`
            ).all(BALANCE_WALLET));
        } catch {
            snapRows = [];
        }
        const covered = new Set();
        const cutoff = Date.now() - GATEWAY_COVER_MS;
        for (const row of Array.isArray(snapRows) ? snapRows : []) {
            const accountId = textOf(row?.account_id);
            const lastTs = Number(row?.last_ts);
            if (!accountId || !Number.isFinite(lastTs)) {
                continue;
            }
            if (lastTs >= cutoff) {
                covered.add(accountId);
            }
        }
        // ② 各号最新余额读数（只认查询成功过的行：失败时 usage 还是旧值）
        let usageRows = [];
        try {
            usageRows = gateway.withDb(db => db.prepare(
                `SELECT account_id, usage, last_success_at FROM account_usage_records
                  WHERE last_success_at > 0`
            ).all());
        } catch {
            return 0;
        }
        // ③ Router 自采表里各号最近一条（判要不要写）
        const prevRows = await q(
            `SELECT s.account_id, s.ts, s.remaining
               FROM router_credit_sample s
               JOIN (SELECT account_id, MAX(ts) AS max_ts FROM router_credit_sample GROUP BY account_id) m
                 ON m.account_id = s.account_id AND m.max_ts = s.ts`
        ).catch(() => []);
        const prevByAccount = new Map();
        for (const row of Array.isArray(prevRows) ? prevRows : []) {
            const accountId = textOf(row?.account_id);
            if (!accountId) {
                continue;
            }
            prevByAccount.set(accountId, {
                ts: Number(row?.ts),
                remaining: numberOrNull(row?.remaining)
            });
        }
        // ④ 内存判断 → 批量写
        let written = 0;
        for (const row of Array.isArray(usageRows) ? usageRows : []) {
            const accountId = textOf(row?.account_id);
            if (!accountId || covered.has(accountId)) {
                continue;
            }
            const ts = Number(row?.last_success_at);
            if (!Number.isFinite(ts) || ts <= 0) {
                continue;
            }
            let parsed = null;
            try {
                parsed = JSON.parse(textOf(row?.usage));
            } catch {
                parsed = null;
            }
            const reading = extractBalanceReading(parsed);
            if (!reading) {
                continue;
            }
            let prev = null;
            if (prevByAccount.has(accountId)) {
                prev = prevByAccount.get(accountId);
            }
            if (!shouldStoreSample(prev, { ts, remaining: reading.remaining })) {
                continue;
            }
            try {
                await x(
                    `INSERT INTO router_credit_sample (account_id, ts, remaining, unit)
                     VALUES (?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE remaining = VALUES(remaining), unit = VALUES(unit)`,
                    [accountId, ts, reading.remaining, reading.unit]
                );
                written += 1;
            } catch (error) {
                logLine('credit-daily', `自采余额采样写入失败（${accountId}）：${error?.message || error}`);
            }
        }
        return written;
    }

    /**
     * 读余额采样序列（账号 id → 采样列表，按 ts 升序）。
     *
     * 合并两个来源：网关 `account_credit_snapshots`（balance:remaining）与
     * Router 自采 `router_credit_sample`（补网关不写采样的渠道）；同一时刻只留一条。
     *
     * @returns {Promise<Map<string, Array<{ts:number, remaining:number}>>>} 账号 → 采样
     */
    async function readSamples() {
        /** 账号 id → (ts → remaining)：同一时刻两条来源只留一条 */
        const byAccount = new Map();
        const push = (accountId, ts, remaining) => {
            if (!accountId || !Number.isFinite(ts) || ts <= 0 || remaining === null) {
                return;
            }
            let bucket = byAccount.get(accountId);
            if (!bucket) {
                bucket = new Map();
                byAccount.set(accountId, bucket);
            }
            if (!bucket.has(ts)) {
                bucket.set(ts, remaining);
            }
        };
        // ① 网关采样
        let rows = [];
        try {
            rows = gateway.withDb(db => db.prepare(
                `SELECT account_id, ts, credit_remaining FROM account_credit_snapshots
                  WHERE wallet_type = ?
                  ORDER BY account_id, ts`
            ).all(BALANCE_WALLET));
        } catch {
            rows = [];
        }
        for (const row of Array.isArray(rows) ? rows : []) {
            push(textOf(row?.account_id), Number(row?.ts), numberOrNull(row?.credit_remaining));
        }
        // ② Router 自采（补 available: null 的渠道）
        const ownRows = await q(
            'SELECT account_id, ts, remaining FROM router_credit_sample ORDER BY account_id, ts'
        ).catch(() => []);
        for (const row of Array.isArray(ownRows) ? ownRows : []) {
            push(textOf(row?.account_id), Number(row?.ts), numberOrNull(row?.remaining));
        }
        // ③ 按时刻升序；单账号采样点过多时只留最近的一段（老的算不进「今天」）
        const out = new Map();
        for (const [accountId, bucket] of byAccount.entries()) {
            const list = [...bucket.entries()]
                .map(([ts, remaining]) => ({ ts, remaining }))
                .sort((left, right) => left.ts - right.ts);
            if (list.length > MAX_SAMPLES) {
                list.splice(0, list.length - MAX_SAMPLES);
            }
            out.set(accountId, list);
        }
        return out;
    }

    /**
     * 读网关的「当日已用」结算表：账号 id + 日 → 已用。
     *
     * @returns {Map<string, number>} 键 = `账号id|日`
     */
    function readDailyUsed() {
        const rows = gateway.withDb(db => db.prepare(
            'SELECT account_id, day, credit_used FROM account_credit_daily'
        ).all());
        const used = new Map();
        for (const row of Array.isArray(rows) ? rows : []) {
            const accountId = textOf(row?.account_id);
            const day = textOf(row?.day);
            const value = numberOrNull(row?.credit_used);
            if (!accountId || !day || value === null) {
                continue;
            }
            used.set(`${accountId}|${day}`, value);
        }
        return used;
    }

    /**
     * 读签到回执：账号 id + 日 → { credit, streak, source, ok }。
     *
     * 优先用 Router 自己签到时记下的结构化 `claim.credit`（精确），
     * 没有就退回回执原文解析（`receipt`），再没有就是 null（页面写「—」）。
     * `ok` = 当天任意一条回执成功（ok=1）；同一天先失败后成功也算签到成功。
     *
     * @param {object} options
     * @param {Map<string, {credit: number|null, streak: number|null}>} options.structured
     *   Router 自己签到时记下的结构化结果（账号 id → 结果）
     * @returns {Map<string, {credit:number|null, streak:number|null, source:string, ok:boolean}>}
     *   键 = `账号id|日`
     */
    function readCheckinClaims({ structured }) {
        const rows = gateway.withDb(db => db.prepare(
            `SELECT row_id, account_id, date, ok, message FROM checkin_records
              ORDER BY row_id ASC`
        ).all());
        // 同号同天取最后一条（与 overviewBrief.summarizeCheckin 的去重口径一致）
        const lastByKey = new Map();
        // 当天任意一条 ok=1 就算签到成功（先失败后重试成功的日子不能算没签）
        const okByKey = new Map();
        for (const row of Array.isArray(rows) ? rows : []) {
            const accountId = textOf(row?.account_id);
            const date = textOf(row?.date);
            if (!accountId || !date) {
                continue;
            }
            const key = `${accountId}|${date}`;
            lastByKey.set(key, row);
            if (Number(row?.ok) === 1) {
                okByKey.set(key, true);
            }
        }
        const claims = new Map();
        for (const [key, row] of lastByKey.entries()) {
            const accountId = textOf(row.account_id);
            const date = textOf(row.date);
            const ok = okByKey.get(key) === true;
            const fromStruct = structured.get(accountId);
            if (fromStruct && (fromStruct.credit !== null || fromStruct.streak !== null)) {
                claims.set(key, {
                    credit: fromStruct.credit,
                    streak: fromStruct.streak,
                    source: 'claim',
                    ok
                });
                continue;
            }
            const parsed = parseClaimAmount(row.message);
            claims.set(key, {
                credit: parsed ? parsed.amount : null,
                streak: null,
                source: parsed ? 'receipt' : 'none',
                ok
            });
        }
        return claims;
    }

    /**
     * 算某个账号在某个本地日的新增积分。
     *
     * @param {Map} samplesByDay 采样按日分组
     * @param {string} day 目标日
     * @param {number|null} used 当日已用（null = 没结算）
     * @returns {{added:number|null, kind:string, balanceEnd:number|null, balanceStart:number|null, samples:number}|null}
     */
    function computeFor(samplesByDay, day, used) {
        const result = computeDailyAdded({ samplesByDay, day, used });
        if (!result) {
            return null;
        }
        const list = samplesByDay.get(day) ?? [];
        const start = list.length > 0 ? list[0].remaining : null;
        return {
            added: result.added,
            kind: result.kind,
            balanceEnd: result.balanceEnd,
            balanceStart: start,
            samples: result.samples
        };
    }

    /**
     * 跑一轮采集并落库。
     *
     * @param {object} [options]
     * @param {string[]} [options.days] 要落库的日子（缺省：昨天 + 今天）
     * @param {Map} [options.structured] Router 自己签到记下的结构化结果
     * @returns {Promise<{ok:boolean, rows:number, days:string[], error?:string}>}
     */
    async function collect({ days = null, structured = null } = {}) {
        if (syncing) {
            return { ok: false, rows: 0, days: [], error: '上一轮还在跑' };
        }
        syncing = true;
        try {
            await ensureTable();
            const today = localDayKey(Date.now());
            const targetDays = Array.isArray(days) && days.length > 0
                ? days
                : [previousDayKey(today), today];
            const claims = structured instanceof Map
                ? structured
                : (typeof claimsProvider === 'function' ? claimsProvider() : new Map());
            const accounts = readAccounts({ registry });
            // 先补网关不写采样的渠道（available: null 的插件号）→ 再统一读两源采样
            const ownWritten = await collectOwnSamples();
            const samples = await readSamples();
            const used = readDailyUsed();
            const units = readUnits();
            const checkins = readCheckinClaims({ structured: claims });
            const rows = [];
            for (const [accountId, list] of samples.entries()) {
                const account = accounts.get(accountId);
                const samplesByDay = groupSamplesByDay(list);
                for (const day of targetDays) {
                    const computed = computeFor(samplesByDay, day, used.get(`${accountId}|${day}`) ?? null);
                    if (!computed) {
                        continue;
                    }
                    const claim = checkins.get(`${accountId}|${day}`) ?? null;
                    rows.push({
                        stat_date: day,
                        provider: account?.provider ?? '',
                        account_id: accountId,
                        account_name: account?.name ?? '',
                        unit: units.get(accountId) ?? '积分',
                        added: computed.added,
                        added_kind: computed.kind,
                        used: used.get(`${accountId}|${day}`) ?? null,
                        balance_start: computed.balanceStart,
                        balance_end: computed.balanceEnd,
                        samples: computed.samples,
                        checkin_credit: claim?.credit ?? null,
                        streak: claim?.streak ?? null,
                        checkin_source: claim?.source ?? 'none'
                    });
                }
            }
            await writeRows(rows);
            lastSync = { at: Date.now(), ok: true, error: '', trigger: 'collect' };
            failStreak = 0;
            return { ok: true, rows: rows.length, days: targetDays, ownSamples: ownWritten };
        } catch (error) {
            failStreak += 1;
            const message = error?.message || String(error);
            lastSync = { at: Date.now(), ok: false, error: message, trigger: 'collect' };
            logLine('credit-daily', `每日积分台账采集失败（第 ${failStreak} 次）：${message}`);
            return { ok: false, rows: 0, days: [], error: message };
        } finally {
            syncing = false;
        }
    }

    /**
     * 补齐网关仍留着的历史：把网关库里所有有采样的日子一次性落进台账。
     *
     * 为什么要有这一步：日常采集只算「昨天 + 今天」，而网关的采样与结算
     * 本身还留着约 20 天（`account_credit_daily_days` / `account_credit_snapshots`）。
     * 不补这步，这台机器刚装上功能时台账是空的 —— 页面一片空白，
     * 而数据其实就在网关库里躺着。补一次就把这 20 天历史接上，
     * 之后台账自己的保留期（400 天）接管，不再依赖网关。
     *
     * 幂等：同一 `(stat_date, account_id)` upsert 覆盖，重跑不翻倍。
     *
     * @returns {Promise<{ok:boolean, rows:number, days:string[], error?:string}>}
     */
    async function backfill() {
        const today = localDayKey(Date.now());
        try {
            await ensureTable();
            const samples = await readSamples();
            // 网关库里出现过的所有日子（按采样，不按结算表 —— 结算表少一天）
            const allDays = new Set();
            for (const list of samples.values()) {
                for (const sample of list) {
                    allDays.add(localDayKey(sample.ts));
                }
            }
            const days = [...allDays].sort();
            if (days.length === 0) {
                return { ok: true, rows: 0, days: [] };
            }
            // 今天的数据由日常采集负责（它是活的，会一直变）
            const historyDays = days.filter(day => day !== today);
            if (historyDays.length === 0) {
                return { ok: true, rows: 0, days: [] };
            }
            const claims = typeof claimsProvider === 'function' ? claimsProvider() : new Map();
            const accounts = readAccounts({ registry });
            const used = readDailyUsed();
            const units = readUnits();
            const checkins = readCheckinClaims({ structured: claims });
            const rows = [];
            for (const [accountId, list] of samples.entries()) {
                const account = accounts.get(accountId);
                const samplesByDay = groupSamplesByDay(list);
                for (const day of historyDays) {
                    const computed = computeFor(samplesByDay, day, used.get(`${accountId}|${day}`) ?? null);
                    if (!computed) {
                        continue;
                    }
                    const claim = checkins.get(`${accountId}|${day}`) ?? null;
                    rows.push({
                        stat_date: day,
                        provider: account?.provider ?? '',
                        account_id: accountId,
                        account_name: account?.name ?? '',
                        unit: units.get(accountId) ?? '积分',
                        added: computed.added,
                        added_kind: computed.kind,
                        used: used.get(`${accountId}|${day}`) ?? null,
                        balance_start: computed.balanceStart,
                        balance_end: computed.balanceEnd,
                        samples: computed.samples,
                        checkin_credit: claim?.credit ?? null,
                        streak: claim?.streak ?? null,
                        checkin_source: claim?.source ?? 'none'
                    });
                }
            }
            await writeRows(rows);
            logLine('credit-daily', `每日积分台账补齐历史：${historyDays.length} 天 / ${rows.length} 行`);
            return { ok: true, rows: rows.length, days: historyDays };
        } catch (error) {
            const message = error?.message || String(error);
            logLine('credit-daily', `每日积分台账补齐历史失败：${message}`);
            return { ok: false, rows: 0, days: [], error: message };
        }
    }

    /**
     * 读账号余额单位：账号 id → 单位。
     *
     * 一次全表读（循环外批量查，循环内只查内存）—— 逐号查会打几十次网关库。
     * 读不到单位回落「积分」；单位是「%」的（百分比额度）也回落「积分」
     * —— 百分比不是积分，记成百分比会让合计没法看。
     *
     * @returns {Map<string, string>} 账号 id → 单位
     */
    function readUnits() {
        const units = new Map();
        let rows = [];
        try {
            rows = gateway.withDb(db => db.prepare(
                'SELECT account_id, usage FROM account_usage_records'
            ).all());
        } catch {
            return units;
        }
        for (const row of Array.isArray(rows) ? rows : []) {
            const accountId = textOf(row?.account_id);
            if (!accountId) {
                continue;
            }
            let unit = '';
            try {
                const usage = textOf(row?.usage);
                if (usage) {
                    const parsed = JSON.parse(usage);
                    // 与自采读数同一把尺：优先取读数里的单位（如 credits），
                    // 插件渠道（小浣熊 / Trae CN）顶层没有 unit，数字在 quotaSources 里
                    const reading = extractBalanceReading(parsed);
                    if (reading) {
                        unit = reading.unit;
                    } else {
                        unit = textOf(parsed?.unit);
                    }
                }
            } catch {
                unit = '';
            }
            if (!unit || unit === '%') {
                unit = '积分';
            }
            units.set(accountId, unit);
        }
        return units;
    }

    /**
     * 写台账行（upsert，不累加）。
     *
     * 同一 (stat_date, account_id) 覆盖写：重算一遍不会把数算成两倍。
     *
     * @param {Array<object>} rows 台账行
     * @returns {Promise<void>}
     */
    async function writeRows(rows) {
        if (!Array.isArray(rows) || rows.length === 0) {
            return;
        }
        for (const row of rows) {
            await x(
                `INSERT INTO router_credit_daily
                   (stat_date, provider, account_id, account_name, unit, added, added_kind,
                    used, balance_start, balance_end, samples, checkin_credit, streak, checkin_source)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    provider = VALUES(provider),
                    account_name = VALUES(account_name),
                    unit = VALUES(unit),
                    added = VALUES(added),
                    added_kind = VALUES(added_kind),
                    used = VALUES(used),
                    balance_start = VALUES(balance_start),
                    balance_end = VALUES(balance_end),
                    samples = VALUES(samples),
                    checkin_credit = VALUES(checkin_credit),
                    streak = VALUES(streak),
                    checkin_source = VALUES(checkin_source)`,
                [
                    row.stat_date,
                    row.provider,
                    row.account_id,
                    row.account_name,
                    row.unit,
                    row.added,
                    row.added_kind,
                    row.used,
                    row.balance_start,
                    row.balance_end,
                    row.samples,
                    row.checkin_credit,
                    row.streak,
                    row.checkin_source
                ]
            );
        }
    }

    /**
     * 读台账行。
     *
     * @param {object} [options]
     * @param {number} [options.days] 近多少天（缺省 30）
     * @param {string} [options.date] 指定某天（给了就只看那天）
     * @param {string} [options.accountId] 指定账号
     * @param {string} [options.provider] 指定渠道
     * @returns {Promise<Array<object>>} 台账行
     */
    async function readRows({ days = 30, date = '', accountId = '', provider = '' } = {}) {
        await ensureTable();
        const where = [];
        const params = [];
        // `fixed` 是已停用的值转借口径：历史行不参与展示（不删台账，避免误删），免得旧借来的数混进新口径
        where.push("added_kind <> 'fixed'");
        if (date) {
            where.push('stat_date = ?');
            params.push(date);
        } else {
            const span = Math.max(1, Math.min(400, Number(days) || 30));
            where.push('stat_date >= DATE_SUB(CURDATE(), INTERVAL ? DAY)');
            params.push(span);
        }
        if (accountId) {
            where.push('account_id = ?');
            params.push(accountId);
        }
        if (provider) {
            where.push('provider = ?');
            params.push(provider);
        }
        const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const rows = await q(
            `SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') stat_date, provider, account_id, account_name,
                    unit, added, added_kind, used, balance_start, balance_end, samples,
                    checkin_credit, streak, checkin_source
               FROM router_credit_daily
               ${clause}
              ORDER BY stat_date DESC, provider, account_id`,
            params
        );
        return Array.isArray(rows) ? rows : [];
    }

    /**
     * 清理过期台账行（保留 KEEP_DAYS 天）。
     *
     * @returns {Promise<number>} 删掉的行数
     */
    async function prune() {
        await ensureTable();
        const result = await x(
            'DELETE FROM router_credit_daily WHERE stat_date < DATE_SUB(CURDATE(), INTERVAL ? DAY)',
            [KEEP_DAYS]
        );
        const removed = Number(result?.affectedRows ?? 0);
        // 自采采样与台账同保留期（按时刻清理，保留 KEEP_DAYS 天）
        const cutoffTs = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
        await x('DELETE FROM router_credit_sample WHERE ts < ?', [cutoffTs]).catch(error => {
            logLine('credit-daily', `每日积分自采采样清理失败：${error?.message || error}`);
        });
        if (removed > 0) {
            logLine('credit-daily', `每日积分台账清理：删掉 ${removed} 行（保留 ${KEEP_DAYS} 天）`);
        }
        return removed;
    }

    /**
     * 定时巡检：到结算时刻就结算前一天，其余时间补今天。
     */
    function tick() {
        const now = new Date();
        const today = localDayKey(now.getTime());
        const yesterday = previousDayKey(today);
        const settledToday = now.getHours() > SETTLE_HOUR
            || (now.getHours() === SETTLE_HOUR && now.getMinutes() >= SETTLE_MINUTE);
        const days = settledToday ? [yesterday, today] : [today];
        // 结算日：结算完顺便清过期行
        if (settledToday && now.getHours() === SETTLE_HOUR && now.getMinutes() < SETTLE_MINUTE + 10) {
            prune().catch(error => {
                logLine('credit-daily', `每日积分台账清理失败：${error?.message || error}`);
            });
        }
        collect({ days }).catch(error => {
            logLine('credit-daily', `每日积分台账采集异常：${error?.message || error}`);
        });
    }

    /**
     * 启动：开机补一轮 + 每 10 分钟一次。
     */
    function start() {
        if (timer) {
            return;
        }
        timer = setInterval(() => {
            try {
                tick();
            } catch (error) {
                logLine('credit-daily', `每日积分台账巡检异常：${error?.message || error}`);
            }
        }, TICK_MS);
        timer.unref?.();
        bootTimer = setTimeout(async () => {
            bootTimer = null;
            // 先把网关仍留着的历史接上（台账为空时页面才有东西看），
            // 再采今天 —— 顺序反了也无所谓，两步都幂等
            await backfill().catch(() => null);
            await collect({}).catch(() => null);
        }, 15 * 1000);
        bootTimer.unref?.();
    }

    /**
     * 停定时器（测试与服务退出用）。
     */
    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        if (bootTimer) {
            clearTimeout(bootTimer);
            bootTimer = null;
        }
    }

    return {
        collect,
        backfill,
        readRows,
        prune,
        start,
        stop,
        status: () => ({ ...lastSync }),
        /** 汇总视图：按天、按天 × 渠道 */
        summarize: async (options = {}) => {
            const rows = await readRows(options);
            return {
                days: summarizeByDay(rows),
                cells: summarizeByDayProvider(rows),
                rows
            };
        },
        KEEP_DAYS,
        SETTLE_HOUR,
        SETTLE_MINUTE,
        CREDIT_ADDED_CURVE
    };
}
