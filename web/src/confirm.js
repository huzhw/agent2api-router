/**
 * 全站统一二次确认：唯一入口 + 唯一弹窗实例
 *
 * 干什么：页面里凡是「点了就写网关 / 删东西 / 丢草稿 / 改选路」的按钮，都先过这里问一句。
 * 用法（调用方只需一行）：
 *   import { askConfirm } from '../confirm.js';
 *   if (!(await askConfirm({ title: '移出这个模型？', text: '…', okText: '移出', tone: 'danger' }))) return;
 *   // 用户点了确认才往下走；点「取消」/Esc/点遮罩都算取消，直接 return，什么都不做
 *
 * 红线：
 *   · 只有这一个弹窗实例（App.vue 挂一次），页面里禁止再自建确认弹窗，也禁止再用 window.confirm；
 *   · 本模块只管「问」，不碰任何业务接口 —— 真正干活的是调用方；
 *   · 弹窗在页面正中（遮罩 flex 居中），不允许改成贴边或跟随按钮的气泡。
 *   · 大屏（screen.js 那个独立入口）不挂本组件：大屏没有写操作按钮，挂了也是死代码。
 */
import { reactive } from 'vue';

/** 弹窗状态：唯一实例，App.vue 里的 ConfirmDialog 直接读它渲染 */
export const confirmState = reactive({
    open: false,
    title: '',
    text: '',
    points: [],
    hint: '',
    okText: '确定',
    cancelText: '取消',
    /** 'primary' = 执行类（品牌主色实底）；'danger' = 删除/覆盖/不可撤销类（红实底） */
    tone: 'primary'
});

/** 当前这次确认的 Promise 收尾函数；null = 没有在等结果的调用方 */
let resolveFn = null;

/**
 * 弹一次确认。
 * @param {object} opts
 * @param {string} opts.title      标题（一句话，带问号最好）
 * @param {string} [opts.text]     正文：说清「点了会发生什么」，用户视角的话
 * @param {string[]} [opts.points] 要点清单：后果多于一条时逐条列，比一大段更好读
 * @param {string} [opts.hint]     灰字补充（不影响判断的细节，如「写前会自动备份」）
 * @param {string} [opts.okText]   确认键文案：动词式，别写「确定」（如「移出」「立即执行」）
 * @param {string} [opts.cancelText] 取消键文案，默认「取消」
 * @param {'primary'|'danger'} [opts.tone] 确认键配色
 * @returns {Promise<boolean>} 用户是否确认
 */
export function askConfirm(opts = {}) {
    // 上一次还没关就又被叫起来：先把上一次按「取消」结掉，绝不让调用方 await 悬空
    if (resolveFn) {
        const stale = resolveFn;
        resolveFn = null;
        stale(false);
    }

    confirmState.open = true;
    confirmState.title = opts.title || '确认操作？';
    confirmState.text = opts.text || '';
    confirmState.points = Array.isArray(opts.points) ? opts.points.filter(Boolean) : [];
    confirmState.hint = opts.hint || '';
    confirmState.okText = opts.okText || '确定';
    confirmState.cancelText = opts.cancelText || '取消';
    // 只认 danger / primary 两个值：写错的一律按 primary 走，不静默变成没有配色
    if (opts.tone === 'danger') {
        confirmState.tone = 'danger';
    } else {
        confirmState.tone = 'primary';
    }

    return new Promise((resolve) => {
        resolveFn = resolve;
    });
}

/** 点确认：关窗并把 true 交给调用方（内部用，页面不要直接调） */
export function acceptConfirm() {
    if (!resolveFn) {
        return;
    }
    const fn = resolveFn;
    resolveFn = null;
    confirmState.open = false;
    fn(true);
}

/** 点取消 / Esc / 点遮罩：关窗并把 false 交给调用方（内部用，页面不要直接调） */
export function cancelConfirm() {
    if (!resolveFn) {
        return;
    }
    const fn = resolveFn;
    resolveFn = null;
    confirmState.open = false;
    fn(false);
}
