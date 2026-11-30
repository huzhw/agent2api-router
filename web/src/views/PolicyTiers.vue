<script setup>
import { computed, onMounted } from 'vue';
import { NInput, NInputNumber } from 'naive-ui';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { fmtClock } from '../api.js';

/**
 * 请求规格页：每次请求按「从小到大」挑第一条够用的规格。
 * 支持增删、上下移动、改名称、上下文窗口/最大输出与适用场景；保存写数据库。
 */
const { routing, loading, saving, error, savedAt, dirtyCount, source, db, refresh, reset, save } = useRoutingConfig({
    pick(current) {
        return { tiers: current.tiers ?? [] };
    },
    diff(current, original) {
        const left = current.tiers ?? [];
        const right = original.tiers ?? [];
        let count = Math.abs(left.length - right.length);
        const length = Math.min(left.length, right.length);
        for (let index = 0; index < length; index += 1) {
            if (JSON.stringify(left[index]) !== JSON.stringify(right[index])) {
                count += 1;
            }
        }
        return count;
    }
});

function fmtTokens(value) {
    const num = Number(value);
    if (!num) {
        return '—';
    }
    if (num >= 1000000) {
        return `${(num / 1000000).toFixed(2).replace(/\.?0+$/, '')}M`;
    }
    if (num >= 1000) {
        return `${Math.round(num / 1000)}K`;
    }
    return String(num);
}

const stats = computed(() => {
    const tiers = routing.value.tiers ?? [];
    const maxContext = Math.max(0, ...tiers.map(tier => Number(tier.context) || 0));
    const maxOutput = Math.max(0, ...tiers.map(tier => Number(tier.output) || 0));
    return [
        { label: '规格数量', value: tiers.length, hint: '至少留一条' },
        { label: '上下文窗口', value: fmtTokens(maxContext), hint: `${maxContext} token` },
        { label: '最大输出 Token', value: fmtTokens(maxOutput), hint: `${maxOutput} token` },
        { label: '配置来源', value: source.value === 'mysql' ? '数据库' : '本地文件', hint: db.value?.database ?? '—' }
    ];
});

/** 加一条规格：默认给 1M / 60K，页面里可以直接改。 */
function addTier() {
    if (!Array.isArray(routing.value.tiers)) {
        return;
    }
    const tiers = routing.value.tiers;
    tiers.push({
        id: `t${Date.now()}`,
        label: `第${tiers.length + 1}条规格`,
        context: 1000000,
        output: 60000,
        enter: ''
    });
}

function removeTier(index) {
    if (routing.value.tiers.length <= 1) {
        error.value = '至少要保留一条规格';
        return;
    }
    routing.value.tiers.splice(index, 1);
}

function moveTier(index, offset) {
    const tiers = routing.value.tiers;
    const target = index + offset;
    if (target < 0 || target >= tiers.length) {
        return;
    }
    const [tier] = tiers.splice(index, 1);
    tiers.splice(target, 0, tier);
}

/** 保存前先做前端校验，别把 0 或空规格发到后端。 */
async function doSave() {
    const tiers = routing.value.tiers ?? [];
    if (tiers.length === 0) {
        error.value = '至少要保留一条规格';
        return;
    }
    for (let index = 0; index < tiers.length; index += 1) {
        if (!(Number(tiers[index].context) > 0)) {
            error.value = `第 ${index + 1} 条规格的「上下文窗口」必须大于 0`;
            return;
        }
        if (!(Number(tiers[index].output) > 0)) {
            error.value = `第 ${index + 1} 条规格的「最大输出 Token」必须大于 0`;
            return;
        }
    }
    await save();
}

onMounted(refresh);
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    从上往下就是优先顺序；每次请求选第一条够用的规格
                </span>
                <div class="acct-toolbar-actions">
                    <span v-if="savedAt" class="refresh-note">已保存 · {{ fmtClock(savedAt) }}</span>
                    <span class="refresh-note">配置版本 {{ db?.revision ?? '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="refresh">刷新</button>
                    <button class="btn small" @click="addTier">加一条规格</button>
                </div>
            </div>

            <div v-if="source === 'file'" class="plan-notice danger">
                数据库不可用，当前使用本地文件配置；保存会失败，等数据库恢复后点「刷新」再改。
            </div>
            <div v-if="error" class="plan-notice danger">保存失败：{{ error }}</div>

            <div class="stat-grid stat-grid-4">
                <div v-for="item in stats" :key="item.label" class="stat-card">
                    <div class="stat-label">{{ item.label }}</div>
                    <div class="stat-value">{{ item.value }}</div>
                    <div class="stat-hint">{{ item.hint }}</div>
                </div>
            </div>

            <div class="acct-scroll">
                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">规</div>
                            <div>
                                <div class="channel-name">规格表</div>
                                <div class="channel-id">每条规格写清上下文窗口、最大输出 Token 和适用场景</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ (routing.tiers || []).length }} 条</span>
                        </div>
                    </div>
                    <table class="plan-table plan-cfg-table tier-table">
                        <colgroup>
                            <col class="c-tier-no" />
                            <col class="c-tlabel" />
                            <col class="c-ctx" />
                            <col class="c-out" />
                            <col class="c-enter" />
                            <col class="c-op" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>序号</th>
                                <th>名称</th>
                                <th>上下文窗口（token）</th>
                                <th>最大输出 Token</th>
                                <th>适用场景</th>
                                <th>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(tier, index) in routing.tiers" :key="tier.id || index">
                                <td>
                                    <span class="tier-badge">{{ index + 1 }}</span>
                                </td>
                                <td>
                                    <n-input v-model:value="tier.label" size="small" placeholder="名称" />
                                </td>
                                <td>
                                    <div class="tier-num">
                                        <n-input-number
                                            v-model:value="tier.context"
                                            size="small"
                                            :min="1"
                                            :step="10000"
                                            class="cfg-num"
                                        />
                                        <span class="tier-scale">= {{ fmtTokens(tier.context) }}</span>
                                    </div>
                                </td>
                                <td>
                                    <div class="tier-num">
                                        <n-input-number
                                            v-model:value="tier.output"
                                            size="small"
                                            :min="1"
                                            :step="1000"
                                            class="cfg-num"
                                        />
                                        <span class="tier-scale">= {{ fmtTokens(tier.output) }}</span>
                                    </div>
                                </td>
                                <td>
                                    <n-input v-model:value="tier.enter" size="small" placeholder="写清楚什么情况下用这条规格" />
                                </td>
                                <td>
                                    <div class="row-actions">
                                        <button class="btn small" :disabled="index === 0" title="上移一条" @click="moveTier(index, -1)">上移</button>
                                        <button class="btn small" :disabled="index === routing.tiers.length - 1" title="下移一条" @click="moveTier(index, 1)">下移</button>
                                        <button class="btn small danger-text" title="删除这条规格" @click="removeTier(index)">删除</button>
                                    </div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="save-bar">
                <div class="save-bar-text">
                    <span v-if="dirtyCount > 0" class="chip status warn"><i class="chip-dot"></i>未保存 {{ dirtyCount }} 处修改</span>
                    <span v-else class="muted-text">没有未保存的修改</span>
                </div>
                <div class="save-bar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="reset">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="doSave">
                        {{ saving ? '保存中…' : '保存' }}
                    </button>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">保存后立即生效 · 从上往下就是优先顺序</span>
                <span class="footer-note">改错了点「刷新」能拿回当前保存的值</span>
            </div>
        </section>
    </div>
</template>
