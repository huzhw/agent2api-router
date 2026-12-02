import { computed, ref } from 'vue';

/**
 * 全局账号脱敏开关（只改页面显示，不动接口返回与库里的数据）。
 *
 * 只遮账号标识：账号名 / 账号 id / uid / 缩略号；金额与模型单价不遮。
 * 默认开启；手动关掉后记进 localStorage（下次仍关）。
 * URL 带 ?mask=1 时强制开启（截图 / 演示用，不受本地开关影响）。
 * 新增账号展示点时统一走 maskAccount，别自己在模板里拼星号。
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
 * 账号标识脱敏：留前 2 个字符 + •••。
 * 空值与占位符原样返回，别把「—」遮成星号。
 */
export function maskAccount(value) {
    const text = String(value ?? '');
    if (!on.value || !text || text === '—') {
        return text;
    }
    if (text.length <= 2) {
        return '•••';
    }
    return `${text.slice(0, 2)}•••`;
}
