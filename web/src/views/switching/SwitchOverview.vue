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
    { id: 'sw-channel', no: 2, title: '渠道候选', sub: '10 关门禁：1–4、9–10 淘汰条目，5–8 淘汰整条渠道', exit: '有票的渠道 → 第 3 环' },
    { id: 'sw-sort', no: 3, title: '挑模型排序', sub: '渠道内挑代表模型，再跨渠道排主次', exit: '冠军渠道 + 代表模型 → 第 4 环' },
    { id: 'sw-account', no: 4, title: '定号换号', sub: '活跃号直连优先，换号是渠道内的最后手段', exit: '直连 / 激活直接转发 → 换号拿锁再上锁' },
    { id: 'sw-fail', no: 5, title: '失败重试', sub: '失败分级歇号 / 歇渠道，重试重新选路', exit: '成功回客户端 · 全失败 502' }
];

/** 跳环：改地址栏 hash，App.vue 的 hashchange 负责切页。 */
function go(id) {
    window.location.hash = `#${id}`;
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
            三条硬规矩：<b>换号是渠道内的最后手段</b>，同渠道两次换号至少隔 {{ fmtDuration(eff.lock * 1000) }}；失败重试会重新选路——5xx / 连不上 / 返回非 JSON
            整渠道退避，必然换渠道；429 / 401 / 未识别 403 / 400 只歇该号，不整条渠道退避；401 上游凭证失效本单换渠道重试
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
                <span class="sw-overview-exit">{{ card.exit }}</span>
                <span class="sw-overview-enter">进入 →</span>
            </button>
        </div>
    </SwitchShell>
</template>
