<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import { fetchVision } from '../api.js';
import { fmtClock, fmtDuration } from '../format.js';
import { ensureChannelMeta, providerLabel, providerRank } from '../composables/useChannelMeta.js';
import { ensureIcons } from '../icons.js';

/**
 * 无视觉名单（只读）：
 * 列出池内全部「渠道 × 模型」的视觉能力来源 —— 网关目录标记 / 人工名单 / 运行时图片屏蔽，
 * 以及最终生效结论（带图请求只会走生效的条目）。
 * 数据来自 GET /api/router/vision；60 秒自动刷新，屏蔽倒计时按秒自走。
 * 页面不提供任何增删改：运行时屏蔽到期自动解除，人工名单由后端配置维护。
 */
const REFRESH_MS = 60000;

const entries = ref([]);
const config = ref({ visionBlockSec: 3600, visionDisabledProviders: [] });
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
const keyword = ref('');
/** 只看无视觉：过滤掉「生效 = 可接图」的条目 */
const onlyBlind = ref(false);
/** 每秒跳一次的时钟：运行时屏蔽倒计时用，只驱动显示 */
const nowTick = ref(Date.now());
let timer = null;
let tickTimer = null;

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchVision();
        entries.value = Array.isArray(payload.entries) ? payload.entries : [];
        config.value = payload.config ?? { visionBlockSec: 3600, visionDisabledProviders: [] };
        updatedAt.value = Date.now();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    pull();
    ensureIcons().catch(() => {
        // 图标读不到就用渠道名文字
    });
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    timer = setInterval(pull, REFRESH_MS);
    tickTimer = setInterval(() => {
        nowTick.value = Date.now();
    }, 1000);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
    if (tickTimer) {
        clearInterval(tickTimer);
    }
});

/** 计数：总数 / 生效无视觉 / 目录无视觉 / 人工名单 / 运行时屏蔽。 */
const counts = computed(() => {
    const list = entries.value;
    return {
        total: list.length,
        blind: list.filter(item => !item.effective).length,
        catalog: list.filter(item => !item.catalogImages).length,
        manual: list.filter(item => item.manual).length,
        runtime: list.filter(item => item.runtime).length
    };
});

/** 展示顺序：与渠道页同口径（渠道顺位），同渠道按模型名。 */
const shownEntries = computed(() => {
    const text = keyword.value.trim().toLowerCase();
    return entries.value
        .filter(item => !onlyBlind.value || !item.effective)
        .filter(item => {
            if (!text) {
                return true;
            }
            return `${item.provider} ${item.model}`.toLowerCase().includes(text);
        })
        .sort((left, right) => {
            const rankDiff = providerRank(left.provider) - providerRank(right.provider);
            if (rankDiff !== 0) {
                return rankDiff;
            }
            if (left.model !== right.model) {
                return left.model < right.model ? -1 : 1;
            }
            return 0;
        });
});

/** 运行时屏蔽剩余时长文案。 */
function remainingText(item) {
    if (!item.runtime?.until) {
        return '—';
    }
    const ms = item.runtime.until - nowTick.value;
    if (ms <= 0) {
        return '即将解除';
    }
    return fmtDuration(ms);
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    带图请求只会走「生效 = 可接图」的条目；运行时屏蔽到期自动解除，人工名单由后端配置维护（本页只读）
                </span>
                <div class="acct-toolbar-actions">
                    <NInput
                        v-model:value="keyword"
                        size="small"
                        placeholder="搜渠道 / 模型"
                        clearable
                        style="width: 200px"
                    />
                    <span class="refresh-note">每 60 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}</div>

            <!-- 筛选与计数：目录 / 人工 / 运行时三个来源分别可数 -->
            <div class="locks-filter">
                <button
                    class="locks-chip"
                    :class="{ active: !onlyBlind }"
                    @click="onlyBlind = false"
                >全部 {{ counts.total }}</button>
                <button
                    class="locks-chip tone-warn"
                    :class="{ active: onlyBlind }"
                    @click="onlyBlind = true"
                >只看无视觉 {{ counts.blind }}</button>
                <span class="chip muted" title="网关目录 supports_images = false 的条目">目录标记 {{ counts.catalog }}</span>
                <span class="chip muted" title="后端配置 visionDisabledProviders 里的渠道">人工名单 {{ counts.manual }}</span>
                <span class="chip muted" title="图片失败学习后临时屏蔽的条目">运行时屏蔽 {{ counts.runtime }}</span>
            </div>

            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">视觉</div>
                        <div>
                            <div class="channel-name">渠道 × 模型的视觉能力</div>
                            <div class="channel-id">屏蔽时长 {{ Math.round(config.visionBlockSec / 60) }} 分钟 · 人工名单 {{ config.visionDisabledProviders.length }} 个渠道</div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status info"><i class="chip-dot"></i>{{ shownEntries.length }} 条</span>
                    </div>
                </div>

                <div v-if="shownEntries.length === 0" class="locks-empty">
                    {{ entries.length === 0 ? '还没有池成员数据（等模型目录与池组同步完再刷新）' : '没有符合筛选条件的条目' }}
                </div>

                <table v-else class="plan-table locks-table">
                    <colgroup>
                        <col style="width: 210px" />
                        <col />
                        <col style="width: 110px" />
                        <col style="width: 100px" />
                        <col style="width: 240px" />
                        <col style="width: 110px" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>渠道</th>
                            <th>模型</th>
                            <th>目录标记</th>
                            <th>人工名单</th>
                            <th>运行时屏蔽</th>
                            <th>生效结论</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="item in shownEntries" :key="`${item.provider}-${item.model}`">
                            <td>
                                <div class="plan-ch">
                                    <ProviderLogo :provider="item.provider" :label="providerLabel(item.provider)" :size="20" :radius="5" />
                                    <div class="rk-ch-text">
                                        <span class="account-name" :title="providerLabel(item.provider)">{{ providerLabel(item.provider) }}</span>
                                        <span class="account-sub" :title="item.provider">{{ item.provider }}</span>
                                    </div>
                                </div>
                            </td>
                            <td class="mono" :title="item.model">{{ item.model }}</td>
                            <td>
                                <span class="chip" :class="item.catalogImages ? 'ok' : 'danger'">
                                    {{ item.catalogImages ? '有视觉' : '无视觉' }}
                                </span>
                            </td>
                            <td>
                                <span v-if="item.manual" class="chip danger">在名单</span>
                                <span v-else class="muted-text">—</span>
                            </td>
                            <td>
                                <template v-if="item.runtime">
                                    <span class="chip warn">{{ item.runtime.providerWide ? '整条渠道' : '该模型' }}</span>
                                    <span class="muted-text"> · 剩 {{ remainingText(item) }}</span>
                                    <div class="muted-text" :title="item.runtime.reason">{{ item.runtime.reason || '—' }}</div>
                                </template>
                                <span v-else class="muted-text">—</span>
                            </td>
                            <td>
                                <span class="chip" :class="item.effective ? 'ok' : 'danger'">
                                    {{ item.effective ? '可接图' : '跳过' }}
                                </span>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </section>
        </section>
    </div>
</template>
