/**
 * 接入命名空间（前后端同一份）。
 *
 * 多接入之后渠道会重名：Agent2API 网关里有 zcode，zcode2api 接入里也有 zcode。
 * 调度状态（单活跃号 / 处理中 / 冷却 / 换号锁）、流水、账本、排名字段一律用
 * `接入id::渠道id` 的复合键做命名空间；展示层再拆回两段，页面不要自己 split。
 *
 * 约定：
 * - 接入 id 只允许小写字母、数字、下划线、短横线，且不能为空；
 * - 渠道 id 可以含短横线、下划线等，但不允许含分隔符 `::`；
 * - 分隔符只认第一次出现的位置：渠道 id 里即使再出现 `::` 也归到渠道段，不参与拆分。
 */

/** 接入与渠道之间的分隔符；Redis 键、内存 Map、流水字段共用这一个 */
export const ACCESS_KEY_SEPARATOR = '::';

/** 接入 id 的白名单：小写开头，后接小写字母 / 数字 / `_` / `-` */
const ACCESS_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** 渠道 id 不允许含分隔符（避免拆分歧义） */
const CHANNEL_ID_FORBIDDEN = ACCESS_KEY_SEPARATOR;

/**
 * 是否合法的接入 id。
 *
 * @param {unknown} value 待检查的值
 * @returns {boolean} true = 可以当接入 id 用
 */
export function isValidAccessId(value) {
    return typeof value === 'string' && ACCESS_ID_PATTERN.test(value);
}

/**
 * 是否合法的渠道 id：非空字符串，且不含 `::`。
 *
 * @param {unknown} value 待检查的值
 * @returns {boolean} true = 可以当渠道 id 用
 */
export function isValidChannelId(value) {
    return typeof value === 'string' && value.trim() !== '' && !value.includes(CHANNEL_ID_FORBIDDEN);
}

/**
 * 拼复合渠道键。
 *
 * @param {string} accessId 接入 id（如 agent2api）
 * @param {string} channelId 接入内的渠道 id（如 raccoon）
 * @returns {string} `agent2api::raccoon`
 * @throws {Error} 任一段非法时抛出，调用方应在同步快照阶段就暴露问题
 */
export function channelKeyOf(accessId, channelId) {
    if (!isValidAccessId(accessId)) {
        throw new Error(`接入 id 不合法：${String(accessId)}`);
    }
    if (!isValidChannelId(channelId)) {
        throw new Error(`渠道 id 不合法：${String(channelId)}`);
    }
    return `${accessId}${ACCESS_KEY_SEPARATOR}${channelId}`;
}

/**
 * 拆复合渠道键。
 *
 * 没有分隔符的旧键（历史 Redis 键 / 旧流水）按「accessId 为空、整串是渠道」返回，
 * 迁移代码据此把旧键映射回 agent2api，不在这里猜接入。
 *
 * @param {string} key 复合键或旧裸渠道 id
 * @returns {{accessId: string, channelId: string}} 拆出的两段
 */
export function splitChannelKey(key) {
    const text = String(key ?? '');
    const index = text.indexOf(ACCESS_KEY_SEPARATOR);
    if (index <= 0) {
        return { accessId: '', channelId: text };
    }
    return {
        accessId: text.slice(0, index),
        channelId: text.slice(index + ACCESS_KEY_SEPARATOR.length)
    };
}

/**
 * 是否是复合渠道键（含合法接入前缀）。
 *
 * @param {unknown} key 待检查的键
 * @returns {boolean} true = 形如 `agent2api::raccoon`
 */
export function isCompositeChannelKey(key) {
    const { accessId, channelId } = splitChannelKey(key);
    return isValidAccessId(accessId) && isValidChannelId(channelId);
}

/**
 * 取复合键里的接入 id；旧裸键返回空串。
 *
 * @param {string} key 复合键
 * @returns {string} 接入 id
 */
export function accessIdOf(key) {
    return splitChannelKey(key).accessId;
}

/**
 * 取复合键里的渠道 id；旧裸键原样返回。
 *
 * @param {string} key 复合键
 * @returns {string} 渠道 id
 */
export function channelIdOf(key) {
    return splitChannelKey(key).channelId;
}

/**
 * 取「知识库 / 配置 / 实测样本」用的裸渠道 id：复合键剥前缀，旧裸键原样返回。
 * 与 channelIdOf 的区别是空值兜底：空键返回空串，不会把 undefined 带进查表。
 *
 * @param {string} key 复合键或裸渠道 id
 * @returns {string} 裸渠道 id
 */
export function rawChannelIdOf(key) {
    const { accessId, channelId } = splitChannelKey(key);
    if (accessId) {
        if (channelId) {
            return channelId;
        }
    }
    return String(key ?? '');
}
