<script setup>
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';
import { fmtDuration } from '../../format.js';

/**
 * 换号规则 · 五环总览：三条硬规矩 + 五个阶段入口。
 * 拆分后保留这一页，老深链 #switching 仍落到这里；点卡片进各自阶段页。
 */
const { loading, updatedAt, refreshLocal, eff, overflowLine } = useSwitchRules();

/** 五张环卡：与五个阶段页一一对应，点整卡进入。 */
const cards = [
    { id: 'sw-demand', no: 1, title: '定需求', sub: '上下文、输出各算多少，落到哪条规格', exit: '算出规格 → 第 2 环' },
    { id: 'sw-channel', no: 2, title: '渠道候选', sub: '11 关门禁：1–4、9–11 淘汰条目，5–8 淘汰整条渠道', exit: '有票的渠道 → 第 3 环' },
    { id: 'sw-sort', no: 3, title: '挑模型排序', sub: '渠道内挑代表模型，再跨渠道排主次', exit: '冠军渠道 + 代表模型 → 第 4 环' },
    { id: 'sw-account', no: 4, title: '定号换号', sub: '活跃号直连优先，换号是渠道内的最后手段', exit: '直连 / 激活直接转发 → 换号拿锁再上锁' },
    { id: 'sw-fail', no: 5, title: '失败重试', sub: '失败分级歇号 / 歇渠道，重试重新选路', exit: '成功回客户端 · 全失败 502' }
];

/** 跳环：改地址栏 hash（带业务段），App.vue 的 hashchange 负责切页。 */
function go(id) {
    window.location.hash = `#route/${id}`;
}
</script>

<template>
    <SwitchShell
        :stage="0"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-notice info">
            三条硬规矩：<b>换号是渠道内的最后手段</b>，同渠道两次换号至少隔 {{ fmtDuration(eff.lock * 1000) }}（渠道每接一次请求都会续期：剩余不足
            {{ fmtDuration(eff.lockRefreshWithin * 1000) }}就补到 {{ fmtDuration(eff.lockRefreshTo * 1000) }}，一直有活干就一直不换号；零额度或限制器拦下导致的换号锁至少 1 小时）；失败重试会重新选路——5xx / 连不上 / 返回非 JSON
            整渠道退避，必然换渠道；429 / 401 / 未识别 403 只歇该号（失败后按失败类型加换号锁，额度耗尽类与纯客户端错误如 400 / 404 不加；429 额度耗尽也不加），不整条渠道退避；401 上游凭证失效本单换渠道重试
            （共享凭证同时排除条目），403 上游繁忙冷却该号并重试，403 特性限制只打工具标记并换渠道重试，
            403 区域限制不锁号只排除该条目并换渠道重试；
            没渠道可接时{{ overflowLine }}。
        </div>

        <div class="sw-overview-grid">
            <button
                v-for="card in cards"
                :key="card.id"
                type="button"
                class="sw-overview-card"
                @click="go(card.id)"
            >
                <span class="sw-overview-head">
                    <span class="sw-overview-no">{{ card.no }}</span>
                    <span class="sw-overview-title">{{ card.title }}</span>
                </span>
                <span class="sw-overview-sub">{{ card.sub }}</span>
                <span class="sw-overview-exit">
                    <span class="sw-overview-exit-label">出口</span>
                    {{ card.exit }}
                </span>
                <span class="sw-overview-enter">进入 →</span>
            </button>
        </div>
    </SwitchShell>
</template>

<style scoped>
/* ── 五环总览：说明条 + 阶段入口卡（白卡 / 细胶囊，只在本页生效）── */

.plan-notice.info {
    margin: 12px 14px;
    padding: 10px 14px;
    border: 1px solid #dbe4f5;
    border-left: 3px solid var(--brand);
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #f8faff 0%, #f2f6ff 100%);
    color: var(--text-soft);
    font-size: 12px;
    line-height: 1.7;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.plan-notice.info b {
    color: var(--text);
    font-weight: 600;
}

.sw-overview-grid {
    padding: 0 14px 14px;
    gap: 12px;
}

/* 阶段入口卡：白卡 + 顶部内高光 + 两层阴影，悬停轻微上浮 */
.sw-overview-card {
    gap: 7px;
    padding: 14px 16px;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
    transition:
        border-color 0.18s ease,
        box-shadow 0.18s ease,
        transform 0.18s ease;
}

.sw-overview-card:hover {
    border-color: #c7d2fe;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.95),
        0 2px 4px rgba(16, 24, 40, 0.05),
        0 20px 38px -26px rgba(30, 41, 89, 0.34);
    transform: translateY(-1px);
}

.sw-overview-head {
    gap: 9px;
}

/* 阶段序号：品牌软底 + 细靛边，比纯灰圆更醒目 */
.sw-overview-no {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: linear-gradient(180deg, #eef2ff 0%, #e3e9ff 100%);
    color: #4338ca;
    font-size: 11px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.sw-overview-title {
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

.sw-overview-sub {
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

.sw-overview-exit {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 2px;
    color: var(--text-soft);
    font-size: 11.5px;
}

.sw-overview-exit-label {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #f8fafd 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
}

.sw-overview-enter {
    margin-top: auto;
    padding-top: 6px;
    color: var(--brand);
    font-size: 11.5px;
    font-weight: 600;
}

@media (prefers-reduced-motion: reduce) {
    .sw-overview-card,
    .sw-overview-card:hover {
        transition: none;
        transform: none;
    }
}
</style>
