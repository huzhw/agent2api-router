import { computed, ref } from 'vue';

/**
 * 全局账号脱敏开关（只改页面显示，不动接口返回与库里的数据）。
 *
 * 两种遮法（架构师口径：名字不遮、ID 要遮）：
 * - 账号名 maskAccountName：名字原样显示，只把里面的 11 位手机号就地遮成 175****2125；
 *   网关自己遮过的（186****6896）原样返回，不二次处理。
 * - 账号 ID / uid / 短号 maskAccount：先遮手机号，再对剩下的标识按「前 2 位 + •••」遮。
 * 金额与模型单价不遮。默认开启；手动关掉后记进 localStorage（下次仍关）。
 * URL 带 ?mask=1 时强制开启（截图 / 演示用，不受本地开关影响）。
 * 名字展示点走 maskAccountName，ID / 短号展示点走 maskAccount，别自己在模板里拼星号。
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
 * 手机号脱敏：独立的 1 开头 11 位数字留前 3 后 4（131****8578）。
 * 名字里夹手机号的只遮那一段（H副·19357273414 → H副·193****3414）；
 * 已带星号的（网关自己遮过的 186****6896）原样返回，避免二次遮。
 *
 * 两侧边界用「前后各吃一个非数字字符再原样吐回」，不用后行断言 (?<!\d)：
 * 老引擎（Safari < 16.4 等）遇到后行断言是语法错误，整包脚本会直接加载失败。
 */
function maskPhone(text) {
    if (text.includes('*')) {
        return text;
    }
    return text.replace(/(^|\D)(1\d{10})(?!\d)/g, (whole, prefix, phone) => (
        `${prefix}${phone.slice(0, 3)}****${phone.slice(7)}`
    ));
}

/**
 * 账号名脱敏：名字原样保留，只遮里面夹带的手机号。
 * 空值与占位符原样返回，别把「—」遮成星号。
 */
export function maskAccountName(value) {
    const text = String(value ?? '');
    if (!on.value || !text || text === '—') {
        return text;
    }
    return maskPhone(text);
}

/**
 * 账号 ID / uid / 短号脱敏：按「前 2 位 + •••」遮。
 * 例外：整个值正好是 11 位手机号（有的渠道拿手机号当账号 id）时按手机号格式遮，
 * 否则会遮成 13••• 那样既看不出是号、又没真正藏住后 4 位。
 */
export function maskAccount(value) {
    const text = String(value ?? '');
    if (!on.value || !text || text === '—') {
        return text;
    }
    if (/^1\d{10}$/.test(text)) {
        return `${text.slice(0, 3)}****${text.slice(7)}`;
    }
    if (text.length <= 2) {
        return '•••';
    }
    return `${text.slice(0, 2)}•••`;
}
