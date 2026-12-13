/**
 * 对外模型身份自动拼装（纯函数）：把池成员归族，拼出「统一代理模型」的 id 与显示名。
 *
 * 为什么要有它：对外只有一个模型名，客户端只认这一个。名字原来手写在 config 里，
 * 池里模型一升级就得手改；这里从池成员现算 —— 池里有哪些模型，名字就长什么样。
 *
 * 拼法（示例：池里 26 个成员变体 → 5 个家族）：
 *   ds-v41f        DeepSeek-V4.1-Flash        → deepseek4.1f
 *   ds-v41f-1017   DeepSeek-V4.1-Flash-1017   → deepseek4.1f（快照后缀剥掉，与上条同 token 去重）
 *   glm-53-flash   GLM-5.3-Flash              → glm5.3f
 *   mm-m31f        MiniMax-M3.1-Flash         → minimax3.1f
 *   kimi-k3        Kimi-K3                    → kimi3（旗舰档，默认不拼）
 * 最终：A2A-deepseek4.1f+glm5.3f+minimax3.1f-pool
 * 显示名：DeepSeek V4.1 Flash + GLM 5.3 Flash + MiniMax M3.1 Flash
 *
 * 口径：
 *   · 归族走 shared/modelMeta.js 的 resolveModelGroup（与模型知识库 / 调度同一套）；
 *   · flash 判定 = 版本名里含 flash（忽略大小写）；不含的算旗舰档，includeFlagship 开了才拼；
 *   · 快照后缀（-1017 / -0731 这类纯数字段）剥掉，同一家族的不同快照合成一个 token；
 *   · 最多拼 maxFamilies 个家族，超出按家族键排序截断并回报 omitted 数量；
 *   · 一个家族都拼不出来时回落 A2A-pool，名字留空由调用方再兜底。
 */
import { resolveModelGroup } from '../../shared/modelMeta.js';

/** 最多拼几个家族：model 名过长会被部分客户端拒收，超出截断并在页面显示省略数 */
const MAX_FAMILIES = 8;

/** 厂牌 → token 前缀（小写）；没收录的厂牌按厂牌名清洗后原样用 */
const VENDOR_TOKENS = {
    deepseek: 'deepseek',
    glm: 'glm',
    minimax: 'minimax',
    kimi: 'kimi',
    qwen: 'qwen',
    gpt: 'gpt',
    gemini: 'gemini',
    claude: 'claude'
};

/** 兜底 id：池里一个能拼的家族都没有时用（不含模型版本，永远不过时） */
export const FALLBACK_PUBLIC_MODEL_ID = 'A2A-pool';

/**
 * 版本号核心：去掉厂牌前缀、flash 词、快照后缀与版本字母前缀，只留数字与点。
 *   DeepSeek-V4.1-Flash-1017 → 4.1
 *   GLM-5.3-Flash            → 5.3
 *   MiniMax-M3.1-Flash       → 3.1
 *   Kimi-K3                  → 3
 */
function versionCoreOf(version, vendor) {
    let text = String(version ?? '').toLowerCase().trim();
    const vendorKey = String(vendor ?? '').toLowerCase().trim();
    if (vendorKey && text.startsWith(vendorKey)) {
        text = text.slice(vendorKey.length).replace(/^[-_\s]+/, '');
    }
    // 去掉 flash 这个词（连同两侧分隔符），flash 档由 token 末尾的 f 表达
    text = text.replace(/[-_\s]*flash[-_\s]*/g, '-');
    // 剥快照后缀：-1017 / -0731 这类纯数字段，可能叠多段
    while (/-\d+$/.test(text)) {
        text = text.slice(0, text.lastIndexOf('-'));
    }
    // 版本字母前缀：v4.1 → 4.1、m3.1 → 3.1
    text = text.replace(/^[a-z](?=\d)/, '');
    return text.replace(/[^0-9.]/g, '');
}

/**
 * 单个家族的 token：厂牌小写 + 版本号 + flash 档的 f。
 * 认不出厂牌时按模型 id 清洗出一个可读 token（保留字母数字与点）。
 */
