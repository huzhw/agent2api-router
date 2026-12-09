<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccess } from '../api.js';

/**
 * zcode2api 接入参数（只读）。
 *
 * 为什么只读：这些是 Router 侧发起请求用的连接参数，存在 MySQL routing.access 里；
 * 改它要动配置（页面上不开放编辑，避免误改把接入打死）。要看 / 要改走：
 * 开关在「接入总览」，地址与库路径在配置文件里改后重启。
 *
 * 密钥永远只显示掩码（前 4 + 后 6），明文不出后端。
 */
const REFRESH_MS = 30000;

const access = ref(null);
const loading = ref(false);
const error = ref('');
let timer = null;

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        access.value = await fetchAccess();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

const info = computed(() => access.value?.zcode2api ?? {});

/** 健康摘要（纯展示）：正常 / 不通 / 未查询；停用时不探活，写「已停用」 */
function healthChip(side) {
    if (info.value.enabled !== true) {
        return { cls: 'muted', text: '已停用' };
    }
    const health = info.value.health?.[side];
    if (!health) {
        return { cls: 'muted', text: '未查询' };
    }
    if (health.ok === true) {
        return { cls: 'ok', text: health.version ? `正常 ${health.version}` : '正常' };
    }
    return { cls: 'is-alert', text: '不通' };
}

const gatewayChip = computed(() => healthChip('gateway'));
const adminChip = computed(() => healthChip('admin'));

onMounted(() => {
    pull();
    timer = setInterval(pull, REFRESH_MS);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
});
</script>

<template>
    <div class="z2a-page">
        <p class="z2a-intro">
            Router 连接 Zcode2API 用的参数（只读）：改地址与库路径要改配置文件后重启 Router；开关在「接入总览」。
        </p>

        <div v-if="error" class="z2a-alert danger" role="alert">
            <span class="z2a-alert-title">读取接入参数失败</span>
            <span class="z2a-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>

        <section class="z2a-card">
            <header class="z2a-card-head">
                <div class="z2a-ident">
                    <span class="z2a-mark">Z2</span>
                    <div class="z2a-ident-text">
                        <div class="z2a-title">连接参数（只读）</div>
                        <div class="z2a-sub">存在 MySQL router_setting 的 access 键；地址、库路径、密钥都由 Router 只读使用。</div>
                    </div>
                </div>
                <div class="z2a-actions">
                    <span class="z2a-refresh">每 30 秒自动刷新</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <span class="z2a-pill" :class="{ ok: info.enabled, muted: !info.enabled }">
                        <i class="z2a-dot"></i>
                        <template v-if="info.enabled">启用中</template>
                        <template v-else>已停用</template>
                    </span>
                </div>
            </header>

            <!-- 状态概览：只做展示摘要，健康判定仍走接入层 health 字段 -->
            <div v-if="access && access.zcode2api" class="z2a-kpis">
                <span class="z2a-kpi" :class="info.enabled ? 'ok' : 'muted'">
                    接入状态 <strong>{{ info.enabled ? '启用中' : '已停用' }}</strong>
                </span>
                <span class="z2a-kpi" :class="gatewayChip.cls" :title="info.health?.gateway?.error || ''">
                    推理网关 <strong>{{ gatewayChip.text }}</strong>
                </span>
                <span class="z2a-kpi" :class="adminChip.cls" :title="info.health?.admin?.error || ''">
                    控制台 <strong>{{ adminChip.text }}</strong>
                </span>
            </div>

            <div v-if="loading && !access" class="z2a-skeleton" aria-hidden="true">
                <div v-for="n in 4" :key="n" class="z2a-skeleton-row">
                    <span class="z2a-skeleton-bar w12"></span>
                    <span class="z2a-skeleton-bar w46"></span>
                </div>
            </div>
            <div v-else-if="!access" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="12" r="8" />
                        <path d="M12 8v4.5" />
                        <path d="M12 15.8v.2" />
                    </svg>
                </span>
                <div class="z2a-empty-title">没有读到接入参数</div>
                <div class="z2a-empty-text">接口没有返回 Zcode2API 接入块；点右上角「刷新」重试。</div>
            </div>
            <div v-else class="z2a-detail-list">
                <div class="z2a-detail-row">
                    <span class="z2a-detail-label">推理网关</span>
                    <span class="z2a-detail-value mono ellipsis" :title="info.baseUrl || '未配置'">{{ info.baseUrl || '未配置' }}</span>
                </div>
                <div class="z2a-detail-row">
                    <span class="z2a-detail-label">控制台</span>
                    <span class="z2a-detail-value mono ellipsis" :title="info.adminUrl || '未配置'">{{ info.adminUrl || '未配置' }}</span>
                </div>
                <div class="z2a-detail-row is-wide">
                    <span class="z2a-detail-label">账号库</span>
                    <span class="z2a-detail-value mono ellipsis" :title="info.dbFile || '未配置'">{{ info.dbFile || '未配置' }}</span>
                </div>
                <div class="z2a-detail-row">
                    <span class="z2a-detail-label">管理密码文件</span>
                    <span v-if="info.adminPasswordConfigured" class="z2a-detail-value">
                        <span class="z2a-secret">••••••</span>
                        <span class="z2a-detail-hint">已配置（路径不出后端）</span>
                    </span>
                    <span v-else class="z2a-detail-value muted-text">未配置</span>
                </div>
                <div class="z2a-detail-row">
                    <span class="z2a-detail-label">网关健康</span>
                    <span v-if="!info.enabled" class="z2a-pill muted">
                        <i class="z2a-dot"></i>已停用
                    </span>
                    <span v-else-if="info.health?.gateway?.ok" class="z2a-pill ok">
                        <i class="z2a-dot"></i>正常（{{ info.health.gateway.version || '—' }}）
                    </span>
                    <span v-else class="z2a-pill danger" :title="info.health?.gateway?.error || '未查询'">
                        <i class="z2a-dot"></i>{{ info.health?.gateway?.error || '未查询' }}
                    </span>
                </div>
                <div class="z2a-detail-row">
                    <span class="z2a-detail-label">控制台健康</span>
                    <span v-if="!info.enabled" class="z2a-pill muted">
                        <i class="z2a-dot"></i>已停用
                    </span>
                    <span v-else-if="info.health?.admin?.ok" class="z2a-pill ok">
                        <i class="z2a-dot"></i>正常（{{ info.health.admin.version || '—' }}）
                    </span>
                    <span v-else class="z2a-pill danger" :title="info.health?.admin?.error || '未查询'">
                        <i class="z2a-dot"></i>{{ info.health?.admin?.error || '未查询' }}
                    </span>
                </div>
            </div>

            <footer class="z2a-foot">
                <span>密钥只回掩码，明文不出后端、不进日志</span>
                <span>改参数：编辑 routing.access 后重启 Router</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
