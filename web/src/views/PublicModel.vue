<script setup>
import { onMounted, ref } from 'vue';
import { NInput, NInputNumber, NSwitch } from 'naive-ui';
import { useRoutingConfig } from '../composables/useRoutingConfig.js';
import { askConfirm } from '../confirm.js';
import { fetchPublicModel, fetchPublicModels } from '../api.js';
import { fmtClock, fmtTokens } from '../format.js';

/**
 * 对外模型页：客户端拉 GET /v1/models 看到的那一条统一代理模型。
 *
 * 名字两档：左边自定义（填了就用填的），右边自动生成 —— 服务端按池成员现算
 * （server/src/publicModelIdentity.js），池里有哪些模型名字就长什么样，
 * 模型升级换代不用改任何配置。两边都空时最后兜底通用名 A2A-pool。
 * 另外可改对外规格（最大上下文 / 最大输出）与「旗舰也拼上」开关。
 * 这两个规格不只是广告：选路也按它们封顶本轮上下文 / 输出需求，模型档位不会超过规格能覆盖的档。
 *
 * 右卡下半部分是实时预览：直接请求 /v1/models，把客户端此刻真正收到的那一条原样展示，
 * 保存后点「刷新」即见，不用去猜配置有没有生效。
 */

/** 本页负责的键：与后端 DEFAULTS.routing 同名，保存走 /api/router/config 的 patch 合并。 */
const FIELDS = [
    {
        key: 'publicModelId',
        label: '对外模型 id',
        type: 'text',
        hint: '客户端调用时填的 model 名。留空 = 按池成员自动拼（看右边）；填了就用填的。旧名字的调用照样能跑（服务端不校验 model）'
    },
    {
        key: 'publicModelName',
        label: '显示名',
        type: 'text',
        hint: '客户端模型列表里展示的名字。留空 = 自动用拼出来的版本名，再兜底池条目名 / id'
    },
    {
        key: 'publicModelMaxInputTokens',
        label: '最大上下文（token）',
        type: 'number',
        min: 1,
        step: 10000,
        hint: '对外上下文上限：客户端照它估算自己能发多长的请求；选路也按它封顶本轮上下文需求；默认 500000（500K）'
    },
    {
        key: 'publicModelMaxOutputTokens',
        label: '最大输出（token）',
        type: 'number',
        min: 1,
        step: 1000,
        hint: '对外输出上限：客户端会照它抄进 max_tokens；选路也按它封顶本轮输出需求；默认 100000（100K）'
    }
];

/** 旗舰开关也是本页的键：一起进 pick / diff（脏检测与保存）。 */
const SWITCH_KEY = 'publicModelIncludeFlagship';
const ALL_KEYS = [...FIELDS.map(field => field.key), SWITCH_KEY];

const config = useRoutingConfig({
    pick(routing) {
        const patch = {};
        for (const key of ALL_KEYS) {
            patch[key] = routing[key];
        }
        return patch;
    },
    diff(current, original) {
        let count = 0;
        for (const key of ALL_KEYS) {
            if (String(current[key] ?? '') !== String(original[key] ?? '')) {
                count += 1;
            }
        }
        return count;
    }
});

const { routing, original, revision, source, loading, saving, error, savedAt, loaded, dirtyCount, refresh, reset, save } = config;

/** 自动拼装预览：/api/router/public-model（auto = 池成员现算，effective = 叠加自定义后的最终值）。 */
const identity = ref(null);
const identityLoading = ref(false);
const identityError = ref('');

async function pullIdentity() {
    identityLoading.value = true;
    identityError.value = '';
    try {
        identity.value = await fetchPublicModel();
    } catch (e) {
        identityError.value = e?.message ?? String(e);
    } finally {
        identityLoading.value = false;
    }
}

/** 实际下发预览：/v1/models 返回的那一条（null = 没读到 / 空清单）。 */
const preview = ref(null);
const previewAt = ref(0);
const previewLoading = ref(false);
const previewError = ref('');

