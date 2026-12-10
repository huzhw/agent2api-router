/**
 * 运行监控页的动效工具（无依赖，纯前端）。
 *
 * 设计原则：
 * 1. 只做「数据在动」的提示，不做装饰；
 * 2. 系统开了「减少动态效果」时全部退化——CSS 那边靠 @media 停，JS 这边靠 useMotionAllowed 直接落终值；
 * 3. 所有函数在非浏览器环境（构建期 / SSR）安全返回，不摸 window。
 *
 * 与设计稿 §5 / §4 的对应：useCountUp → 5.1，useFreshKeys → 5.2，useBarStagger → 5.5，
 * useMotionAllowed → 5.8 的总闸。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';

/**
 * 系统是否允许动画（prefers-reduced-motion）。
 * 返回 Ref<boolean>：false = 用户可以接受动画。
 */
export function useMotionAllowed() {
    const allowed = ref(true);
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        // 构建期 / 非浏览器：当作允许，反正不会真的渲染
        return allowed;
    }
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    allowed.value = query.matches !== true;
    const onChange = (event) => {
        allowed.value = event.matches !== true;
    };
    if (typeof query.addEventListener === 'function') {
        query.addEventListener('change', onChange);
        onBeforeUnmount(() => query.removeEventListener('change', onChange));
    } else if (typeof query.addListener === 'function') {
        // 老 Safari：只有 addListener
        query.addListener(onChange);
        onBeforeUnmount(() => query.removeListener(onChange));
    }
    return allowed;
}

/**
 * 数字滚动：目标值变化时在 duration 毫秒内插值到新值。
 *
 * 只改文本，不碰 DOM 属性（文本变化不触发动画帧）；视觉上的位移由调用方自己挂 transform。
 * 非有限值（null / NaN / 空）不滚动，原样显示「—」——不拿 0 冒充。
 *
 * @param {import('vue').Ref<number|null>} source 目标值
 * @param {{duration?: number, decimals?: number}} [options] 时长与小数位
 * @returns {{text: import('vue').Ref<string>, rolling: import('vue').Ref<boolean>}} 文本与是否正在滚动
 */
export function useCountUp(source, options = {}) {
    const duration = Number(options.duration) > 0 ? Number(options.duration) : 420;
    const decimals = Number.isFinite(options.decimals) ? Number(options.decimals) : 0;
    const allowed = useMotionAllowed();
    const text = ref('');
    const rolling = ref(false);
    /** 当前显示值（插值用，避免从 0 重来） */
    let current = 0;
    let frame = 0;
    let timer = 0;

    /** 数字 → 文本：固定小数位 + 千分位；非有限值回「—」 */
    function render(value) {
        if (!Number.isFinite(value)) {
            return '—';
        }
        if (decimals > 0) {
            return Number(value).toLocaleString('zh-CN', {
                minimumFractionDigits: decimals,
                maximumFractionDigits: decimals
            });
        }
        return Math.round(value).toLocaleString('zh-CN');
    }

    /** 立刻落终值（关动画 / 无值 / 首次渲染走这条） */
    function settle(target) {
        cancelAnimationFrame(frame);
        frame = 0;
        rolling.value = false;
        if (!Number.isFinite(target)) {
            current = 0;
            text.value = '—';
            return;
        }
        current = target;
        text.value = render(target);
    }

    /**
     * 滚动到目标值：rAF 插值，缓动用 easeOutCubic（先快后慢，读数落定感强）。
     */
    function rollTo(target) {
        cancelAnimationFrame(frame);
        const from = Number.isFinite(current) ? current : 0;
        const delta = target - from;
        if (!allowed.value || duration <= 0 || delta === 0) {
            settle(target);
            return;
        }
        rolling.value = true;
        const startedAt = performance.now();
        const step = (now) => {
            const progress = Math.min(1, (now - startedAt) / duration);
            const eased = 1 - Math.pow(1 - progress, 3);
            const value = from + delta * eased;
            text.value = render(value);
            if (progress < 1) {
                frame = requestAnimationFrame(step);
                return;
            }
            settle(target);
        };
        frame = requestAnimationFrame(step);
    }

    watch(
        () => source.value,
        (value) => {
            const target = Number(value);
            if (!Number.isFinite(target)) {
                settle(Number.NaN);
                return;
            }
            rollTo(target);
        },
        { immediate: true }
    );

    onBeforeUnmount(() => {
        cancelAnimationFrame(frame);
        clearTimeout(timer);
    });

    return { text, rolling };
}

/**
 * 「本帧新出现」的 key 集合：用来给新到的行挂一次性入场动画。
 *
 * 三条规矩（设计稿 5.2）：
 * 1. 首帧不标新——首屏几十条一起抖没有意义；
 * 2. 一帧新增超过 max 条时整批不标——多半是切页回来 / 首轮加载，不是「刚来了一条」；
 * 3. 只在列表头部判断，分页翻到第 2 页之后本来就没有新数据。
 *
 * @param {import('vue').Ref<Array>} list 列表
 * @param {(item:any)=>string} keyOf 取 key
 * @param {{max?: number}} [options] 一帧最多标几条
 * @returns {import('vue').Ref<Set<string>>} 需要挂入场动画的 key
 */
export function useFreshKeys(list, keyOf, options = {}) {
    const max = Number(options.max) > 0 ? Number(options.max) : 6;
    const fresh = ref(new Set());
    let known = null;

    watch(
        () => list.value,
        (rows) => {
            const keys = (Array.isArray(rows) ? rows : []).map((item) => String(keyOf(item)));
            if (known === null) {
                // 首帧：全部算旧，不抖
                known = new Set(keys);
                fresh.value = new Set();
                return;
            }
            const added = keys.filter((key) => !known.has(key));
            for (const key of keys) {
                known.add(key);
            }
            if (added.length === 0 || added.length > max) {
                fresh.value = new Set();
                return;
            }
            fresh.value = new Set(added);
        },
        { immediate: true }
    );

    return fresh;
}

/**
 * 分钟柱的升起序号：给每根柱补 --i，整组换了（key 集合变）才 generation++ 强制重放。
 *
 * 为什么不按数值变：每 15 秒刷新一次读数，若按数值重放，整排柱会一直抖。
 * 只有「分钟桶整体平移一轮」（约每分钟一次，key 是分钟时间戳）才重播。
 *
 * @param {import('vue').Ref<Array>} list 柱数据
 * @param {(item:any)=>string} keyOf 取 key
 * @returns {{bars: import('vue').Ref<Array>, generation: import('vue').Ref<number>}} 带 i 的柱与代数
 */
export function useBarStagger(list, keyOf) {
    const generation = ref(0);
    let signature = '';

    const bars = computed(() => {
        const rows = Array.isArray(list.value) ? list.value : [];
        const next = rows.map((item, index) => ({ item, index }));
        const nextSignature = rows.map((item) => String(keyOf(item))).join('|');
        if (signature && nextSignature !== signature) {
            // 在 computed 里改 ref 会警告，挪到微任务
            queueMicrotask(() => {
                generation.value += 1;
            });
        }
        signature = nextSignature;
        return next;
    });

    return { bars, generation };
}
