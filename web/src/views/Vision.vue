<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import ProviderLogo from '../components/ProviderLogo.vue';
import ModelName from '../components/ModelName.vue';
import ChannelRail from '../components/ChannelRail.vue';
import { fetchConfig, fetchVision, saveConfig } from '../api.js';
import { fmtClock, fmtDuration, fmtTokens } from '../format.js';
import { ensureChannelMeta, providerLabel, providerRank } from '../composables/useChannelMeta.js';
import { providerTint } from '../providerTint.js';
import { ensureIcons } from '../icons.js';

/**
 * 能力核对（只读聚合 + 人工列可编辑）：
 * 每个「渠道 × 模型」一行，视觉 / 上下文 / 工具各三列：
 *   默认 = 网关目录（supportsImages / maxInputTokens / supportsToolCall，可能是假的）
 *   自动 = 运行时学习（novis 图片屏蔽 / ctxcap 上下文上限 / feat 账号工具标记按渠道聚合）
 *   人工 = 本页填写（视觉 / 工具按渠道三态，上下文按渠道 × 模型填 token），保存走 routingStore。
 * 生效优先级：自动（真实失败）> 人工 > 默认。
 * 默认 60 秒刷新自动列；配置只在进页与保存后重读，避免把未保存的人工编辑冲掉。
 */
const REFRESH_MS = 60000;

const entries = ref([]);
const config = ref({ visionBlockSec: 3600 });
const revision = ref(null);
const updatedAt = ref(0);
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const savedAt = ref(0);
const keyword = ref('');
/** 只看受限：视觉被挡 / 上下文有上限 / 工具不可用（人工或自动） */
const onlyLimited = ref(false);
/** 每秒跳一次的时钟：运行时屏蔽/上限倒计时用 */
const nowTick = ref(Date.now());

/** 人工标注的本地编辑态：vision / tool = provider → 'on'|'off'|''；context = provider|model → 数字字符串 */
const visionManual = ref({});
const toolManual = ref({});
const contextManual = ref({});
const originalVision = ref({});
const originalTool = ref({});
const originalContext = ref({});
let timer = null;
let tickTimer = null;

/** 把配置里的名单/上限灌进编辑态（同时留一份原始快照做脏检查）。 */
function applyConfig(routing = {}) {
    const enabled = new Set(Array.isArray(routing.visionEnabledProviders) ? routing.visionEnabledProviders : []);
    const disabled = new Set(Array.isArray(routing.visionDisabledProviders) ? routing.visionDisabledProviders : []);
    const vision = {};
    for (const provider of new Set([...enabled, ...disabled])) {
        vision[provider] = enabled.has(provider) ? 'on' : 'off';
    }
    const toolEnabled = new Set(Array.isArray(routing.toolEnabledProviders) ? routing.toolEnabledProviders : []);
    const toolDisabled = new Set(Array.isArray(routing.toolDisabledProviders) ? routing.toolDisabledProviders : []);
    const tool = {};
    for (const provider of new Set([...toolEnabled, ...toolDisabled])) {
        tool[provider] = toolEnabled.has(provider) ? 'on' : 'off';
    }
    const context = {};
    for (const [key, value] of Object.entries(routing.contextLimits ?? {})) {
        context[key] = String(value);
    }
    visionManual.value = vision;
    originalVision.value = JSON.parse(JSON.stringify(vision));
    toolManual.value = tool;
    originalTool.value = JSON.parse(JSON.stringify(tool));
    contextManual.value = context;
    originalContext.value = JSON.parse(JSON.stringify(context));
}