async function pullPreview() {
    previewLoading.value = true;
    previewError.value = '';
    try {
        const payload = await fetchPublicModels();
        const list = Array.isArray(payload?.data) ? payload.data : [];
        preview.value = list.length > 0 ? list[0] : null;
        previewAt.value = Date.now();
    } catch (e) {
        previewError.value = e?.message ?? String(e);
    } finally {
        previewLoading.value = false;
    }
}

onMounted(async () => {
    await refresh();
    await Promise.all([pullIdentity(), pullPreview()]);
});

/** 刷新：配置、自动拼装与实际下发一起拉。 */
async function refreshAll() {
    await refresh();
    await Promise.all([pullIdentity(), pullPreview()]);
}

/** 左边两项清空：生效值即右边的自动拼名（保存后生效）。 */
function useAuto() {
    routing.value.publicModelId = '';
    routing.value.publicModelName = '';
}

/** 左边是否已经是「自动拼」状态（两项都空）：是的话清空按钮没必要点。 */
const isAutoMode = () => (
    !String(routing.value.publicModelId ?? '').trim()
    && !String(routing.value.publicModelName ?? '').trim()
);

/**
 * 保存：改 id 会让客户端看到新名字，先问一句；其它项只是展示与广告值，直接存。
 * 保存成功后再拉一次自动拼装与实际下发，页面上立刻能核对客户端将看到什么。
 */