/* ── zcode2api 连接参数：白卡 + 两列只读详情，路径省略 + title ────
   令牌统一取 styles.css 的 :root；本页只做版式，不改取数逻辑。 */

.z2a-page {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.z2a-intro {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

.z2a-card {
    background: var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    box-shadow: var(--vr-card-shadow);
    overflow: hidden;
}

.z2a-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    padding: 14px 16px;
    border-bottom: 1px solid var(--line);
    background: var(--vr-surface-head);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.z2a-ident {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
}

/* 接入徽标：品牌渐变 + 顶部内高光 */
.z2a-mark {
    width: 28px;
    height: 28px;
    flex: 0 0 28px;
    border-radius: var(--radius-sm);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, #5f61ea 0%, #4f46e5 52%, #4338ca 100%);
    color: #ffffff;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.5px;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.30),
        0 1px 2px rgba(49, 46, 129, 0.20),
        0 8px 16px -10px rgba(79, 70, 229, 0.85);
}

.z2a-ident-text {
    min-width: 0;
}

.z2a-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    line-height: 1.35;
}

.z2a-sub {
    margin-top: 2px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.4;
}

.z2a-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
}

.z2a-refresh {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
}

/* 状态概览：软底细边胶囊 */
.z2a-kpis {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 10px 16px 12px;
    border-bottom: 1px solid var(--line);
}