function tokenOf({ vendor, version, model, flash }) {
    const vendorKey = String(vendor ?? '').toLowerCase().trim();
    const vendorToken = VENDOR_TOKENS[vendorKey] ?? vendorKey.replace(/[^a-z0-9]/g, '');
    const core = versionCoreOf(version, vendor);
    if (vendorToken && core) {
        return `${vendorToken}${core}${flash ? 'f' : ''}`;
    }
    // 知识库认不出的模型：拿归一化 id 清洗（去分隔符，保留数字与点）
    const raw = String(model ?? '').toLowerCase().replace(/[^a-z0-9.]/g, '');
    if (!raw) {
        return '';
    }
    return raw;
}

/**
 * 家族显示名：版本名把连字符换空格（DeepSeek-V4.1-Flash → DeepSeek V4.1 Flash）。
 * 尾部快照段与 token 同口径剥掉（-1017 → DeepSeek V4.1 Flash）；版本号本身
 * （GLM-5 / MiniMax-M3.1）不能误伤 —— 只在前面已有数字段时，末尾纯数字段才算快照。
 */
function displayNameOf({ vendor, version, model }) {
    const text = String(version ?? '').trim();
    if (!text) {
        return String(model ?? '').trim();
    }
    const segments = text.split('-');
    while (segments.length > 1
        && /^\d+$/.test(segments[segments.length - 1])
        && segments.slice(0, -1).some(seg => /\d/.test(seg))) {
        segments.pop();
    }
    return segments.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * 池成员 → 对外模型身份。
 *
 * @param {Array<{provider: string, model: string}>} members 池成员（provider 可为复合键）
 * @param {object} [options]
 * @param {object} [options.aliases] 归类映射（routing.modelAliases），与调度同口径
 * @param {boolean} [options.includeFlagship] 是否把非 flash（旗舰）家族也拼进去
 * @param {number} [options.maxFamilies] 家族上限，默认 8
 * @returns {{id: string, name: string, families: Array<{token: string, name: string, key: string, flash: boolean}>, omitted: number}}
 */
export function buildPublicModelIdentity(members, options = {}) {
    const aliases = options.aliases && typeof options.aliases === 'object' && !Array.isArray(options.aliases)
        ? options.aliases
        : {};
    const includeFlagship = options.includeFlagship === true;
    const maxFamilies = Number.isInteger(options.maxFamilies) && options.maxFamilies > 0
        ? options.maxFamilies
        : MAX_FAMILIES;

    // token → 家族：同一 token 只留第一次出现（家族键排序后基础版本在前，快照版被吸收）
    const byToken = new Map();
    for (const member of Array.isArray(members) ? members : []) {
        const model = String(member?.model ?? '').trim();
        if (!model) {
            continue;
        }
        const resolved = resolveModelGroup(member?.provider, model, aliases);
        const key = String(resolved?.key || model);
        const meta = resolved?.meta ?? null;
        const version = String(meta?.version || model);
        const vendor = String(meta?.vendor || '');
        const flash = /flash/i.test(version);
        if (!flash && !includeFlagship) {
            continue;
        }
        const token = tokenOf({ vendor, version, model, flash });
        if (!token) {
            continue;
        }
        if (!byToken.has(token)) {
            byToken.set(token, {
                token,
                name: displayNameOf({ vendor, version, model }),
                key,
                flash
            });
        }
    }

    const sorted = [...byToken.values()].sort((left, right) => left.key.localeCompare(right.key));
    const kept = sorted.slice(0, maxFamilies);
    const omitted = sorted.length - kept.length;
    if (kept.length === 0) {
        return { id: FALLBACK_PUBLIC_MODEL_ID, name: '', families: [], omitted: 0 };
    }
    return {
        id: `A2A-${kept.map(item => item.token).join('+')}-pool`,
        name: kept.map(item => item.name).join(' + '),
        families: kept,
        omitted
    };
}