async function saveGuarded() {
    if (dirtyCount.value === 0) {
        return;
    }
    const idChanged = String(routing.value.publicModelId ?? '') !== String(original.value.publicModelId ?? '');
    if (idChanged) {
        const ok = await askConfirm({
            title: '改对外模型 id？',
            text: `客户端拉 /v1/models 会看到新名字「${String(routing.value.publicModelId ?? '').trim() || '（自动拼）'}」。`,
            points: [
                '已经写死旧 id 的客户端要同步改配置，否则模型列表对不上',
                '旧 id 的请求服务端照样接（选路不校验 model），不会因为改名断流'
            ],
            okText: '改名并保存',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    const ok = await save();
    if (ok) {
        await Promise.all([pullIdentity(), pullPreview()]);
    }
}

/** 还原：改回最近一次装载 / 保存的值。 */
function resetGuarded() {
    reset();
}

/** 预览行：能力位按「支持 / 不支持」显示，缺字段显示「—」。 */
function capabilityText(value) {
    if (value === true) {
        return '支持';
    }
    if (value === false) {
        return '不支持';
    }
    return '—';
}
</script>

<template>
    <div class="account-page">
        <section class="acct-panel pm-panel">
            <header class="pm-toolbar">
                <div class="pm-toolbar-text">
                    <div class="pm-toolbar-title">对外模型 · 客户端在 /v1/models 看到的那一条</div>
                    <p class="pm-toolbar-desc">
                        选路不看这里的名字与规格：客户端传什么 model 名都照样按档位选渠道与号。名字默认按池成员自动拼，池里模型升级名字跟着变，不用改配置；想钉死一个名字就在左边填。
                    </p>
                </div>
                <div class="pm-toolbar-actions">
                    <span v-if="savedAt" class="pm-note">已保存 · {{ fmtClock(savedAt) }}</span>
                    <span class="pm-note">配置版本 {{ revision ?? '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="refreshAll">
                        {{ loading ? '刷新中…' : '刷新' }}
                    </button>
                </div>
            </header>

            <div v-if="source === 'file'" class="pm-banner danger">
                数据库不可用，当前使用本地文件配置；保存会失败，等数据库恢复后点「刷新」再改。
            </div>
            <div v-if="error" class="pm-banner danger">保存失败：{{ error }}</div>

            <div class="pm-grid">
                <section class="pm-card">
                    <header class="pm-card-head">
                        <span class="pm-card-title">自定义 · 填了就用填的</span>
                        <span class="pm-pill">{{ FIELDS.length }} 项</span>
                    </header>
                    <div class="pm-list">
                        <div v-for="field in FIELDS" :key="field.key" class="pm-row">
                            <div class="pm-row-head">
                                <span class="pm-label">{{ field.label }}</span>
                                <span class="pm-key">{{ field.key }}</span>
                            </div>
                            <div class="pm-input">
                                <n-input-number
                                    v-if="field.type === 'number'"
                                    v-model:value="routing[field.key]"
                                    size="small"
                                    class="pm-num"
                                    :min="field.min"
                                    :step="field.step"
                                />
                                <n-input
                                    v-else
                                    v-model:value="routing[field.key]"
                                    size="small"
                                    class="pm-text-input"
                                    :placeholder="field.key === 'publicModelName' ? '留空 = 自动用拼出来的名字' : (field.key === 'publicModelId' ? '留空 = 自动拼（看右边）' : '')"
                                />
                            </div>
                            <span class="pm-hint" :title="field.hint">{{ field.hint }}</span>
                        </div>
                    </div>
                </section>

                <section class="pm-card">
                    <header class="pm-card-head">
                        <span class="pm-card-title">自动生成 · 随池子变</span>
                        <span class="pm-pill fixed">{{ identity?.auto?.families?.length ?? 0 }} 个家族</span>
                    </header>
                    <div class="pm-fixed">
                        <div v-if="identityError" class="pm-banner danger">自动拼装读取失败：{{ identityError }}</div>
                        <template v-else-if="identity && identity.auto && identity.auto.families.length > 0">
                            <div class="pm-fixed-id mono">{{ identity.auto.id }}</div>
                            <p class="pm-auto-name">{{ identity.auto.name }}</p>
                            <p class="pm-fixed-note">
                                按池成员现算：池里有哪些模型，名字就长什么样，模型升级换代不用改任何配置。
                                左边 id 与显示名都留空时，客户端看到的就是这两行。
                            </p>
                            <div class="pm-family-list">
                                <div v-for="family in identity.auto.families" :key="family.token" class="pm-family">
                                    <span class="pm-family-token mono">{{ family.token }}</span>
                                    <span class="pm-family-name" :title="family.name">{{ family.name }}</span>
                                    <span class="pm-pill" :class="{ fixed: !family.flash }">{{ family.flash ? 'flash' : '旗舰' }}</span>
                                </div>
                            </div>
                            <p v-if="(identity.auto.omitted ?? 0) > 0" class="pm-fixed-note">
                                家族太多只拼前 8 个，还有 {{ identity.auto.omitted }} 个没拼进来。
                            </p>
                            <div class="pm-switch-row">
                                <div class="pm-switch-text">
                                    <span class="pm-label">旗舰也拼上</span>
                                    <span class="pm-hint">默认只拼 flash 档；打开后非 flash 家族（如 Kimi K3）也进 id 与名字</span>
                                </div>
                                <n-switch v-model:value="routing[SWITCH_KEY]" size="small" />
                            </div>
                            <div class="pm-use-auto">
                                <button class="btn small" :disabled="isAutoMode()" @click="useAuto">
                                    清空左边自定义，改用自动拼名
                                </button>
                            </div>
                        </template>
                        <div v-else-if="identity" class="pm-empty">
                            池里还没有可识别的模型成员：现在对外只会下发兜底名 {{ identity.auto?.id ?? 'A2A-pool' }}。
                            等池里挂上模型后，这里会自动拼出新名字。
                        </div>
                        <div class="pm-fixed-divider"></div>
                        <div class="pm-fixed-head">
                            <span class="pm-fixed-title">此刻实际下发</span>
                            <span class="pm-card-actions">
                                <span v-if="previewAt" class="pm-note">更新于 {{ fmtClock(previewAt) }}</span>
                                <button class="btn small" :disabled="previewLoading" @click="pullPreview">
                                    {{ previewLoading ? '刷新中…' : '刷新' }}
                                </button>
                            </span>
                        </div>
                        <div v-if="previewError" class="pm-banner danger">预览读取失败：{{ previewError }}</div>
                        <div v-else-if="!preview" class="pm-empty">
                            现在没有下发任何模型：要么所有接入都停用了，要么池里还没有可用成员。客户端会拿到空清单。
                        </div>
                        <div v-else class="pm-preview">
                            <div class="pm-preview-row">
                                <span class="pm-preview-label">实际 id</span>
                                <span class="pm-preview-value mono">{{ preview.id }}</span>
                            </div>
                            <div class="pm-preview-row">
                                <span class="pm-preview-label">显示名</span>
                                <span class="pm-preview-value">{{ preview.name || '—' }}</span>
                            </div>
                            <div class="pm-preview-row">
                                <span class="pm-preview-label">规格</span>
                                <span class="pm-preview-value">{{ fmtTokens(preview.max_input_tokens) }} / {{ fmtTokens(preview.max_output_tokens) }}</span>
                            </div>
                            <div class="pm-preview-row">
                                <span class="pm-preview-label">视觉 / 推理</span>
                                <span class="pm-preview-value">{{ capabilityText(preview.supports_images) }} / {{ capabilityText(preview.supports_reasoning) }}</span>
                            </div>
                            <div class="pm-preview-row">
                                <span class="pm-preview-label">工具 / 视频</span>
                                <span class="pm-preview-value">{{ capabilityText(preview.supports_tool_call) }} / {{ capabilityText(preview.supports_video) }}</span>
                            </div>
                            <div class="pm-preview-row">
                                <span class="pm-preview-label">来源池</span>
                                <span class="pm-preview-value mono">{{ preview.source_model || '—' }}</span>
                            </div>
                            <p class="pm-preview-note">
                                能力位按池成员交集自动算（人工视觉名单会参与），本页不可改。
                            </p>
                        </div>
                    </div>
                </section>
            </div>

            <div class="pm-savebar">
                <div class="pm-savebar-text">
                    <span v-if="dirtyCount > 0" class="pm-pill warn">未保存 {{ dirtyCount }} 处修改</span>
                    <span v-else class="pm-muted">没有未保存的修改</span>
                </div>
                <div class="pm-savebar-actions">
                    <button class="btn small" :disabled="saving || dirtyCount === 0" @click="resetGuarded">还原</button>
                    <button class="btn small primary" :disabled="saving || dirtyCount === 0" @click="saveGuarded">
                        {{ saving ? '保存中…' : '保存' }}
                    </button>
                </div>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 工具栏：与「运行参数」「同步与维护」同口径（白卡细边，底部分隔线） ── */
.pm-toolbar {
    display: flex;
    align-items: flex-start;
    gap: 14px;
    flex-wrap: wrap;
    padding: 10px 12px;
    border-bottom: 1px solid var(--line);
    background: #fbfcff;
}

.pm-toolbar-text {
    min-width: 0;
    flex: 1;
}

.pm-toolbar-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.pm-toolbar-desc {
    margin: 3px 0 0;
    font-size: 11.5px;
    line-height: 1.6;
    color: var(--muted);
}

.pm-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}

.pm-note {
    color: var(--muted);
    font-size: 11.5px;
}

.pm-banner {
    margin: 8px 12px 0;
    padding: 8px 12px;
    border-radius: 9px;
    font-size: 12px;
}

.pm-banner.danger {
    background: var(--danger-soft);
    color: #b91c1c;
}

/* ── 两列：左自定义表单 / 右自动生成 + 实时预览；窄屏（app 壳）自动叠成一列 ── */
.pm-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
    gap: 12px;
    padding: 12px;
}

@media (max-width: 1100px) {
    .pm-grid {
        grid-template-columns: minmax(0, 1fr);
    }
}

.pm-card {
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--panel);
    overflow: hidden;
}

.pm-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--line);
    background: #fbfcff;
}