.z2a-kpi {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    height: 24px;
    padding: 0 10px;
    border: 1px solid #e3e8f2;
    border-radius: 99px;
    background: linear-gradient(180deg, #fbfcff 0%, #f4f7fd 100%);
    color: var(--muted);
    font-size: 11px;
    line-height: 1;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.z2a-kpi strong {
    color: var(--text);
    font-size: 11.5px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.z2a-kpi.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
}

.z2a-kpi.ok strong {
    color: #047857;
}

.z2a-kpi.muted {
    color: var(--muted);
}

.z2a-kpi.is-alert {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
}

.z2a-kpi.is-alert strong {
    color: #b91c1c;
}

/* 状态细胶囊 */
.z2a-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 20px;
    padding: 0 8px;
    border-radius: 99px;
    border: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
}

.z2a-pill.ok {
    border-color: #bbf7d0;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

.z2a-pill.danger {
    border-color: #fecaca;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
}

.z2a-pill.muted {
    border-color: var(--line);
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
}

.z2a-dot {
    width: 6px;
    height: 6px;
    flex: 0 0 6px;
    border-radius: 50%;
    background: currentColor;
}

/* 详情列表：两列布局，宽路径占整行 */
.z2a-detail-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0 20px;
    padding: 6px 16px 10px;
}

.z2a-detail-row {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    padding: 10px 0;
    border-bottom: 1px solid #f2f4f7;
    transition: background-color 0.15s ease;
}

.z2a-detail-row:hover {
    background: #f8faff;
}

.z2a-detail-row.is-wide {
    grid-column: 1 / -1;
}

/* 末行不画分隔线，卡片底部干净 */
.z2a-detail-row:last-child {
    border-bottom: none;
}

.z2a-detail-label {
    flex: 0 0 92px;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
}

.z2a-detail-value {
    flex: 1;
    min-width: 0;
    color: var(--text-soft);
    font-size: 12.5px;
    line-height: 1.5;
}

.z2a-secret {
    font-family: var(--font-mono);
    font-weight: 600;
    letter-spacing: 0.4px;
    color: var(--text);
}

.z2a-detail-hint {
    margin-left: 6px;
    color: var(--muted);
    font-size: 12px;
}

.mono {
    font-family: var(--font-mono);
    font-size: 12px;
}

.ellipsis {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.muted-text {
    color: var(--faint);
}

/* 加载骨架 */
.z2a-skeleton {
    padding: 12px 16px;
}

.z2a-skeleton-row {
    display: flex;
    align-items: center;
    gap: 20px;
    height: 38px;
    border-bottom: 1px solid #f2f4f7;
}

.z2a-skeleton-bar {
    height: 9px;
    border-radius: 99px;
    background: linear-gradient(90deg, #eceff7 25%, #f9fbff 37%, #eceff7 63%);
    background-size: 400% 100%;
    animation: z2a-shimmer 1.4s ease infinite;
}

.z2a-skeleton-bar.w12 {
    width: 12%;
}

.z2a-skeleton-bar.w46 {
    width: 46%;
}

@keyframes z2a-shimmer {
    0% {
        background-position: 100% 0;
    }
    100% {
        background-position: -100% 0;
    }
}

/* 空态：图标光晕 + 顶部极淡品牌光 */
.z2a-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 30px 16px 32px;
    text-align: center;
    background: radial-gradient(420px 160px at 50% 0%, rgba(79, 70, 229, 0.05) 0%, rgba(79, 70, 229, 0) 72%);
}

.z2a-empty-icon {
    width: 36px;
    height: 36px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    border: 1px solid #e0e7fb;
    color: var(--brand);
    margin-bottom: 4px;
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.06),
        0 10px 22px -16px rgba(79, 70, 229, 0.60);
}

.z2a-empty-icon svg {
    width: 18px;
    height: 18px;
}

.z2a-empty-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-soft);
}

.z2a-empty-text {
    font-size: 12px;
    color: var(--muted);
    line-height: 1.5;
}

.z2a-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 16px;
    border-top: 1px solid var(--line);
    background: var(--vr-surface-head);
    color: var(--muted);
    font-size: 11.5px;
}

.z2a-alert {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 12px;
    border-radius: var(--radius-sm);
    font-size: 12px;
    line-height: 1.5;
}

.z2a-alert.danger {
    border: 1px solid #fecaca;
    background: var(--danger-soft);
    color: #b91c1c;
}

.z2a-alert-title {
    font-weight: 600;
    white-space: nowrap;
}

.z2a-alert-text {
    flex: 1;
    min-width: 0;
    word-break: break-all;
}

@media (max-width: 1100px) {
    .z2a-detail-list {
        grid-template-columns: minmax(0, 1fr);
    }
}

/* 尊重系统「减少动态效果」 */
@media (prefers-reduced-motion: reduce) {
    .z2a-skeleton-bar {
        animation: none;
    }

    .z2a-detail-row {
        transition: none;
    }
}
</style>
