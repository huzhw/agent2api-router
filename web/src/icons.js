import { ref } from 'vue';
import { fetchProviderIcons } from './api.js';

/**
 * 提供商 logo 的进程内缓存（跨页共用一份）。
 *
 * 图标来自网关的 providerIcons：多数家是 base64 data URL，少数家（MiniMax 等）
 * 是网关静态路径（后端已补成绝对地址）。自定义渠道没有网关图标，改按
 * presetKey 映射到本地 /provider-icons/<key>.png（如商汤日日新 → sensenova.png）。
 *
 * 整份约 1.2MB，只在第一次用到时拉一次：切页、多次挂载都不重复请求；
 * 同一时刻的并发调用共用同一个 Promise。
 */
const icons = ref({});
const presets = ref({});
let loading = null;

/**
 * 取全量图标表与预置键表（返回同一份 ref，页面直接模板绑定即可）。
 */
export async function ensureIcons() {
    if (Object.keys(icons.value).length > 0) {
        return { icons: icons.value, presets: presets.value };
    }
    if (!loading) {
        loading = fetchProviderIcons()
            .then(result => {
                if (result.icons && Object.keys(result.icons).length > 0) {
                    icons.value = result.icons;
                }
                if (result.presets && Object.keys(result.presets).length > 0) {
                    presets.value = result.presets;
                }
                return { icons: icons.value, presets: presets.value };
            })
            .finally(() => {
                loading = null;
            });
    }
    await loading;
    return { icons: icons.value, presets: presets.value };
}

/** 当前图标表（只读）。 */
export function iconMap() {
    return icons;
}

/** 当前自定义渠道 → 预置图标键的映射（只读）。 */
export function presetMap() {
    return presets;
}

/**
 * 某个渠道最终的 logo 地址：网关图标优先，其次本地预置图标，都没有返回空串。
 *
 * @param {string} provider 裸渠道 id
 * @param {string} presetKey 自定义渠道的预置图标键（不带扩展名；带扩展名时原样用）
 * @param {'png'|'svg'} [ext] 预置图标的扩展名：本地目录两种都有，png 缺图时组件会再试 svg
 */
export function logoSource(provider, presetKey, ext = 'png') {
    const direct = icons.value[provider];
    if (direct) {
        return direct;
    }
    if (!presetKey) {
        return '';
    }
    // 键本身带扩展名（网关个别家这么给）：原样用，不再拼后缀
    if (/\.(png|svg|webp|jpg|jpeg)$/i.test(presetKey)) {
        return `/provider-icons/${presetKey}`;
    }
    return `/provider-icons/${presetKey}.${ext}`;
}