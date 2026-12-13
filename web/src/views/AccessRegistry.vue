<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NSwitch } from 'naive-ui';
import { fetchAccess, saveAccess } from '../api.js';
import { askConfirm } from '../confirm.js';
import { fmtClock, fmtDateTime, fmtInt } from '../format.js';
import { accessLabelOf } from '../composables/useChannelMeta.js';
import { repoLinksOf } from '../accessRepos.js';

/**
 * 接入登记（只读读数 + 开关）。
 *
 * 这一页管什么：列出 Router 当前登记的全部接入（不止 Agent2API / zcode2api 两家），
 * 看每家的类型、启用状态、健康、规模、最近同步时刻与同步问题，并允许切换启用开关。
 *
 * 数据从哪来：GET /api/router/access 的 `list`（接入层已注册适配器的读数）与 `revision`
 * （配置版本，改开关时带回去做乐观锁）；开关写回走 PUT /api/router/access，
 * 只提交 `{ <接入id>: { enabled } }` 这一个字段。
 *
 * 页面刻意**不提供「新增接入」表单**：地址与密钥属于本机连接参数（红线只能改配置文件），
 * 加一家的做法写在页面底部说明里。
 */
const REFRESH_MS = 30000;

/** 接入快照：{ revision, list, config }；没拉到就是 null，页面按「读数缺失」处理 */
const snapshot = ref(null);
const loading = ref(false);
const error = ref('');
const notice = ref('');
/** 正在保存的接入 id（同一时间只允许一个开关在写，避免 revision 互相打架） */
const savingId = ref('');
const pulledAt = ref(0);
let timer = null;

/** 接入行清单：接口没给 list（旧后端）时为空数组，页面出「未登记」提示 */
const rows = computed(() => {
    const list = snapshot.value?.list;
    if (!Array.isArray(list)) {
        return [];
    }
    return list;
});

/** 登记概览（纯展示汇总）：启用家数 / 在线家数 / 有同步问题家数 */
const summary = computed(() => {
    let enabled = 0;
    let online = 0;
    let problems = 0;
    for (const row of rows.value) {
        if (row.enabled === true) {
            enabled += 1;
        }
        if (healthOf(row).cls === 'ok') {
            online += 1;
        }
        if (row.error || issuesOf(row).length > 0) {
            problems += 1;
        }
    }
    return { enabled, online, problems };
});

/** 配置版本：改开关时必须带，缺了后端按「无版本」处理（可能被并发保存覆盖） */
const revision = computed(() => snapshot.value?.revision ?? null);

/** 错误转人话：优先取 Error.message（api.js 已把后端 error / message 原文塞进去） */
function errorText(e) {
    if (e && typeof e.message === 'string' && e.message !== '') {
        return e.message;
    }
    return String(e);
}

/** 时间戳归一：非法 / 缺值一律 0（0 = 没有这个时刻，页面写「—」） */
function toNumber(value) {
    const num = Number(value);
    if (Number.isFinite(num)) {
        return num;
    }
    return 0;
}

/** 文本兜底：空串 / 缺值换成占位文案（纯取值兜底，单层） */
function displayOr(value, fallback) {
    const text = String(value ?? '').trim();
    if (text === '') {
        return fallback;
    }
    return text;
}

/** 计数读数：null / undefined = 没读到 → 「—」，绝不拿 0 冒充未知 */
function numText(value) {
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    return fmtInt(value);
}

/**
 * 健康读数：各接入 health 结构不同，只认布尔 `ok`。
 * 读不到 ok（没探过 / 这家不上报健康位）写「—」，不拿未知冒充在线；
 * 停用的接入不探活，单独写「已停用」。
 */
function healthOf(row) {
    if (row.enabled !== true) {
        return { text: '已停用', cls: 'idle', title: '接入已停用，Router 不再从它选路' };
    }
    const ok = row.health?.ok;
    if (typeof ok !== 'boolean') {
        return { text: '—', cls: 'muted', title: '这家接入没有上报可判读的健康位' };
    }
    const detail = typeof row.health?.detail === 'string' ? row.health.detail : '';
    if (ok) {
        return { text: '在线', cls: 'ok', title: displayOr(detail, '健康位 ok = true') };
    }
    return { text: '离线', cls: 'danger', title: displayOr(detail, '健康位 ok = false') };
}