async function pull(reloadConfig = false) {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchVision();
        entries.value = Array.isArray(payload.entries) ? payload.entries : [];
        config.value = { ...config.value, ...(payload.config ?? {}) };
        if (reloadConfig) {
            const cfg = await fetchConfig();
            applyConfig(cfg?.routing ?? {});
            revision.value = cfg?.db?.revision ?? null;
        }
        updatedAt.value = Date.now();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    pull(true);
    ensureIcons().catch(() => {
        // 图标读不到就用渠道名文字
    });
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    timer = setInterval(() => pull(false), REFRESH_MS);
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

/** 所有出现过的渠道（配置 ∪ 列表） */
const allProviders = computed(() => {
    const set = new Set(Object.keys(originalVision.value));
    for (const row of entries.value) {
        set.add(row.provider);
    }
    return [...set];
});

/** 脏项：人工列与原始快照不一致的数量。 */
const dirtyCount = computed(() => {
    let count = 0;
    for (const provider of allProviders.value) {
        if ((visionManual.value[provider] ?? '') !== (originalVision.value[provider] ?? '')) {
            count += 1;
        }
        if ((toolManual.value[provider] ?? '') !== (originalTool.value[provider] ?? '')) {
            count += 1;
        }
    }
    const keys = new Set([...Object.keys(originalContext.value), ...Object.keys(contextManual.value)]);
    for (const key of keys) {
        if (String(contextManual.value[key] ?? '').trim() !== String(originalContext.value[key] ?? '').trim()) {
            count += 1;
        }
    }
    return count;
});

/** 视觉选择项：跟随目录 / 强制有 / 强制无。 */
const visionOptions = [
    { label: '跟随目录', value: '' },
    { label: '有视觉', value: 'on' },
    { label: '无视觉', value: 'off' }
];

/** 工具选择项：跟随目录 / 强制支持 / 强制不支持。 */
const toolOptions = [
    { label: '跟随目录', value: '' },
    { label: '支持工具', value: 'on' },
    { label: '不支持', value: 'off' }
];

/** 计数：总数 / 视觉受限 / 上下文受限 / 工具受限 / 人工标注渠道数。 */
const counts = computed(() => {
    const list = entries.value;
    return {
        total: list.length,
        visionLimited: list.filter(row => !row.vision?.effective).length,
        contextLimited: list.filter(row => row.context?.auto || Number(row.context?.manualTokens) > 0).length,
        toolLimited: list.filter(row => row.tool?.effective === false).length,
        manual: allProviders.value.filter(provider => visionManual.value[provider]).length
    };
});

/** 展示顺序：渠道顺位 → 模型名；支持只看受限与关键词筛选。 */
const shownEntries = computed(() => {
    const text = keyword.value.trim().toLowerCase();
    return entries.value
        .filter(row => {
            if (!onlyLimited.value) {
                return true;
            }
            const visionLimited = !row.vision?.effective;
            const contextLimited = Boolean(row.context?.auto) || Number(row.context?.manualTokens) > 0;
            const toolLimited = row.tool?.effective === false;
            return visionLimited || contextLimited || toolLimited;
        })
        .filter(row => {
            if (!text) {
                return true;
            }
            return `${row.provider} ${row.model}`.toLowerCase().includes(text);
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

/** 运行时屏蔽/上限的剩余时长文案。 */
function remainingText(node) {
    if (!node?.until) {
        return '—';
    }
    const ms = node.until - nowTick.value;
    if (ms <= 0) {
        return '即将解除';
    }
    return fmtDuration(ms);
}

/** 按渠道分组：一渠道一张染色卡（照能力档位页），组内模型沿用 shownEntries 的顺序。 */
const groups = computed(() => {
    const map = new Map();
    for (const row of shownEntries.value) {
        if (!map.has(row.provider)) {
            map.set(row.provider, {
                id: row.provider,
                label: providerLabel(row.provider),
                rows: []
            });
        }
        map.get(row.provider).rows.push(row);
    }
    return [...map.values()];
});

/** 渠道卡折叠状态：默认全展开。 */
const collapsed = ref({});

/**
 * 左侧渠道导航：跟着筛选后的分组走，每条带该渠道的条目数。
 */
const railItems = computed(() => (
    groups.value.map(group => ({
        id: group.id,
        label: group.label,
        count: group.rows.length
    }))
));

/** 折叠 / 展开一张渠道卡。 */
function toggleProvider(provider) {
    collapsed.value = { ...collapsed.value, [provider]: !collapsed.value[provider] };
}

/** 视觉人工选择：同一渠道所有行共用一份标注。 */
function setVision(provider, value) {
    visionManual.value[provider] = value;
}

/** 工具人工选择：同一渠道所有行共用一份标注。 */
function setTool(provider, value) {
    toolManual.value[provider] = value;
}

/** 上下文人工上限：按渠道 × 模型存数字字符串，空 = 跟随目录。 */
function setContext(row, value) {
    contextManual.value[`${row.provider}|${row.model}`] = value;
}

/** 还原未保存的人工改动。 */
function resetEdits() {
    visionManual.value = JSON.parse(JSON.stringify(originalVision.value));
    toolManual.value = JSON.parse(JSON.stringify(originalTool.value));
    contextManual.value = JSON.parse(JSON.stringify(originalContext.value));
    error.value = '';
}

/** 保存人工列：视觉名单 + 工具名单 + 上下文上限，走 routingStore（全量合并 + 版本锁）。 */
async function save() {
    saving.value = true;
    error.value = '';
    try {
        const enabled = [];
        const disabled = [];
        for (const [provider, value] of Object.entries(visionManual.value)) {
            if (value === 'on') {
                enabled.push(provider);
            } else if (value === 'off') {
                disabled.push(provider);
            }
        }
        const toolEnabled = [];
        const toolDisabled = [];
        for (const [provider, value] of Object.entries(toolManual.value)) {
            if (value === 'on') {
                toolEnabled.push(provider);
            } else if (value === 'off') {
                toolDisabled.push(provider);
            }
        }
        const limits = {};
        for (const [key, raw] of Object.entries(contextManual.value)) {
            const text = String(raw ?? '').trim();
            if (!text) {
                continue;
            }
            const value = Number(text);
            if (!Number.isFinite(value) || value <= 0) {
                throw new Error(`上下文上限「${key}」必须是正整数 token（留空 = 跟随目录）`);
            }
            limits[key] = Math.round(value);
        }
        // 版本号没拿到（首次 fetchConfig 失败）就不保存：
        // null 会跳过版本比对，整份覆盖别人的修改且无 409。宁可让用户先点「刷新配置」。
        if (revision.value === null || revision.value === undefined) {
            throw new Error('配置版本号还没读到，先点「刷新配置」再保存');
        }
        const payload = await saveConfig({
            visionEnabledProviders: enabled,
            visionDisabledProviders: disabled,
            toolEnabledProviders: toolEnabled,
            toolDisabledProviders: toolDisabled,
            contextLimits: limits
        }, revision.value);
        applyConfig(payload?.routing ?? {});
        revision.value = payload?.db?.revision ?? revision.value;
        await pull(false);
        savedAt.value = Date.now();
    } catch (e) {
        if (e.status === 409) {
            error.value = '别处已经改过配置，点「刷新配置」拿最新值再改';
        } else {
            error.value = e.message || String(e);
        }
    } finally {
        saving.value = false;
    }
}

/** 重读配置（放弃未保存编辑）。 */
async function reloadConfig() {
    await pull(true);
    savedAt.value = 0;
}
</script>

<template>
    <div class="account-page page-with-rail">
        <ChannelRail :items="railItems" />
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    默认 = 网关目录（可能是假的）· 自动 = 运行时学习 · 人工 = 你填（视觉 / 工具按渠道三态，上下文按渠道 × 模型填 token，留空跟随目录）· 生效顺序：自动 &gt; 人工 &gt; 默认
                </span>
                <div class="acct-toolbar-actions">
                    <NInput
                        v-model:value="keyword"
                        size="small"
                        placeholder="搜渠道 / 模型"
                        clearable
                        style="width: 200px"
                    />
                    <span class="refresh-note">每 60 秒刷新自动列 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull(false)">刷新</button>
                    <button class="btn small" :disabled="loading" @click="reloadConfig">刷新配置</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">{{ error }}</div>

            <div class="locks-filter">
                <button
                    class="locks-chip"
                    :class="{ active: !onlyLimited }"
                    @click="onlyLimited = false"
                >全部 {{ counts.total }}</button>
                <button
                    class="locks-chip tone-warn"
                    :class="{ active: onlyLimited }"
                    @click="onlyLimited = true"
                >只看受限 {{ counts.visionLimited + counts.contextLimited + counts.toolLimited }}</button>
                <span class="chip muted">视觉受限 {{ counts.visionLimited }}</span>
                <span class="chip muted">上下文受限 {{ counts.contextLimited }}</span>
                <span class="chip muted">工具受限 {{ counts.toolLimited }}</span>
                <span class="chip muted">人工标注渠道 {{ counts.manual }}</span>
            </div>

            <div v-if="groups.length === 0" class="locks-empty">
                {{ entries.length === 0 ? '还没有池成员数据（等模型目录与池组同步完再刷新）' : '没有符合筛选条件的条目' }}
            </div>

            <div v-else class="acct-scroll">
                <section
                    v-for="group in groups"
                    :key="group.id"
                    class="channel-section channel-tinted"
                    :data-channel-id="group.id"
                    :style="providerTint(group.id)"
                >
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <ProviderLogo :provider="group.id" :label="group.label" :size="24" :radius="6" />
                            <div>
                                <div class="channel-name">{{ group.label }}</div>
                                <div class="channel-id">{{ group.id }}</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ group.rows.length }} 条</span>
                            <button class="btn small" @click="toggleProvider(group.id)">
                                {{ collapsed[group.id] ? '展开' : '折叠' }}
                            </button>
                        </div>
                    </div>

                    <table v-if="!collapsed[group.id]" class="plan-table locks-table">
                        <!-- 固定列合计 1167px：挂左栏（184）+ 二级导航后卡片内容宽 1298，给模型列（auto）留 131px，
                             放得下「模型名 + id」两行；再窄就只剩一个字母了。
                             结论列三项（视觉 / 上下文上限 / 工具）排一行，要 285px；
                             两个「人工」列装选择器，要 124px 才放得下「跟随目录」+ 箭头；
                             宽度从三列 150/150/140 的「自动」读数让出（当前都显示「—」，将来装长文案会自动省略）。 -->
                        <colgroup>
                            <col />
                            <col style="width: 86px" />
                            <col style="width: 92px" />
                            <col style="width: 124px" />
                            <col style="width: 86px" />
                            <col style="width: 92px" />
                            <col style="width: 100px" />
                            <col style="width: 86px" />
                            <col style="width: 92px" />
                            <col style="width: 124px" />
                            <col style="width: 285px" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>模型</th>
                                <th>视觉·默认</th>
                                <th>视觉·自动</th>
                                <th>视觉·人工</th>
                                <th>上下文·默认</th>
                                <th>上下文·自动</th>
                                <th>上下文·人工（token）</th>
                                <th>工具·默认</th>
                                <th>工具·自动</th>
                                <th>工具·人工</th>
                                <th>结论</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in group.rows" :key="`${row.provider}-${row.model}`">
                                <td><ModelName :provider="row.provider" :model="row.model" /></td>
                                <td>
                                    <span class="chip" :class="row.vision?.default ? 'ok' : 'danger'">
                                        {{ row.vision?.default ? '有视觉' : '无视觉' }}
                                    </span>
                                </td>
                                <td>
                                    <template v-if="row.vision?.auto">
                                        <span class="chip warn">{{ row.vision.auto.providerWide ? '整条渠道' : '该模型' }}</span>
                                        <span class="muted-text"> · 剩 {{ remainingText(row.vision.auto) }}</span>
                                        <div class="muted-text" :title="row.vision.auto.reason">{{ row.vision.auto.reason || '—' }}</div>
                                    </template>
                                    <span v-else class="muted-text">—</span>
                                </td>
                                <td>
                                    <NSelect
                                        size="small"
                                        :value="visionManual[row.provider] ?? ''"
                                        :options="visionOptions"
                                        @update:value="value => setVision(row.provider, value)"
                                    />
                                </td>
                                <td class="mono">{{ fmtTokens(row.context?.defaultTokens) }}</td>
                                <td>
                                    <template v-if="row.context?.auto">
                                        <span class="chip warn">≈{{ fmtTokens(row.context.auto.tokens) }}</span>
                                        <span class="muted-text"> · 剩 {{ remainingText(row.context.auto) }}</span>
                                        <div class="muted-text" :title="row.context.auto.reason">{{ row.context.auto.reason || '—' }}</div>
                                    </template>
                                    <span v-else class="muted-text">—</span>
                                </td>
                                <td>
                                    <NInput
                                        size="small"
                                        :value="contextManual[`${row.provider}|${row.model}`] ?? ''"
                                        placeholder="跟随目录"
                                        @update:value="value => setContext(row, value)"
                                    />
                                </td>
                                <td>
                                    <span class="chip" :class="row.tool?.default ? 'ok' : 'danger'">
                                        {{ row.tool?.default ? '支持工具' : '不支持' }}
                                    </span>
                                </td>
                                <td>
                                    <template v-if="row.tool?.auto">
                                        <span class="chip warn">{{ row.tool.auto.count }} 个号</span>
                                        <span class="muted-text"> · 剩 {{ remainingText(row.tool.auto) }}</span>
                                        <div class="muted-text" :title="row.tool.auto.reason">{{ row.tool.auto.reason || '—' }}</div>
                                    </template>
                                    <span v-else class="muted-text">—</span>
                                </td>
                                <td>
                                    <NSelect
                                        size="small"
                                        :value="toolManual[row.provider] ?? ''"
                                        :options="toolOptions"
                                        @update:value="value => setTool(row.provider, value)"
                                    />
                                </td>
                                <td>
                                    <div class="conclusion-line">
                                        <span class="chip" :class="row.vision?.effective ? 'ok' : 'danger'">
                                            视觉 {{ row.vision?.effective ? '可接图' : '跳过' }}
                                        </span>
                                        <span class="muted-text">
                                            上下文上限 {{ fmtTokens(row.context?.effectiveTokens) }}
                                        </span>
                                        <span class="chip" :class="row.tool?.effective ? 'ok' : 'danger'">
                                            工具 {{ row.tool?.effective ? '可接' : '跳过' }}
                                        </span>
                                    </div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="save-bar">
                <div class="save-bar-text">
                    <span v-if="savedAt">已保存 · {{ fmtClock(savedAt) }}</span>
                    <span v-else-if="dirtyCount > 0">{{ dirtyCount }} 项未保存</span>
                    <span v-else class="muted-text">人工列没有改动</span>
                </div>
                <div class="save-bar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="resetEdits">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="save">
                        {{ saving ? '保存中…' : '保存人工列' }}
                    </button>
                </div>
            </div>
        </section>
    </div>
</template>
