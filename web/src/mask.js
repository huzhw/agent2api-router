import { computed, ref } from 'vue';

/**
 * 全局账号脱敏开关（只改页面显示，不动接口返回与库里的数据）。
 *
 * 只遮手机号：独立 1 开头的 11 位数字；账号名 / 账号 id / uid 不遮，金额与模型单价也不遮。
 * 默认开启；手动关掉后记进 localStorage（下次仍关）。
 * URL 带 ?mask=1 时强制开启（截图 / 演示用，不受本地开关影响）。
 * 新增账号展示点时统一走 maskAccount，别自己在模板里拼星号。
 * 例外：实时状态「当前账号」列走 maskAccountWhenForced —— 常显真实名，只有 ?mask=1 时遮。
 */
const STORAGE_KEY = 'a2a:mask';

/** 读查询参数：优先标准查询串，其次 hash 路由里 `#/x?y=1` 的那段 */
function queryValue(name) {
    const fromSearch = new URLSearchParams(window.location.search).get(name);
    if (fromSearch !== null) {
        return fromSearch;
    }
    const hash = window.location.hash;
    const index = hash.indexOf('?');
    if (index >= 0) {
        return new URLSearchParams(hash.slice(index + 1)).get(name);
    }
    return null;
}

/** 强制模式：地址栏带 mask=1，开关锁死为开（避免截图前忘了打开） */
const forced = (() => {
    const value = queryValue('mask');
    return value === '1' || value === 'true';
})();

/** 读本地开关：默认开；显式关过（存 '0'）才关；读失败按开处理 */
function readStored() {
    try {
        const stored = window.localStorage.getItem(STORAGE_KEY);
        if (stored === null) {
            return true;
        }
        return stored === '1';
    } catch {
        return true;
    }
}

const on = ref(forced || readStored());

/** 当前是否脱敏（模板直接绑定） */
export const maskOn = computed(() => on.value);

/** 是否处于 URL 强制模式（按钮置灰、说明原因用） */
export const maskForced = forced;

/** 切换开关并记住；强制模式下不允许关 */
export function toggleMask() {
    if (forced) {
        return;
    }
    on.value = !on.value;
    try {
        window.localStorage.setItem(STORAGE_KEY, on.value ? '1' : '0');
    } catch {
        // 隐私模式存不了就只本次生效，不影响显示
    }
}

/**
 * 账号标识脱敏正文：只遮手机号，独立的 1 开头 11 位数字留前 3 后 4（131****8578）。
 * 名字里夹手机号的也只遮那一段（H副-19357273414 → H副-193****3414）。
 * 已带星号的（网关自己遮过的 186****6896）原样返回，避免二次遮；其余名字 / ID / uid 不遮。
 * 空值与占位符由调用方先处理。
 */
function maskText(text) {
    if (text.includes('*')) {
        return text;
    }
    return text.replace(/(?<!\d)1\d{10}(?!\d)/g, phone => `${phone.slice(0, 3)}****${phone.slice(7)}`);
}

/**
 * 账号标识脱敏：只遮手机号（131****8578），其余名字 / ID / uid 原样返回。
 * 空值与占位符原样返回，别把「—」遮成星号。
 */
export function maskAccount(value) {
    const text = String(value ?? '');
    if (!on.value || !text || text === '—') {
        return text;
    }
    return maskText(text);
}

/**
 * 只在 URL 强制模式（?mask=1）下脱敏，页面上的手动开关不影响。
 * 「实时状态 · 当前账号」列专用：该列常显真实账号名（架构师口径），
 * 只有截图 / 演示时临时加 ?mask=1 才遮住。
 */
export function maskAccountWhenForced(value) {
    const text = String(value ?? '');
    if (!forced || !text || text === '—') {
        return text;
    }
    return maskText(text);
}
