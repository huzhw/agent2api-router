import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../config.js';

/**
 * Phanthy 积分余额账本（手改余额 + 按请求自动扣减）。
 *
 * 上游没有可读的积分余额接口，余额由人手动设定一个起点（PUT /api/router/access/balance），
 * 之后每笔成功的模型请求按 usage × 模型积分单价（points_per_1m_tokens）自动扣减。
 *
 * 状态落在 server/data/phanthy-credits.json（不进 git）：
 * { remaining, total, unit, setAt, updatedAt }
 * - remaining 是当前余额（未设置过返回 null = 未查询，页面写「—」）；
 * - total 是人工填的总量（可空）；unit 默认「积分」；
 * - setAt 人手设置时刻，updatedAt 最近一次扣减时刻。
 *
 * 设计要点：
 * - 读不到 / 文件坏了 → read() 返回 null（未查询），绝不拿 0 冒充额度用尽；
 * - 扣减只减不增；扣到 0 封顶（不为负）；并发是 Node 单线程串行，无需锁。
 */

/** 默认状态文件 */
export const CREDITS_FILE = path.join(DATA_DIR, 'phanthy-credits.json');

function textOf(value) {
    if (typeof value === 'string') {
        return value.trim();
    }
    if (value === null || value === undefined) {
        return '';
    }
    return String(value).trim();
}

function numberOrNull(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return null;
    }
    return number;
}

/**
 * 创建 Phanthy 积分账本（按文件路径读写；测试可用假读写注入）。
 *
 * @param {object} [options]
 * @param {string} [options.file] 状态文件路径
 * @returns {object} 账本实例
 */
export function createPhanthyCredits({ file = CREDITS_FILE } = {}) {
    /** 读当前状态；文件不存在 / 坏掉 / 没 remaining 都返回 null */
    function read() {
        try {
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
                return null;
            }
            const remaining = numberOrNull(raw.remaining);
            if (remaining === null) {
                return null;
            }
            return {
                remaining,
                total: numberOrNull(raw.total),
                unit: textOf(raw.unit) || '积分',
                setAt: numberOrNull(raw.setAt) ?? 0,
                updatedAt: numberOrNull(raw.updatedAt) ?? 0
            };
        } catch {
            return null;
        }
    }

    /** 写整份状态（先建目录） */
    function write(state) {
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
            return true;
        } catch {
            return false;
        }
    }

    /**
     * 人手设置余额。
     *
     * @param {{remaining: number, total?: number|null, unit?: string}} input 余额读数
     * @returns {object} 写入后的状态
     */
    function set(input = {}) {
        const now = Date.now();
        const state = {
            remaining: numberOrNull(input.remaining),
            total: numberOrNull(input.total),
            unit: textOf(input.unit) || '积分',
            setAt: now,
            updatedAt: now
        };
        write(state);
        return state;
    }

    /**
     * 扣减一笔积分（只减不增，扣到 0 封顶）。
     *
     * @param {number} points 要扣的积分
     * @returns {object|null} 扣减后的状态；没设过余额返回 null
     */
    function deduct(points) {
        const current = read();
        if (!current) {
            return null;
        }
        const amount = Number(points);
        if (!Number.isFinite(amount) || amount <= 0) {
            return current;
        }
        const next = Math.max(0, Number((current.remaining - amount).toFixed(4)));
        const state = { ...current, remaining: next, updatedAt: Date.now() };
        write(state);
        return state;
    }

    /** 清空手动余额（回到未查询） */
    function clear() {
        try {
            fs.unlinkSync(file);
            return true;
        } catch {
            return false;
        }
    }

    return { read, set, deduct, clear, file };
}

/** 默认账本实例（适配器与 HTTP 接口共用的那一份） */
export const phanthyCredits = createPhanthyCredits();
