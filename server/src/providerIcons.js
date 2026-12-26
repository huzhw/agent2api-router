import fs from 'node:fs';

/**
 * 提供商图标辅助模块（纯逻辑 + 只读目录扫描）：
 * 1. 校验并识别网关脚本插件静态图标路径 `/plugins/script-icons/<sha>.<ext>`；
 * 2. 对网关未下发图标的渠道（Magpie 脚本插件包 icon=null、未配 presetKey 的自定义渠道）
 *    按三档回落自动补齐：同渠道族继承 → Router 本地 provider-icons 文件匹配 → 自定义渠道保守匹配。
 */

/** 脚本插件图标文件名白名单：仅允许 16–128 位十六进制哈希 + 常见图片后缀，杜绝路径穿越与越权透传 */
export const SCRIPT_ICON_FILE_RE = /^[a-f0-9]{16,128}\.(?:png|svg|webp|jpg|jpeg)$/i;

/** 网关返回的脚本插件相对路径格式（与文件名白名单严格一一对应） */
export const SCRIPT_ICON_PATH_RE = /^\/plugins\/script-icons\/([a-f0-9]{16,128}\.(?:png|svg|webp|jpg|jpeg))$/i;

/** 允许透传的图标文件体积上限（512 KB，实测脚本插件图标均在 1–60 KB） */
export const MAX_SCRIPT_ICON_BYTES = 512 * 1024;

/** 同源基名剥离后缀（与 shared/channelFamily.js 判族后缀保持一致） */
const STRIP_SUFFIXES = ['-plugin', '-cn', '-global'];

/** 支持的图标图片扩展名 */
const ICON_EXT_RE = /\.(png|svg|webp|jpg|jpeg)$/i;

/**
 * 校验脚本图标文件名是否安全（只允许十六进制哈希 + 图片后缀）。
 *
 * @param {string} name 路径参数 `:file`
 * @returns {boolean}
 */
export function isSafeScriptIconFile(name) {
    if (typeof name !== 'string') {
        return false;
    }
    return SCRIPT_ICON_FILE_RE.test(name);
}

/**
 * 判断网关下发的图标地址是否为脚本插件相对路径 `/plugins/script-icons/<file>`。
 *
 * @param {string} value 网关 providerIcons 单项值
 * @returns {boolean}
 */
export function isGatewayScriptIconPath(value) {
    if (typeof value !== 'string') {
        return false;
    }
    return SCRIPT_ICON_PATH_RE.test(value);
}

/**
 * 把本地图标文件名清单建成 `小写基名 → 真实文件名` 索引。
 * 同名基名同时存在多后缀时优先级：png > webp > svg > jpg > jpeg。
 *
 * @param {string[]} filenames 目录内文件名数组
 * @returns {Map<string, string>}
 */
export function indexLocalIconFiles(filenames) {
    const extRank = { png: 5, webp: 4, svg: 3, jpg: 2, jpeg: 1 };
    const rankByStem = new Map();
    const index = new Map();
    const list = Array.isArray(filenames) ? filenames : [];
    for (const raw of list) {
        if (typeof raw !== 'string') {
            continue;
        }
        const trimmed = raw.trim();
        if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
            continue;
        }
        if (!ICON_EXT_RE.test(trimmed)) {
            continue;
        }
        const dot = trimmed.lastIndexOf('.');
        const stem = trimmed.slice(0, dot).toLowerCase();
        const ext = trimmed.slice(dot + 1).toLowerCase();
        if (!stem) {
            continue;
        }
        const rank = extRank[ext];
        if (rank === undefined) {
            continue;
        }
        const prevRank = rankByStem.get(stem);
        if (prevRank === undefined || rank > prevRank) {
            rankByStem.set(stem, rank);
            index.set(stem, trimmed);
        }
    }
    return index;
}

/**
 * 为渠道 id 匹配 Router 本地 `provider-icons` 里的真实文件名：
 * 优先精确匹配渠道 id，其次依次剥掉 `-plugin` / `-cn` / `-global` 后缀匹配基名。
 *
 * @param {string} providerId 裸渠道 id
 * @param {Map<string, string>} fileIndex `indexLocalIconFiles` 生成的索引
 * @returns {string} 命中的真实文件名（带扩展名），未命中返回空串
 */
export function resolveLocalIconForId(providerId, fileIndex) {
    const id = String(providerId ?? '').trim().toLowerCase();
    if (!id || !(fileIndex instanceof Map)) {
        return '';
    }
    const exact = fileIndex.get(id);
    if (exact) {
        return exact;
    }
    for (const suffix of STRIP_SUFFIXES) {
        if (!id.endsWith(suffix)) {
            continue;
        }
        const base = id.slice(0, -suffix.length);
        if (!base) {
            continue;
        }
        const hit = fileIndex.get(base);
        if (hit) {
            return hit;
        }
    }
    return '';
}

/**
 * 为网关未配置 presetKey 的自定义渠道（`custom-*`）做保守本地文件匹配：
 * 仅当渠道显示名的英文词元（长度 ≥ 3）精确命中本地图标基名，或去符号后的英文名
 * 以某基名（长度 ≥ 4）开头时才命中，按最长基名优先；绝不做短词子串猜测。
 *
 * @param {string} label 自定义渠道显示名（如 `Kimi-Plus订阅`）
 * @param {Map<string, string>} fileIndex `indexLocalIconFiles` 生成的索引
 * @returns {string} 命中的真实文件名（带扩展名），未命中返回空串
 */
