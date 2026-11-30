/**
 * 渠道配色：由 provider id 哈希出一个稳定色相。
 *
 * 同一个渠道在账号、模型目录、模型规格、总览等所有页面都是同一种底色；
 * 筛选、排序、翻页都不改变（不按列表下标取色，否则同一渠道各页会变色）。
 *
 * 这里只输出色相，浅色值的饱和度 / 亮度由 styles.css 统一计算，
 * 想整体调深调浅只改 CSS 一处，不用回来改代码。
 */

/** 固定分区（服务设置、调度参数等）没有渠道，沿用原来的中性靛蓝。 */
export const NEUTRAL_HUE = 232;

/**
 * 渠道 id → 色相（0–359）。
 *
 * 先按字符哈希出一个种子，再乘黄金角 137.508° 铺到色环上：
 * 相似 id（如 autoclaw-1 / autoclaw-2）不会挤在相邻色相里。
 */
export function providerHue(provider) {
    const text = String(provider || '');
    if (!text) {
        return NEUTRAL_HUE;
    }
    let seed = 0;
    for (let index = 0; index < text.length; index += 1) {
        seed = (seed * 31 + text.charCodeAt(index)) % 360;
    }
    return Math.round((seed * 137.508) % 360);
}

/**
 * 绑定到元素上的内联样式：只写一个 CSS 变量 --ch-h，供 styles.css 取用。
 * 用法：<section class="channel-section channel-tinted" :style="providerTint(id)">
 */
export function providerTint(provider) {
    return { '--ch-h': String(providerHue(provider)) };
}
