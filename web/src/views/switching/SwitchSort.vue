<script setup>
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';

/**
 * 换号规则 · 第 3 环「挑模型排序」：渠道内挑代表模型，再跨渠道排主次。
 * 胶囊串与明细表共用 sortStages 一份口径，改规则只改 composable。
 */
const { loading, updatedAt, refreshLocal, stageTitles, sortStages } = useSwitchRules();
</script>

<template>
    <SwitchShell
        :stage="3"
        lead="第 3 环 · 挑模型排序：两段排序，从主到次"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-sw-flow">
            <div class="plan-sw-card" :title="stageTitles.stage3">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title">挑模型与选渠道：两段排序，从主到次</div>
                        <div class="plan-sw-sub">胶囊串是速览，悬停看每个键的完整口径；下面两张明细表写清「查什么、平了再看谁」</div>
                    </div>
                </div>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">冠军渠道 + 代表模型 → 进第 4 环定号</span>
                </div>
                <div v-for="stage in sortStages" :key="stage.key" class="plan-sw-subcard">
                    <div class="plan-sw-cap tight">{{ stage.label }}：{{ stage.lead }}</div>
                    <div class="sw-chain">
                        <template v-for="(row, idx) in stage.rows" :key="stage.key + row.k">
                            <span class="sw-pill" :class="{ primary: idx === 0, warn: row.warn }" :title="row.d">{{ row.pill }}</span>
                            <span v-if="idx < stage.rows.length - 1" class="sw-arrow">→</span>
                        </template>
                    </div>
                    <div class="plan-sw-more">
                    <table class="plan-table plan-switch-table">
                        <colgroup>
                            <col class="c-key" />
                            <col class="c-desc" />
                            <col class="c-next" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>键（从主到次）</th>
                                <th>查什么</th>
                                <th>平了再看谁</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(row, idx) in stage.rows" :key="row.k" :class="{ 'row-warn': row.warn }">
                                <td>{{ idx + 1 }}. {{ row.k }}</td>
                                <td>{{ row.d }}</td>
                                <td>{{ stage.rows[idx + 1]?.k ?? '—' }}</td>
                            </tr>
                        </tbody>
                    </table>
                    </div>
                    <div v-if="stage.special" class="plan-sw-sub">
                        <span class="sw-chip warn">特例</span>
                        {{ stage.special }}
                    </div>
                    <div v-if="stage.key === 'inner'" class="plan-sw-sub">
                        -1017 与普通版默认是两个条目；配了归类映射就按映射合并 / 拆开，不再固定 ·
                        换号档在跨渠道里也只排第 4 位，同分内才起作用
                    </div>
                </div>
            </div>
        </div>
    </SwitchShell>
</template>