/** 规模读数的几格：顺序固定，缺字段各自写「—」 */
function scaleCells(row) {
    const scale = row.scale ?? {};
    return [
        { label: '渠道', value: numText(scale.channels) },
        { label: '账号', value: numText(scale.accounts) },
        { label: '可路由', value: numText(scale.activeAccounts) },
        { label: '模型', value: numText(scale.models) },
        { label: '池', value: numText(scale.pools) }
    ];
}

/** 问题清单：同步报错与契约层 issues 分开摆（前者是整轮失败，后者是单条脏数据） */
/** 这家接入自己的上游仓库（去掉每行都一样的 Router 仓库；没登记就空） */
function upstreamRepos(row) {
    const key = String(row?.id ?? '');
    if (!key) {
        return [];
    }
    return repoLinksOf(key).filter(repo => repo.label !== 'Router 仓库');
}

function issuesOf(row) {
    const list = Array.isArray(row.issues) ? row.issues.filter(item => typeof item === 'string' && item !== '') : [];
    return list;
}

/** 最近同步：时刻 + 悬停完整日期；没有同步过写「—」 */
function syncedText(row) {
    const at = toNumber(row.syncedAt);
    if (!at) {
        return '—';
    }
    return fmtClock(at);
}

function syncedTitle(row) {
    const at = toNumber(row.syncedAt);
    if (!at) {
        return '这家接入还没有成功同步过';
    }
    return fmtDateTime(at);
}

/** 拉接入登记：失败保留上次成功数据，同时把错误原文摆出来 */
async function pull() {
    loading.value = true;
    error.value = '';
    try {
        snapshot.value = await fetchAccess();
        pulledAt.value = Date.now();
    } catch (e) {
        error.value = errorText(e);
    } finally {
        loading.value = false;
    }
}

/**
 * 切换某家接入的开关。
 * 成功后重拉一次拿到新的 revision；失败先把后端原文留住，再重拉回到真实状态
 * （重拉会清空 error，所以错误文案在 pull 之后才写回去）。
 */
