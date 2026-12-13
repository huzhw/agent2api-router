<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchAccess, fetchZcode2apiBrief, fetchZcode2apiPool, saveAccess } from '../api.js';
import { askConfirm } from '../confirm.js';
import { fmtTokenUsage } from '../format.js';

/**
 * 接入总览 · zcode2api（单渠道反代）。
 *
 * 显示：网关(18798)/控制台(18799) 健康、号池规模、按模型额度汇总、开关，
 * 以及它自己那本账的用量（今日 / 累计 / 模型分布 / 账号分布）。
 * 额度口径与 Agent2API 分开：这里读的是 zcode2api 自己库里的「上游账号剩余额度」，
 * 不是网关 key 的配额（两者不是一回事，混算会得出假数）。
 * 用量也是它自己的账（usage_log），与 Agent2API 那本不混。
 */
const REFRESH_MS = 15000;

const access = ref(null);
const pool = ref(null);
const brief = ref(null);
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
let timer = null;

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        access.value = await fetchAccess();
        if (access.value?.zcode2api?.enabled) {
            pool.value = await fetchZcode2apiPool();
            brief.value = await fetchZcode2apiBrief();
        } else {
            pool.value = null;
            brief.value = null;
        }
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

async function toggle() {
    const current = access.value?.zcode2api?.enabled === true;
    // 停用方向要确认：一停这家接入的全部渠道立刻退出选路（启用方向是恢复，不拦）
    if (current) {
        const ok = await askConfirm({
            title: '停用 Zcode2API 接入？',
            text: '停用后 Router 不再从这家接入选路，它下面全部渠道立即退出候选。',
            points: ['正在处理中的请求不受影响', '随时可以再启用'],
            okText: '停用',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    saving.value = true;
    error.value = '';
    notice.value = '';
    try {
        // 带配置版本做乐观锁：开关状态是 15 秒前的快照，别处刚改过时
        // 不带版本会按旧值算反并静默覆盖（接入登记页与通用总览页都带）
        await saveAccess({ zcode2api: { enabled: !current } }, access.value?.revision ?? null);
        notice.value = `Zcode2API 已${current ? '停用' : '启用'}`;
        await pull();
    } catch (e) {
        // 409 = 别处改过配置：先重拉拿到真实状态，再把后端原话摆出来
        if (e.status === 409) {
            await pull();
            error.value = '别处已经改过配置，已重新读取；确认后再点一次开关';
        } else {
            error.value = e.message || String(e);
        }
    } finally {
        saving.value = false;
    }
}

const info = computed(() => access.value?.zcode2api ?? {});
const healthText = computed(() => {
    if (!access.value) {
        return '未查询';
    }
    if (info.value.enabled !== true) {
        return '接入已停用，未探活';
    }
    const health = info.value.health;
    if (!health) {
        return '未查询';
    }
    const gatewayOk = health.gateway?.ok === true;
    const adminOk = health.admin?.ok === true;
    if (gatewayOk && adminOk) {
        return `网关 ${health.gateway?.version || '正常'} · 控制台正常`;
    }
    return [gatewayOk ? '' : `网关 ${health.gateway?.error || '不通'}`, adminOk ? '' : `控制台 ${health.admin?.error || '不通'}`]
        .filter(Boolean)
        .join(' · ');
});

/** 每模型合计额度：只显示有数字的行；读不到就整块显示「未查询」 */
const modelRows = computed(() => Array.isArray(pool.value?.models) ? pool.value.models : []);
const poolError = computed(() => pool.value?.error || '');

/** 它自己那本账：今日 / 累计 / 模型分布 / 账号分布（没有计价，不出成本） */
const ledger = computed(() => brief.value?.ledger ?? null);
const ledgerToday = computed(() => ledger.value?.today ?? null);
const ledgerAll = computed(() => ledger.value?.allTime ?? null);
const ledgerError = computed(() => (ledger.value && ledger.value.ok === false ? ledger.value.error : '') || '');
const topModels = computed(() => (ledger.value?.models ?? []).slice(0, 8));
const topAccounts = computed(() => (ledger.value?.accounts ?? []).slice(0, 8));

/** 成功率：没有请求回 null（页面写「—」，不拿 0 冒充） */
function rateOf(stat) {
    if (!stat || stat.requests <= 0) {
        return null;
    }
    return Math.round((stat.ok / stat.requests) * 100);
}

/**
 * 健康三态：未查询（没读数 / 没探过）→ 中性；正常 → 绿；异常 → 红。
 * 停用的接入不算异常，单独显示「已停用」且保持中性色。
 */
const healthState = computed(() => {
    if (!access.value || !info.value.health) {
        return 'idle';
    }
    if (info.value.enabled !== true) {
        return 'idle';
    }
    const gatewayOk = info.value.health.gateway?.ok === true;
    const adminOk = info.value.health.admin?.ok === true;
    if (gatewayOk && adminOk) {
        return 'ok';
    }
    return 'bad';
});

/** 健康值文案：未查询 / 已停用 / 正常 / 异常 */
const healthLabel = computed(() => {
    if (!access.value) {
        return '未查询';
    }
    if (info.value.enabled !== true) {
        return '已停用';
    }
    if (!info.value.health) {
        return '未查询';
    }
    if (healthState.value === 'ok') {
        return '正常';
    }
    return '异常';
});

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
            接入 · Zcode2API：单渠道反代，只管 ZCode 一家；号池、领卡、验证码都在它自己进程里，Router 只读它的库。
        </p>

        <div v-if="error" class="z2a-alert danger" role="alert">
            <span class="z2a-alert-title">读取接入读数失败</span>
            <span class="z2a-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>
        <div v-if="notice" class="z2a-alert ok">{{ notice }}</div>

        <section class="z2a-card">
            <header class="z2a-card-head">
                <div class="z2a-ident">
                    <span class="z2a-mark">Z2</span>
                    <div class="z2a-ident-text">
                        <div class="z2a-title">Zcode2API（单渠道反代）</div>
                        <div class="z2a-sub" :title="`${info.baseUrl || 'http://127.0.0.1:18798'} · 控制台 ${info.adminUrl || 'http://127.0.0.1:18799'}`">
                            {{ info.baseUrl || 'http://127.0.0.1:18798' }} · 控制台 {{ info.adminUrl || 'http://127.0.0.1:18799' }}
                        </div>
                    </div>
                </div>
                <div class="z2a-actions">
                    <span class="z2a-refresh">每 15 秒自动刷新</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <button
                        class="z2a-switch"
                        :class="{ on: info.enabled }"
                        type="button"
                        role="switch"
                        :aria-checked="info.enabled ? 'true' : 'false'"
                        :disabled="saving || !access"
                        :title="info.enabled ? '点击停用：只影响 Router 选路，Zcode2API 自身照常运行' : '点击启用：Router 恢复从该接入选路'"
                        @click="toggle"
                    >
                        <span class="z2a-switch-track"><span class="z2a-switch-knob"></span></span>
                        <span class="z2a-switch-label">{{ info.enabled ? '启用中' : '已停用' }}</span>
                    </button>
                </div>
            </header>

            <div class="z2a-metrics">
                <div class="z2a-metric">
                    <span class="z2a-metric-label">健康</span>
                    <span
                        class="z2a-metric-value is-status"
                        :class="{ 'ok-text': healthState === 'ok', 'bad-text': healthState === 'bad' }"
                    >
                        <i class="z2a-dot"></i>{{ healthLabel }}
                    </span>
                    <span class="z2a-metric-note" :title="healthText">{{ healthText }}</span>
                </div>
                <div class="z2a-metric">
                    <span class="z2a-metric-label">号池</span>
                    <strong class="z2a-metric-value">{{ info.pool?.accounts ?? '—' }}</strong>
                    <span class="z2a-metric-note">账号总数</span>
                </div>
                <div class="z2a-metric">
                    <span class="z2a-metric-label">在册活跃</span>
                    <strong class="z2a-metric-value">{{ info.pool?.active ?? '—' }}</strong>
                    <span class="z2a-metric-note">可路由账号</span>
                </div>
                <div class="z2a-metric">
                    <span class="z2a-metric-label">模型</span>
                    <strong class="z2a-metric-value">{{ info.pool?.models ?? '—' }}</strong>
                    <span class="z2a-metric-note">号池能力模型数</span>
                </div>
                <div class="z2a-metric">
                    <span class="z2a-metric-label">额度条目</span>
                    <strong class="z2a-metric-value">
                        <template v-if="info.enabled && pool">{{ modelRows.length }}</template>
                        <template v-else>—</template>
                    </strong>
                    <span class="z2a-metric-note">按模型汇总行数</span>
                </div>
            </div>

            <div class="z2a-table-head">
                <div>
                    <div class="z2a-section-title">按模型额度</div>
                    <div class="z2a-section-sub">全部账号合计：剩余 / 已用 / 总量（上游账号额度，不是网关 key 配额）</div>
                </div>
            </div>

            <div v-if="loading && !access" class="z2a-skeleton" aria-hidden="true">
                <div v-for="n in 4" :key="n" class="z2a-skeleton-row">
                    <span class="z2a-skeleton-bar w32"></span>
                    <span class="z2a-skeleton-bar w16"></span>
                    <span class="z2a-skeleton-bar w16"></span>
                    <span class="z2a-skeleton-bar w16"></span>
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
                <div class="z2a-empty-title">没有读到接入读数</div>
                <div class="z2a-empty-text">接口没有返回 Zcode2API 接入块；点右上角「刷新」重试。</div>
            </div>
            <div v-else-if="poolError" class="z2a-notice danger">额度读数失败：{{ poolError }}</div>
            <div v-else-if="!info.enabled" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5h11A2.5 2.5 0 0 1 20 7.5v9a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z" />
                        <path d="M4 9h16" />
                    </svg>
                </span>
                <div class="z2a-empty-title">接入已停用</div>
                <div class="z2a-empty-text">点右上角开关启用后，这里会显示按模型汇总的额度读数。</div>
            </div>
            <div v-else-if="modelRows.length === 0" class="z2a-empty">
                <span class="z2a-empty-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5h11A2.5 2.5 0 0 1 20 7.5v9a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z" />
                        <path d="M4 9h16" />
                    </svg>
                </span>
                <div class="z2a-empty-title">还没有额度读数</div>
                <div class="z2a-empty-text">账号未授权或库为空；到 Zcode2API 控制台（18799）检查授权。</div>
            </div>
            <table v-else class="z2a-table z2a-quota-table">
                <colgroup>
                    <col class="col-model" />
                    <col class="col-num" />
                    <col class="col-num" />
                    <col class="col-num" />
                </colgroup>
                <thead>
                    <tr>
                        <th>模型</th>
                        <th class="num">剩余</th>
                        <th class="num">已用</th>
                        <th class="num">总量</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="row in modelRows" :key="row.model">
                        <td class="mono ellipsis" :title="row.model">{{ row.model }}</td>
                        <td class="num" :class="{ 'bad-text': row.remaining !== null && Number(row.remaining) <= 0 }">{{ row.remaining === null ? '—' : row.remaining }}</td>
                        <td class="num">{{ row.used === null ? '—' : row.used }}</td>
                        <td class="num">{{ row.total === null ? '—' : row.total }}</td>
                    </tr>
                </tbody>
            </table>

            <footer class="z2a-foot">
                <span>额度 = 上游账号剩余（每号每模型），不是网关 key 配额</span>
                <span>数据只读自 {{ info.dbFile || 'zcode2api.db' }}</span>
            </footer>
        </section>

        <!-- 它自己那本账的用量（usage_log 折叠；与 Agent2API 那本不混） -->
        <section v-if="info.enabled" class="z2a-card">
            <div class="z2a-table-head">
                <div>
                    <div class="z2a-section-title">用量（它自己那本账）</div>
                    <div class="z2a-section-sub">读 Zcode2API 自己的 usage_log 折叠；这家没有计价，所以不出成本</div>
                </div>
            </div>

            <div v-if="ledgerError" class="z2a-notice danger">用量读数失败：{{ ledgerError }}</div>

            <div class="z2a-metrics">
                <div class="z2a-metric">
                    <span class="z2a-metric-label">今日调用</span>
                    <strong class="z2a-metric-value">{{ ledgerToday ? ledgerToday.requests : '—' }}</strong>
                    <span class="z2a-metric-note">成功 {{ ledgerToday ? ledgerToday.ok : '—' }} · 失败 {{ ledgerToday ? ledgerToday.fail : '—' }}</span>
                </div>
                <div class="z2a-metric">
                    <span class="z2a-metric-label">今日成功率</span>
                    <strong class="z2a-metric-value">{{ rateOf(ledgerToday) === null ? '—' : `${rateOf(ledgerToday)}%` }}</strong>
                    <span class="z2a-metric-note">成功 ÷ 请求</span>
                </div>
                <div class="z2a-metric">
                    <span class="z2a-metric-label">今日 token</span>
                    <strong class="z2a-metric-value">{{ ledgerToday ? fmtTokenUsage(ledgerToday.totalTokens) : '—' }}</strong>
                    <span class="z2a-metric-note">缓存命中 {{ ledgerToday ? fmtTokenUsage(ledgerToday.cachedTokens) : '—' }}</span>
                </div>
                <div class="z2a-metric">
                    <span class="z2a-metric-label">累计调用</span>
                    <strong class="z2a-metric-value">{{ ledgerAll ? ledgerAll.requests : '—' }}</strong>
                    <span class="z2a-metric-note">起用 {{ ledgerAll?.since || '—' }} · {{ ledgerAll ? ledgerAll.days : '—' }} 天</span>
                </div>
                <div class="z2a-metric">
                    <span class="z2a-metric-label">累计 token</span>
                    <strong class="z2a-metric-value">{{ ledgerAll ? fmtTokenUsage(ledgerAll.totalTokens) : '—' }}</strong>
                    <span class="z2a-metric-note">输出 {{ ledgerAll ? fmtTokenUsage(ledgerAll.completionTokens) : '—' }}</span>
                </div>
            </div>

            <div v-if="topModels.length > 0 || topAccounts.length > 0" class="z2a-usage-cols">
                <div>
                    <div class="z2a-section-title">按模型</div>
                    <table class="z2a-table">
                        <colgroup>
                            <col style="width: 52%" />
                            <col style="width: 24%" />
                            <col style="width: 24%" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>模型</th>
                                <th class="num">请求</th>
                                <th class="num">token</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in topModels" :key="row.model">
                                <td class="mono ellipsis" :title="row.model">{{ row.model }}</td>
                                <td class="num">{{ row.requests }}</td>
                                <td class="num">{{ fmtTokenUsage(row.totalTokens) }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div>
                    <div class="z2a-section-title">按账号</div>
                    <table class="z2a-table">
                        <colgroup>
                            <col style="width: 52%" />
                            <col style="width: 24%" />
                            <col style="width: 24%" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>账号</th>
                                <th class="num">请求</th>
                                <th class="num">token</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in topAccounts" :key="row.account">
                                <td class="mono ellipsis" :title="row.account">{{ row.account }}</td>
                                <td class="num">{{ row.requests }}</td>
                                <td class="num">{{ fmtTokenUsage(row.totalTokens) }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>
            <div v-else-if="!ledgerError" class="z2a-notice">还没有用量记录：等有请求走过 Zcode2API 再回来看。</div>

            <footer class="z2a-foot">
                <span>账本每 10 分钟同步一轮；明细留 3 天</span>
                <span>成功 = usage_log.status = success</span>
            </footer>
        </section>
    </div>
</template>

<style scoped>
/* ── zcode2api 接入总览：白卡 + 指标格 + 紧凑额度表 ──────────
   令牌统一取 styles.css 的 :root；本页只做版式，不改取数与开关逻辑。 */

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

/* 白卡：顶部高光 + 两层阴影，与全站卡片同一层表面色 */
.z2a-card {
    background: var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    box-shadow: var(--vr-card-shadow);
    overflow: hidden;
}

/* 卡头：浅色渐变底 + 底部发丝线，和表体分开 */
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

/* 接入徽标：品牌渐变 + 顶部内高光 + 品牌色落影 */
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
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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

/* 开关：轨道 + 滑块 + 状态字，开启品牌色、关闭中性灰 */
.z2a-switch {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    border: 1px solid var(--line-strong);
    background: #fff;
    border-radius: 99px;
    padding: 3px 10px 3px 4px;
    cursor: pointer;
    font-family: inherit;
    font-size: 12px;
    color: var(--muted);
    transition: border-color 0.15s ease, background 0.15s ease;
}

.z2a-switch:hover {
    border-color: #b9c2d6;
    background: var(--surface-2);
}

.z2a-switch:disabled {
    opacity: 0.55;
    cursor: default;
}

.z2a-switch-track {
    width: 30px;
    height: 16px;
    flex: 0 0 30px;
    border-radius: 99px;
    background: #d8dde5;
    display: inline-flex;
    align-items: center;
    padding: 2px;
    transition: background 0.15s ease;
}

.z2a-switch-knob {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.25);
    transition: transform 0.15s ease;
}

.z2a-switch.on {
    border-color: #c7d2fe;
    background: linear-gradient(180deg, #f4f6ff 0%, #eef2ff 100%);
    color: var(--brand);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.z2a-switch.on .z2a-switch-track {
    background: linear-gradient(90deg, #6366f1 0%, #4f46e5 100%);
    box-shadow: inset 0 1px 2px rgba(49, 46, 129, 0.25);
}

.z2a-switch.on .z2a-switch-knob {
    transform: translateX(14px);
    box-shadow: 0 1px 3px rgba(49, 46, 129, 0.35);
}

.z2a-switch-label {
    font-weight: 600;
    white-space: nowrap;
}

/* 指标格：标签 11px + 值 19px 等宽，附一行小字说明 */
.z2a-metrics {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 10px;
    padding: 14px 16px 12px;
}

/* 指标格：浅渐变底 + 顶部内高光，读数像仪表盘而不是贴片 */
.z2a-metric {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    padding: 10px 12px;
    border: 1px solid #e6ebf5;
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #fbfcff 0%, #f5f7fd 100%);
    box-shadow: inset 0 1px 0 #ffffff, 0 1px 2px rgba(16, 24, 40, 0.03);
}

.z2a-metric-label {
    color: var(--muted);
    font-size: 11px;
    line-height: 1.3;
}

.z2a-metric-value {
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 19px;
    font-weight: 600;
    line-height: 1.25;
    font-variant-numeric: tabular-nums;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.z2a-metric-value.is-status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--font-ui);
    font-size: 19px;
}

.z2a-metric-note {
    color: var(--faint);
    font-size: 11px;
    line-height: 1.35;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.z2a-dot {
    width: 7px;
    height: 7px;
    flex: 0 0 7px;
    border-radius: 50%;
    background: currentColor;
}

.z2a-metric-value.ok-text {
    color: var(--ok);
}

.z2a-metric-value.bad-text {
    color: var(--danger);
}

/* 表前分区头：13px 标题 + 12px 说明 */
.z2a-table-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 2px 16px 8px;
}

.z2a-section-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    line-height: 1.35;
}

.z2a-section-sub {
    margin-top: 2px;
    font-size: 12px;
    color: var(--muted);
    line-height: 1.4;
}

/* 表格：固定布局 + 百分比列宽，1366 宽不横向溢出 */
.z2a-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
}

/* 表头浅色渐变 + 字距；行 hover 淡蓝，数字列等宽 */
.z2a-table thead th {
    padding: 8px 16px;
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-align: left;
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    white-space: nowrap;
}

.z2a-table thead th.num,
.z2a-table tbody td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.z2a-table tbody td {
    height: 38px;
    padding: 0 16px;
    font-size: 12.5px;
    color: var(--text-soft);
    border-bottom: 1px solid #f2f4f7;
    vertical-align: middle;
    transition: background-color 0.15s ease;
}

.z2a-table tbody tr:last-child td {
    border-bottom: none;
}

.z2a-table tbody tr:hover td {
    background: #f3f7ff;
}

.z2a-quota-table col.col-model {
    width: 52%;
}

.z2a-quota-table col.col-num {
    width: 16%;
}

.ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.mono {
    font-family: var(--font-mono);
    font-size: 12px;
}

.bad-text {
    color: var(--danger);
}

/* 加载骨架：表体位置先占住，避免首屏高度跳动 */
.z2a-skeleton {
    padding: 6px 16px 10px;
}

.z2a-skeleton-row {
    display: flex;
    align-items: center;
    gap: 24px;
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

.z2a-skeleton-bar.w32 {
    width: 32%;
}

.z2a-skeleton-bar.w16 {
    width: 12%;
}

@keyframes z2a-shimmer {
    0% {
        background-position: 100% 0;
    }
    100% {
        background-position: -100% 0;
    }
}

/* 空态：图标光晕 + 顶部极淡品牌光，不整块灰 */
.z2a-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 28px 16px 30px;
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

.z2a-notice {
    margin: 10px 16px;
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    font-size: 12px;
    line-height: 1.5;
}

.z2a-notice.danger {
    border: 1px solid #fecaca;
    background: var(--danger-soft);
    color: #b91c1c;
}

/* 页脚：浅色渐变与表体分开 */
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

/* 错误 / 成功提示条 */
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

.z2a-alert.ok {
    border: 1px solid #bbf7d0;
    background: var(--ok-soft);
    color: var(--ok);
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
    .z2a-metrics {
        grid-template-columns: repeat(3, minmax(0, 1fr));
    }
}

/* 用量块：模型 / 账号两张小表并排，窄屏叠成一行 */
.z2a-usage-cols {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
    padding: 0 14px 12px;
}

@media (max-width: 1100px) {
    .z2a-usage-cols {
        grid-template-columns: minmax(0, 1fr);
    }
}

/* 尊重系统「减少动态效果」：骨架流光与过渡全部停掉 */
@media (prefers-reduced-motion: reduce) {
    .z2a-skeleton-bar {
        animation: none;
    }

    .z2a-table tbody td,
    .z2a-switch,
    .z2a-switch-track,
    .z2a-switch-knob {
        transition: none;
    }
}
</style>
