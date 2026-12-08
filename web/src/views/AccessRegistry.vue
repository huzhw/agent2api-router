<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NSwitch } from 'naive-ui';
import { fetchAccess, saveAccess } from '../api.js';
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
            <div class="ax-toolbar">
                <span class="ax-toolbar-note">
                    共 {{ rows.length }} 家接入 · 配置版本 {{ revision === null ? '—' : `r${revision}` }}
                </span>
                <div class="ax-toolbar-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ pulledAt ? fmtClock(pulledAt) : '—' }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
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
                                <div class="ax-ident-main" :title="row.id">{{ accessLabelOf(row.id) }}</div>
                                <div class="ax-ident-sub mono" :title="row.id">{{ row.id }}</div>
                            </td>
                            <td>
                                <span class="mono" :title="row.kind || ''">{{ displayOr(row.kind, '—') }}</span>
                            </td>
                            <td>
                                <div class="ax-switch-cell">
                                    <NSwitch
                                        size="small"
                                        :value="row.enabled === true"
                                        :disabled="savingId !== ''"
                                        @update:value="value => toggleEnabled(row, value)"
                                    />
                                    <span class="ax-switch-text">{{ row.enabled === true ? '启用' : '停用' }}</span>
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
        <section class="ax-panel ax-guide">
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