async function toggleEnabled(row, next) {
    if (!row || savingId.value) {
        return;
    }
    // 停用方向要确认：一停这家接入的全部渠道立刻退出选路（启用方向可逆且是恢复，不拦）
    if (next !== true) {
        const ok = await askConfirm({
            title: `停用 ${accessLabelOf(row.id)} 接入？`,
            text: '停用后 Router 不再从这家接入选路，它下面全部渠道立即退出候选。',
            points: ['正在处理中的请求不受影响', '网关自身照常运行，随时可以再启用'],
            okText: '停用',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    savingId.value = row.id;
    error.value = '';
    notice.value = '';
    try {
        await saveAccess({ [row.id]: { enabled: next === true } }, revision.value);
        notice.value = `${accessLabelOf(row.id)} 已${next === true ? '启用' : '停用'}`;
        await pull();
    } catch (e) {
        const text = errorText(e);
        await pull();
        error.value = text;
    } finally {
        savingId.value = '';
    }
}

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
    <div class="ax-page">
        <p class="ax-intro">
            接入登记：Router 当前登记的每一家反代网关（类型 · 开关 · 健康 · 规模 · 同步情况）。
            开关只写 routing.access.&lt;接入id&gt;.enabled，停用只影响 Router 选路，不动正在处理的请求。
        </p>

        <div v-if="error" class="ax-alert danger" role="alert">
            <span class="ax-alert-title">读取接入登记失败</span>
            <span class="ax-alert-text">{{ error }}</span>
            <button class="btn small" :disabled="loading" @click="pull">重试</button>
        </div>
        <div v-if="notice" class="ax-alert ok">{{ notice }}</div>

        <section class="ax-panel">
            <header class="ax-panel-head">
                <div class="ax-panel-ident">
                    <span class="ax-mark">接入</span>
                    <div class="ax-panel-text">
                        <div class="ax-panel-title">接入登记</div>
                        <div class="ax-panel-sub">
                            共 {{ rows.length }} 家接入 · 配置版本 {{ revision === null ? '—' : `r${revision}` }} · 开关只写 routing.access.&lt;接入id&gt;.enabled
                        </div>
                    </div>
                </div>
                <div class="ax-panel-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ pulledAt ? fmtClock(pulledAt) : '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </header>

            <!-- 登记概览：只做展示汇总，健康与问题判定仍走 healthOf / issuesOf -->
            <div v-if="rows.length > 0" class="ax-kpis">
                <span class="ax-kpi">接入 <strong>{{ rows.length }}</strong></span>
                <span class="ax-kpi ok">已启用 <strong>{{ summary.enabled }}</strong></span>
                <span class="ax-kpi info">在线 <strong>{{ summary.online }}</strong></span>
                <span class="ax-kpi" :class="{ 'is-alert': summary.problems > 0 }">
                    有问题 <strong>{{ summary.problems }}</strong>
                </span>
            </div>

            <div v-if="loading && !snapshot" class="ax-empty">
                <span class="ax-empty-title">正在读取接入登记…</span>
                <span class="ax-empty-text">第一次拉取 /api/router/access，稍等片刻。</span>
            </div>
            <div v-else-if="rows.length === 0" class="ax-empty">
                <span class="ax-empty-title">没有读到任何接入</span>
                <span class="ax-empty-text">
                    接口没有返回接入清单（后端旧版本，或一个适配器都没注册成功）。
                    接入在启动时按配置 routing.access 逐个创建，创建失败只记日志 —— 先去「定时任务」页看接入同步那一行的报错。
                </span>
            </div>
            <div v-else class="ax-scroll">
                <table class="ax-table">
                    <colgroup>
                        <col style="width: 16%" />
                        <col style="width: 9%" />
                        <col style="width: 8%" />
                        <col style="width: 7%" />
                        <col style="width: 23%" />
                        <col style="width: 10%" />
                        <col style="width: 15%" />
                        <col style="width: 12%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>接入</th>
                            <th>类型 kind</th>
                            <th>启用</th>
                            <th>健康</th>
                            <th>规模</th>
                            <th>最近同步</th>
                            <th>问题</th>
                            <th>上游仓库</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in rows" :key="row.id">
                            <td class="ax-cell-ident">
                                <div class="ax-ident-row">
                                    <span class="ax-row-mark" aria-hidden="true">{{ accessLabelOf(row.id).slice(0, 2) }}</span>
                                    <div class="ax-ident-text">
                                        <div class="ax-ident-main" :title="row.id">{{ accessLabelOf(row.id) }}</div>
                                        <div class="ax-ident-sub mono" :title="row.id">{{ row.id }}</div>
                                    </div>
                                </div>
                            </td>
                            <td>
                                <span class="mono" :title="row.kind || ''">{{ displayOr(row.kind, '—') }}</span>
                            </td>
                            <td>
                                <div class="ax-switch-cell" :class="{ on: row.enabled === true }">
                                    <NSwitch
                                        size="small"
                                        :value="row.enabled === true"
                                        :disabled="savingId !== ''"
                                        @update:value="value => toggleEnabled(row, value)"
                                    />
                                    <span class="ax-switch-text">
                                        <i class="ax-state-dot" aria-hidden="true"></i>{{ row.enabled === true ? '启用' : '停用' }}
                                    </span>
                                </div>
                            </td>
                            <td>
                                <span class="chip" :class="healthOf(row).cls" :title="healthOf(row).title">
                                    {{ healthOf(row).text }}
                                </span>
                            </td>
                            <td>
                                <div class="ax-scale">
                                    <span v-for="cell in scaleCells(row)" :key="cell.label" class="ax-scale-item">
                                        <span class="ax-scale-label">{{ cell.label }}</span>
                                        <span class="ax-scale-value">{{ cell.value }}</span>
                                    </span>
                                </div>
                            </td>
                            <td class="mono" :title="syncedTitle(row)">{{ syncedText(row) }}</td>
                            <td class="ax-cell-issue">
                                <span v-if="row.error" class="ax-issue-error ellipsis" :title="row.error">{{ row.error }}</span>
                                <span
                                    v-else-if="issuesOf(row).length > 0"
                                    class="ax-issue-warn ellipsis"
                                    :title="issuesOf(row).join('\n')"
                                >{{ issuesOf(row).length }} 条同步问题</span>
                                <span v-else class="muted-text">—</span>
                            </td>
                            <td>
                                <!-- 只列这家接入自己的上游仓库（Router 仓库每行都一样，不重复占列） -->
                                <a
                                    v-for="repo in upstreamRepos(row)"
                                    :key="repo.url"
                                    class="ax-repo-link ellipsis"
                                    :href="repo.url"
                                    target="_blank"
                                    rel="noreferrer"
                                    :title="repo.url"
                                >{{ repo.label }}</a>
                                <span v-if="upstreamRepos(row).length === 0" class="muted-text">—</span>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="ax-foot">
                <span>规模取接入层合并视图的快照；读不到写「—」，不拿 0 冒充</span>
                <span>开关保存带配置版本，冲突时后端回 409 并显示原文</span>
            </div>
        </section>

        <!-- 加接入的做法：页面只说明，不提供表单（地址与密钥只能改配置文件） -->
        <section class="ax-panel">
            <header class="ax-guide-head">
                <span class="ax-guide-title">加一个新接入要做什么</span>
                <span class="ax-guide-note">这里不做「新增接入」表单：地址与密钥按红线只能改配置文件</span>
            </header>
            <ol class="ax-steps">
                <li class="ax-step">
                    <span class="ax-step-no">1</span>
                    <div class="ax-step-text">
                        <span class="ax-step-title">写适配器</span>
                        <span class="ax-step-desc">
                            实现 <span class="mono">server/src/access/contract.js</span> 的快照（channels / accounts / models / pools）
                            与 <span class="mono">resolveTarget</span> / <span class="mono">classifyError</span>；
                            有余额 / 签到 / 单号组能力时一并声明 <span class="mono">capabilities</span>。
                        </span>
                    </div>
                </li>
                <li class="ax-step">
                    <span class="ax-step-no">2</span>
                    <div class="ax-step-text">
                        <span class="ax-step-title">登记类型</span>
                        <span class="ax-step-desc">
                            在 <span class="mono">server/src/access/registry.js</span> 把接入类型（kind）映射到适配器工厂，
                            启动时按配置逐个创建；类型没登记只记日志跳过。
                        </span>
                    </div>
                </li>
                <li class="ax-step">
                    <span class="ax-step-no">3</span>
                    <div class="ax-step-text">
                        <span class="ax-step-title">写配置</span>
                        <span class="ax-step-desc">
                            在 <span class="mono">routing.access.&lt;接入id&gt;</span> 写 <span class="mono">kind</span> /
                            <span class="mono">enabled</span> / <span class="mono">params</span>（地址、库路径、密钥文件）；
                            页面拿到的 params 是脱敏后的，密钥不出后端。
                        </span>
                    </div>
                </li>
                <li class="ax-step">
                    <span class="ax-step-no">4</span>
                    <div class="ax-step-text">
                        <span class="ax-step-title">重启 Router</span>
                        <span class="ax-step-desc">
                            重启后这一页会多出一行；没有专属页面的接入自动落到「通用接入总览 / 账号与额度 / 模型目录 / 接入参数」四个通用页。
                        </span>
                    </div>
                </li>
            </ol>
        </section>
    </div>
</template>

<style scoped>
/* ── 接入登记：本组件内的表面层（不改全局 ax- 基线）───────────────
   列表仍是表格（列对齐更好读），只补卡头、概览、行内接入徽标与开关状态。 */

.ax-panel {
    background: var(--vr-surface-grad);
    border-color: var(--vr-card-border);
    box-shadow: var(--vr-card-shadow);
}

/* 卡头：浅色渐变底 + 顶部内高光 */
.ax-panel-head {
    background: var(--vr-surface-head);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

/* 接入徽标：品牌渐变 + 品牌色落影 */
.ax-mark {
    background: linear-gradient(135deg, #5f61ea 0%, #4f46e5 52%, #4338ca 100%);
    color: #ffffff;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.30),
        0 1px 2px rgba(49, 46, 129, 0.20),
        0 8px 16px -10px rgba(79, 70, 229, 0.85);
}

/* 登记概览：软底细边胶囊 */
.ax-kpis {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 10px 16px;
    border-bottom: 1px solid var(--line);
}

.ax-kpi {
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
}

.ax-kpi strong {
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.ax-kpi.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
}

.ax-kpi.ok strong {
    color: #047857;
}

.ax-kpi.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
}

.ax-kpi.info strong {
    color: #0369a1;
}

.ax-kpi.is-alert {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
}

.ax-kpi.is-alert strong {
    color: #b91c1c;
}

/* 接入行：左侧 24px 徽标 + 名称 / id 两行 */
.ax-ident-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.ax-ident-text {
    min-width: 0;
}

.ax-row-mark {
    width: 24px;
    height: 24px;
    flex: 0 0 24px;
    border-radius: 7px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.2px;
    box-shadow: inset 0 0 0 1px rgba(79, 70, 229, 0.10);
}

/* 表头浅色渐变 + 字距；行 hover 淡蓝 */
.ax-table thead th {
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    letter-spacing: 0.04em;
}

.ax-table tbody td {
    transition: background-color 0.15s ease;
}

.ax-table tbody tr:hover td {
    background: #f3f7ff;
}

/* 开关状态：小圆点 + 软底胶囊（颜色不单独表意，文字写启用 / 停用） */
.ax-switch-text {
    display: inline-flex;
    align-items: center;
    height: 20px;
    padding: 0 8px;
    border: 1px solid var(--line);
    border-radius: 99px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
}

.ax-state-dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    margin-right: 5px;
    border-radius: 50%;
    background: #cbd5e1;
}

.ax-switch-cell.on .ax-state-dot {
    background: #10b981;
    box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.12);
}

.ax-switch-cell.on .ax-switch-text {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

/* Naive 开关跟随品牌色（默认绿色与全站靛蓝不搭） */
.ax-switch-cell :deep(.n-switch) {
    --n-rail-color: #d8dde5;
    --n-rail-color-active: #4f46e5;
    --n-button-color: #ffffff;
    --n-button-box-shadow: 0 1px 2px rgba(16, 24, 40, 0.25);
}

/* 底部说明卡：卡头与步骤序号同一品牌口径 */
.ax-guide-head {
    background: var(--vr-surface-head);
}

.ax-step-no {
    background: linear-gradient(135deg, #5f61ea 0%, #4338ca 100%);
    color: #ffffff;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.26),
        0 4px 10px -6px rgba(79, 70, 229, 0.80);
}

/* 空态：顶部极淡品牌光 + 图标光晕（CSS 画的圆点，纯装饰） */
.ax-empty {
    background: radial-gradient(420px 160px at 50% 0%, rgba(79, 70, 229, 0.05) 0%, rgba(79, 70, 229, 0) 72%);
}

.ax-empty::before {
    content: "";
    width: 34px;
    height: 34px;
    flex: 0 0 34px;
    margin-bottom: 6px;
    border-radius: 50%;
    background:
        radial-gradient(circle at 50% 50%, rgba(79, 70, 229, 0.20) 0 2px, rgba(79, 70, 229, 0) 2.5px),
        linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    border: 1px solid #e0e7fb;
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.06),
        0 10px 22px -16px rgba(79, 70, 229, 0.60);
}

.ax-alert.danger {
    background: linear-gradient(180deg, #fff7f7 0%, #fef2f2 100%);
}

.ax-alert.ok {
    background: linear-gradient(180deg, #f4fdf9 0%, #ecfdf5 100%);
}

@media (prefers-reduced-motion: reduce) {
    .ax-table tbody td {
        transition: none;
    }
}
</style>
