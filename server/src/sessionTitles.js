/**
 * 会话标题内存缓存（ZCode 钩子同步过来的会话名）。
 *
 * 背景：ZCode 请求只带会话 id，不带左侧会话标题；标题存在 ZCode 本机库里。
 * 主力机上的 ZCode 钩子（UserPromptSubmit / Stop）查到标题后经本机日报管家转发给 Router，
 * 实时链路大屏第一列据此显示会话标题；没有标题的会话仍显示 id 短码。
 *
 * 口径：
 * - 只存进程内存，不写库、不写文件，重启后等钩子下一拍补发自动恢复；
 * - 键是规范化后的会话 id：去掉 `sess_` / `subagent_agent_` 前缀（与 ZCode 出站
 *   `x-session-id` 的去前缀口径一致，请求流水里的 sessionId 也是无前缀形态）；
 * - 标题压成单行、截到 120 字；空标题 / 空 id 拒收；
 * - 最多保留 500 条，超出按写入先后淘汰最旧一条。
 */

/** 标题最大长度（字符数）：超长截断，避免大屏第一列被整段文字撑爆 */
export const SESSION_TITLE_MAX_LEN = 120;

/** 缓存条目上限：超过后淘汰最旧写入的一条 */
export const SESSION_TITLE_MAX_ENTRIES = 500;

/**
 * 建一份会话标题表。
 */
export function createSessionTitles() {
    /** 规范化会话 id → { title, at } */
    const titles = new Map();
    /** 最近一次收到标题同步的时刻（毫秒）；0 = 从没收到过（大屏据此显示会话标题功能未连接） */
    let lastSyncAt = 0;
    /** 成功写入标题的次数（含同标题重复推送与改名） */
    let syncCount = 0;

    /**
     * 规范化会话 id：去掉 ZCode 内部前缀，空值归空串。
     *
     * @param {*} sessionId 原始会话 id（带不带 sess_ 前缀都认）
     * @returns {string}
     */
    function normalizeId(sessionId) {
        let text = '';
        if (sessionId !== null && sessionId !== undefined) {
            text = String(sessionId).trim();
        }
        if (!text) {
            return '';
        }
        if (text.startsWith('sess_')) {
            text = text.slice('sess_'.length);
        }
        if (text.startsWith('subagent_agent_')) {
            text = text.slice('subagent_agent_'.length);
        }
        return text.trim();
    }

    /**
     * 规范化标题：压成单行、去首尾空白、超长截断；空标题归空串。
     *
     * @param {*} title 原始标题
     * @returns {string}
     */
    function normalizeTitle(title) {
        let text = '';
        if (title !== null && title !== undefined) {
            text = String(title).replace(/[\r\n\t]+/g, ' ').trim();
        }
        if (!text) {
            return '';
        }
        if (text.length > SESSION_TITLE_MAX_LEN) {
            return text.slice(0, SESSION_TITLE_MAX_LEN);
        }
        return text;
    }

    /**
     * 写入 / 更新一条会话标题。
     *
     * @param {*} sessionId 会话 id
     * @param {*} title 会话标题
     * @param {number} [now] 当前时刻（毫秒）
     * @returns {{sessionId: string, title: string, changed: boolean}|null} 无效输入返回 null
     */
    function set(sessionId, title, now = Date.now()) {
        const key = normalizeId(sessionId);
        const text = normalizeTitle(title);
        if (!key || !text) {
            return null;
        }
        const prev = titles.get(key);
        let changed = true;
        if (prev) {
            if (prev.title === text) {
                changed = false;
            }
        }
        // 先删再写：把最近更新的会话挪到队尾，淘汰时先丢最久没更新的
        titles.delete(key);
        titles.set(key, { title: text, at: now });
        while (titles.size > SESSION_TITLE_MAX_ENTRIES) {
            const oldestKey = titles.keys().next().value;
            titles.delete(oldestKey);
        }
        lastSyncAt = now;
        syncCount += 1;
        return { sessionId: key, title: text, changed };
    }

    /**
     * 查一条会话标题（只读）。
     *
     * @param {*} sessionId 会话 id
     * @returns {string} 没收录返回空串
     */
    function get(sessionId) {
        const key = normalizeId(sessionId);
        if (!key) {
            return '';
        }
        const item = titles.get(key);
        if (!item) {
            return '';
        }
        return item.title;
    }

    /**
     * 按一批会话 id 取出标题映射（只返回命中的）。
     *
     * @param {Iterable<*>} sessionIds 会话 id 集合（可重复）
     * @returns {Object<string, string>} 规范化会话 id → 标题
     */
    function pick(sessionIds) {
        const out = {};
        if (!sessionIds || typeof sessionIds[Symbol.iterator] !== 'function') {
            return out;
        }
        for (const raw of sessionIds) {
            const key = normalizeId(raw);
            if (!key || out[key] !== undefined) {
                continue;
            }
            const item = titles.get(key);
            if (item) {
                out[key] = item.title;
            }
        }
        return out;
    }

    /**
     * 当前缓存条数（诊断 / 测试用）。
     *
     * @returns {number}
     */
    function size() {
        return titles.size;
    }

    /**
     * 同步状态快照（大屏显示「会话标题功能是否已连接」用）。
     *
     * @returns {{size: number, lastSyncAt: number, syncCount: number}} 缓存条数、最近一次收到时刻、累计收到次数
     */
    function stats() {
        return {
            size: titles.size,
            lastSyncAt,
            syncCount
        };
    }

    return {
        set,
        get,
        pick,
        size,
        stats
    };
}