.pm-card-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
}

.pm-card-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.pm-pill {
    padding: 1px 8px;
    border-radius: 999px;
    background: #eef2ff;
    color: #4338ca;
    font-size: 11px;
    line-height: 1.6;
    white-space: nowrap;
}

.pm-pill.warn {
    background: #fff7ed;
    color: #b45309;
}

.pm-pill.fixed {
    background: #f1f5f9;
    color: #475569;
}

/* ── 左卡：一行一项（标签行 → 整行输入框 → 说明），输入框不再挤在右侧半截 ── */
.pm-list {
    display: flex;
    flex-direction: column;
}

.pm-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--line);
}

.pm-row:last-child {
    border-bottom: none;
}

.pm-row-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
}

.pm-label {
    font-size: 12.5px;
    color: var(--text);
}

.pm-key {
    font-family: var(--mono, Consolas, monospace);
    font-size: 10.5px;
    color: #94a3b8;
}

.pm-hint {
    font-size: 11px;
    line-height: 1.55;
    color: var(--muted);
}

.pm-input {
    display: flex;
}

.pm-num,
.pm-text-input {
    width: 100%;
}

/* ── 右卡：自动拼名（大字 id + 名字 + 家族明细）+ 此刻实际下发 ── */
.pm-fixed {
    padding: 12px;
}