export function resolveCustomProviderPreset(label, fileIndex) {
    const text = String(label ?? '').trim().toLowerCase();
    if (!text || !(fileIndex instanceof Map)) {
        return '';
    }
    const rawTokens = text.split(/[^a-z0-9]+/).filter(Boolean);
    const tokenSet = new Set();
    let stripped = '';
    for (const token of rawTokens) {
        stripped += token;
        if (token.length >= 3) {
            tokenSet.add(token);
        }
    }
    if (tokenSet.size === 0 && stripped.length < 4) {
        return '';
    }
    // 先查精确词元命中（长度降序，长词更具体）
    const stemsByLen = [...fileIndex.keys()].sort((left, right) => right.length - left.length);
    for (const stem of stemsByLen) {
        if (stem.length >= 3 && tokenSet.has(stem)) {
            return fileIndex.get(stem);
        }
    }
    // 再查前缀命中（仅限长度 ≥ 4 的具体品牌基名）
    if (stripped.length >= 4) {
        for (const stem of stemsByLen) {
            if (stem.length >= 4 && stripped.startsWith(stem)) {
                return fileIndex.get(stem);
            }
        }
    }
    return '';
}

/**
 * 合并网关图标与本地补齐结果（纯函数，不修改入参）：
 * 1. 网关已有图标（data URL 或同源 `/plugins/script-icons/...`）直接保留；
 * 2. 网关未给图标时，优先继承同渠道族内兄弟的网关图标（如 `trae-cn` 继承 `trae`）；
 * 3. 仍无图标且网关未配 presetKey 时，按本地 `provider-icons` 真实文件匹配
 *    （精确 id / 剥后缀基名；`custom-*` 再走保守名称匹配）。
 *
 * @param {object} input
 * @param {Record<string, string>} [input.rawIcons] 网关 accountsIndex 返回的图标表
 * @param {Map<string, string>|Record<string, string>} [input.presetsFromGateway] 网关自定义渠道 presetKey 表
 * @param {Array<{id: string, label?: string}>} [input.channels] 当前渠道清单
 * @param {Map<string, string[]>} [input.families] 渠道族表（族键 → 成员 id 数组）
 * @param {string[]} [input.localIconFiles] Router 本地 `provider-icons` 文件名清单
 * @returns {{ icons: Record<string, string>, presets: Record<string, string> }}
 */
export function enrichProviderIcons({
    rawIcons = {},
    presetsFromGateway = new Map(),
    channels = [],
    families = new Map(),
    localIconFiles = []
} = {}) {
    const icons = {};
    if (rawIcons && typeof rawIcons === 'object') {
        for (const [id, value] of Object.entries(rawIcons)) {
            if (typeof value === 'string' && value) {
                icons[id] = value;
            }
        }
    }

    const presets = {};
    if (presetsFromGateway instanceof Map) {
        for (const [id, key] of presetsFromGateway.entries()) {
            if (id && typeof key === 'string' && key) {
                presets[id] = key;
            }
        }
    } else if (presetsFromGateway && typeof presetsFromGateway === 'object') {
        for (const [id, key] of Object.entries(presetsFromGateway)) {
            if (id && typeof key === 'string' && key) {
                presets[id] = key;
            }
        }
    }

    const fileIndex = indexLocalIconFiles(localIconFiles);
    const channelList = Array.isArray(channels) ? channels : [];
    const seenIds = new Set();

    for (const channel of channelList) {
        const id = String(channel?.id ?? '').trim();
        if (!id || seenIds.has(id)) {
            continue;
        }
        seenIds.add(id);

        // ① 网关已有图标（含同源代理路径）：直接保留
        if (icons[id]) {
            continue;
        }

        // ② 同渠道族兄弟有网关图标：自动继承（如 trae-cn 继承 trae，minimax-code-global 继承 minimax-code）
        let siblingIcon = '';
        if (families instanceof Map) {
            for (const members of families.values()) {
                if (!Array.isArray(members) || !members.includes(id)) {
                    continue;
                }
                for (const member of members) {
                    if (member !== id && icons[member]) {
                        siblingIcon = icons[member];
                        break;
                    }
                }
                break;
            }
        }
        if (siblingIcon) {
            icons[id] = siblingIcon;
            continue;
        }

        // ③ 网关已显式指定 presetKey（如 OpenCode Go → opencode-go）：尊重网关配置
        if (presets[id]) {
            continue;
        }

        // ④ Router 本地 provider-icons 真实文件匹配（精确 id → 剥 -plugin/-cn/-global 基名）
        const localFile = resolveLocalIconForId(id, fileIndex);
        if (localFile) {
            presets[id] = localFile;
            continue;
        }

        // ⑤ 自定义渠道兜底：按显示名英文词元保守匹配本地文件（如 Kimi-Plus订阅 → kimi.svg）
        if (id.startsWith('custom-')) {
            const customFile = resolveCustomProviderPreset(channel.label, fileIndex);
            if (customFile) {
                presets[id] = customFile;
            }
        }
    }

    return { icons, presets };
}

/**
 * 顺序扫描候选目录，返回首个存在目录里的文件名清单（只读，目录不存在时回空数组）。
 *
 * @param {string[]} iconDirs 候选目录列表（如 `[web/dist/provider-icons, web/public/provider-icons]`）
 * @returns {string[]}
 */
export function readLocalIconFiles(iconDirs) {
    const dirs = Array.isArray(iconDirs) ? iconDirs : [];
    for (const dir of dirs) {
        if (typeof dir !== 'string' || !dir) {
            continue;
        }
        try {
            const entries = fs.readdirSync(dir);
            if (entries.length > 0) {
                return entries;
            }
        } catch {
            // 候选目录不存在或不可读时试下一个
        }
    }
    return [];
}