.pm-fixed-id {
    font-family: var(--mono, Consolas, monospace);
    font-size: 15px;
    font-weight: 600;
    letter-spacing: 0.2px;
    color: var(--text);
    word-break: break-all;
    padding: 10px 12px;
    border: 1px dashed var(--line-strong, var(--line));
    border-radius: 9px;
    background: #fbfcff;
}

.pm-auto-name {
    margin: 8px 0 0;
    font-size: 12.5px;
    line-height: 1.6;
    color: var(--text);
    word-break: break-word;
}

.pm-fixed-note {
    margin: 8px 0 0;
    font-size: 11px;
    line-height: 1.7;
    color: var(--muted);
}

.pm-family-list {
    margin-top: 10px;
    display: flex;
    flex-direction: column;
}

.pm-family {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 0;
    border-bottom: 1px dashed var(--line);
    font-size: 11.5px;
}

.pm-family:last-child {
    border-bottom: none;
}

.pm-family-token {
    flex: 0 0 auto;
    font-family: var(--mono, Consolas, monospace);
    color: var(--text);
    min-width: 104px;
}

.pm-family-name {
    min-width: 0;
    flex: 1;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pm-switch-row {
    margin-top: 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: 9px;
    background: #fbfcff;
}

.pm-switch-text {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.pm-use-auto {
    margin-top: 10px;
    display: flex;
    justify-content: flex-end;
}

.pm-fixed-divider {
    margin: 12px 0 10px;
    border-top: 1px solid var(--line);
}

.pm-fixed-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
}

.pm-fixed-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
}

/* ── 预览：键值行，值可换行（id 很长） ── */
.pm-preview {
    padding: 4px 0 0;
}

.pm-preview-row {
    display: flex;
    gap: 12px;
    padding: 6px 0;
    border-bottom: 1px dashed var(--line);
    font-size: 12px;
}

.pm-preview-row:last-of-type {
    border-bottom: none;
}

.pm-preview-label {
    flex: 0 0 96px;
    color: var(--muted);
}

.pm-preview-value {
    min-width: 0;
    flex: 1;
    color: var(--text);
    word-break: break-all;
}

.pm-preview-value.mono {
    font-family: var(--mono, Consolas, monospace);
    font-size: 11.5px;
}

.pm-preview-note {
    margin: 8px 0 0;
    font-size: 11px;
    line-height: 1.6;
    color: var(--muted);
}

.pm-empty {
    padding: 16px 0;
    font-size: 12px;
    line-height: 1.7;
    color: var(--muted);
}

/* ── 底部保存条：与运行参数页同口径 ── */
.pm-savebar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 9px 12px;
    border-top: 1px solid var(--line);
    background: #fbfcff;
}

.pm-savebar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.pm-muted {
    color: var(--muted);
    font-size: 11.5px;
}
</style>
