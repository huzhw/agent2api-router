<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import Icon from '../components/Icon.vue';
import AccessChip from '../components/AccessChip.vue';
import { fetchState, runTaskNow } from '../api.js';
import { askConfirm } from '../confirm.js';
import { fmtClock, fmtDuration, fmtDurationTitle } from '../format.js';
import SimplePager from '../components/SimplePager.vue';

/**
 * 定时任务页：后台各定时任务跑得怎么样，也可以手动催一次。
 * 运行台账在后端内存里（重启后从第一轮重新记）；失败历史独立到「任务失败记录」页。
 *
 * 多接入（2026-12-08）：Router 后面挂了多个反代网关，同一套定时任务每家各跑一份。
 * 每行带 accessId / scope / key 三个字段：
 *  - scope='router'（accessId 为 null）= 路由级任务（不分接入，只跑一份）；
 *  - 其余按 accessId 归属某个接入。
 * 页面默认（accessId 为空）按接入分块展示，也可以由外部传 accessId 只看一家。
 */
const props = defineProps({
    /** 只看这个接入的任务（'agent2api' / 'zcode2api'…）；空 = 全部，按接入分块 */
    accessId: { type: String, default: '' }
});

const REFRESH_MS = 30000;
/** 每页任务数：一屏放得下 15 行，1080p 不滚、720 窗口卡片内滚 */
const PAGE_SIZE = 15;
/** 分块展示时的每页任务数：块标题要占高度，少放几行才不滚 */
const GROUPED_PAGE_SIZE = 12;

const tasks = ref([]);
const page = ref(1);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
const notice = ref('');
/**
 * 正在提交手动触发的任务 key：按钮置灰，防连点（后端也有一把锁，这里只是手感）。
 * 按 key 存而不是按任务名：多家接入的任务名会重名（都叫「消耗账本同步」），按名字会互相置灰。
 */
const pendingKeys = ref(new Set());
let timer = null;
/**
 * 手动触发成功后会 await pull()，定时轮询也可能同时有一份在跑：慢的旧响应回来得晚会把新台账盖掉。
 * 用序号只接受最新一轮的结果。
 */
let requestSeq = 0;

/** 筛选条件：关键词 + 任务类型 + 运行状态，三者取交集 */
const keyword = ref('');
const kindFilter = ref('全部');
const statusFilter = ref('全部');

/** 任务类型的展示顺序：与「任务类型」列 chip 同一套口径，数据里出现的新类型自动排在后面 */
const KIND_ORDER = ['数据同步', '自动维护', '外部检测', '记录', '台账'];
const STATUS_ORDER = ['全部', '成功', '失败', '未跑'];

/**
 * 本页要看的那批任务：
 * 外部传了 accessId 就只留这个接入自己的任务（路由级任务不显示 —— 它是全局的，不属于任何一家）；
 * 没传就全都要，后面按接入分块展示。
 */
const scopedTasks = computed(() => {
    const wanted = props.accessId;
    if (!wanted) {
        return tasks.value;
    }
    return tasks.value.filter((task) => task.accessId === wanted);
});

/** 是否路由级任务：后端 scope 写 router，或 accessId 为 null（老接口只给 null 时也能认出来） */
function isRouterTask(task) {
    return task.scope === 'router' || task.accessId === null || task.accessId === undefined || task.accessId === '';
}

/** 任务实际类型：空值统一显示成「—」，筛选与表格列一致 */
function kindOf(task) {
    return task.kind || '—';
}

/** 类型分段：全部 + 各类型，带任务数；后端新增类型也不用改页面 */
const kindSegments = computed(() => {
    const counts = new Map();
    for (const task of scopedTasks.value) {
        const kind = kindOf(task);
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    const known = KIND_ORDER.filter((kind) => counts.has(kind));
    const extra = [...counts.keys()].filter((kind) => !KIND_ORDER.includes(kind)).sort();
    const segments = ['全部', ...known, ...extra].map((kind) => ({
        value: kind,
        label: kind,
        count: kind === '全部' ? scopedTasks.value.length : (counts.get(kind) ?? 0)
    }));
    return segments;
});

/** 状态分段：成功 / 失败 / 未跑（lastOk 为 null 表示这一轮还没跑过），带任务数 */
const statusSegments = computed(() => {
    const counts = { 全部: scopedTasks.value.length, 成功: 0, 失败: 0, 未跑: 0 };
    for (const task of scopedTasks.value) {
        if (task.lastOk === true) {
            counts.成功 += 1;
        } else if (task.lastOk === false) {
            counts.失败 += 1;
        } else {
            counts.未跑 += 1;
        }
    }
    return STATUS_ORDER.map((value) => ({ value, label: value, count: counts[value] }));
});

/** 是否叠加了筛选：决定计数文案（共 N 个 / 筛出 X / N）与空态话术 */
const filterActive = computed(
    () => keyword.value.trim() !== '' || kindFilter.value !== '全部' || statusFilter.value !== '全部'
);

/**
 * 筛过的任务清单：类型与状态先过一遍，关键词再匹配
 * 任务名 / 描述 / 详情 / 来源 / 最近失败原话（全部转小写做包含匹配）。
 */
const filteredTasks = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    return scopedTasks.value.filter((task) => {
        if (kindFilter.value !== '全部' && kindOf(task) !== kindFilter.value) {
            return false;
        }
        if (statusFilter.value === '成功' && task.lastOk !== true) {
            return false;
        }
        if (statusFilter.value === '失败' && task.lastOk !== false) {
            return false;
        }
        if (statusFilter.value === '未跑' && (task.lastOk === true || task.lastOk === false)) {
            return false;
        }
        if (kw !== '') {
            const hay = `${task.label ?? ''} ${task.desc ?? ''} ${task.descDetail ?? ''} ${task.source ?? ''} ${task.lastDetail ?? ''}`.toLowerCase();
            if (!hay.includes(kw)) {
                return false;
            }
        }
        return true;
    });
});

/**
 * 任务行的渲染 key：后端给全局唯一的 key；老接口没有 key 时退回「接入 + 任务名」当 key，
 * 只用于 v-for 去重（触发请求仍传 task.key，缺 key 说明后端版本不对，不在页面瞎猜）。
 */
function rowKeyOf(task) {
    return task.key ?? `${task.accessId ?? 'router'}::${task.label}`;
}

/**
 * 分块：路由级任务单独一块，其余按接入归块。
 * 块顺序按数据里首次出现的先后（后端下发顺序即调度注册顺序），路由级永远排第一块。
 * 单接入模式（props.accessId 非空）不分组，返回空数组。
 */
const taskGroups = computed(() => {
    if (props.accessId) {
        return [];
    }
    const routerTasks = [];
    const byAccess = new Map();
    for (const task of filteredTasks.value) {
        if (isRouterTask(task)) {
            routerTasks.push(task);
            continue;
        }
        const id = String(task.accessId);
        if (!byAccess.has(id)) {
            byAccess.set(id, []);
        }
        byAccess.get(id).push(task);
    }
    const groups = [];
    if (routerTasks.length > 0) {
        // 路由级没有接入：title 留空，模板只显示「路由级」标签，不重复写两遍
        groups.push({ key: 'router', accessId: '', title: '', tasks: routerTasks });
    }
    for (const [id, items] of byAccess) {
        // 块名就靠 AccessChip 显示，不再重复写一遍 title
        groups.push({ key: id, accessId: id, title: '', tasks: items });
    }
    return groups;
});

/** 每页任务数：分块展示时块标题也占高度，少放几行，保证一屏不滚 */
const pageSize = computed(() => (props.accessId ? PAGE_SIZE : GROUPED_PAGE_SIZE));

/**
 * 当前页要渲染的行：任务行 + 块标题行。
 * 序号按筛选后清单里的全局位置算（跨页连续）；块标题在本页第一次出现该块时插一行，
 * 一块跨页时下一页会再插一次标题，不至于让读者分不清这行属于哪家。
 * 只有一块时不插标题 —— 单接入部署下那条标题只是白占一行高度。
 */
const pagedRows = computed(() => {
    const size = pageSize.value;
    const start = (page.value - 1) * size;
    const end = start + size;
    const rows = [];
    if (props.accessId) {
        filteredTasks.value.slice(start, end).forEach((task, offset) => {
            rows.push({ type: 'task', key: rowKeyOf(task), task, no: start + offset + 1 });
        });
        return rows;
    }
    const showHead = taskGroups.value.length > 1;
    let index = 0;
    const shownGroups = new Set();
    for (const group of taskGroups.value) {
        for (const task of group.tasks) {
            const no = index;
            index += 1;
            if (no < start || no >= end) {
                continue;
            }
            if (showHead && !shownGroups.has(group.key)) {
                shownGroups.add(group.key);
                rows.push({ type: 'head', key: `head-${group.key}`, group });
            }
            rows.push({ type: 'task', key: rowKeyOf(task), task, no: no + 1 });
        }
    }
    return rows;
});

// 筛选条件一变就回第一页，避免停在空白页
watch([keyword, kindFilter, statusFilter, () => props.accessId], () => {
    page.value = 1;
});

/** 页码夹回有效范围：任务清单变短（或筛得只剩几行）时停到最后一页。 */
function clampPage() {
    const maxPage = Math.max(1, Math.ceil(filteredTasks.value.length / pageSize.value));
    if (page.value > maxPage) {
        page.value = maxPage;
    }
}

async function pull() {
    const seq = requestSeq + 1;
    requestSeq = seq;
    loading.value = true;
    error.value = '';
    try {
        const statePayload = await fetchState();
        // 已经有更新的一轮在跑 / 已跑完 → 丢弃本轮结果
        if (seq !== requestSeq) {
            return;
        }
        tasks.value = Array.isArray(statePayload.tasks) ? statePayload.tasks : [];
        updatedAt.value = Date.now();
        clampPage();
    } catch (e) {
        if (seq !== requestSeq) {
            return;
        }
        error.value = e.message || String(e);
    } finally {
        if (seq === requestSeq) {
            loading.value = false;
        }
    }
}

/** 按钮是否置灰：后端说正在跑，或自己刚点过还没回包。 */
function isBusy(task) {
    return task.running === true || pendingKeys.value.has(rowKeyOf(task));
}

/**
 * 手动触发一个任务：后端只回「有没有启动」，成败看台账（本页 30 秒轮询会刷出来）。
 * 传的是任务行的 key（全局唯一，形如 agent2api::消耗账本同步）—— 任务名在多接入下会重名，
 * 按名字触发会打到第一家去。409 = 后端同一任务正在跑，直接给一句人话。
 */
async function trigger(task) {
    if (isBusy(task)) {
        return;
    }
    // 自动维护 / 外部检测类会真写网关或打真实上游（池维护、模型启停清理、签到、保留积分轮换…），
    // 数据同步类只重拉本地台账；前者先问一句，后者点了就跑
    const kind = kindOf(task);
    if (kind === '自动维护' || kind === '外部检测') {
        const ok = await askConfirm({
            title: `立即跑「${task.label}」？`,
            text: '不等定时，马上跑一轮；成败看本行结果。',
            points: [
                kind === '自动维护'
                    ? '这类任务会写网关（池成员 / 单号通道 / 模型启停 / 签到条目 / 保留积分阈值）'
                    : '这类任务会向真实上游发请求（探测 / 拉目录 / 检测版本）',
                '正在跑同一任务时后端会拒绝（409），不会重复执行'
            ],
            okText: '立即跑',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    const next = new Set(pendingKeys.value);
    next.add(rowKeyOf(task));
    pendingKeys.value = next;
    notice.value = '';
    error.value = '';
    try {
        const result = await runTaskNow(task.key);
        if (result?.started) {
            notice.value = `「${task.label}」已启动，跑完看本行结果`;
        } else if (result?.lastOk) {
            notice.value = `「${task.label}」已跑完，成功`;
        } else {
            notice.value = `「${task.label}」已跑完，失败原因看本行结果`;
        }
        await pull();
    } catch (e) {
        if (e.status === 409) {
            notice.value = `「${task.label}」正在跑，等本轮结束再点`;
        } else {
            error.value = e.message || String(e);
        }
    } finally {
        const done = new Set(pendingKeys.value);
        done.delete(rowKeyOf(task));
        pendingKeys.value = done;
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

/**
 * 任务类型对应的 chip 配色：
 * 数据同步=蓝（只读拉数据）、自动维护=黄（会写网关，醒目）、外部检测=灰（网关之外的源）、记录=绿（写本地台账）。
 */
function kindChipClass(kind) {
    if (kind === '自动维护') {
        return 'warn';
    }
    if (kind === '外部检测') {
        return 'muted';
    }
    if (kind === '记录') {
        return 'ok';
    }
    return 'info';
}

/** 间隔人话：不足 1 分钟显示秒，其余按分 / 小时组合。 */
function fmtInterval(sec) {
    const value = Number(sec);
    if (!Number.isFinite(value) || value <= 0) {
        return '—';
    }
    if (value < 60) {
        return `${value} 秒`;
    }
    if (value < 3600) {
        // 四舍五入到 60 分钟时进位成 1 小时，不写「60 分钟」这种别扭读数
        const minutes = Math.round(value / 60);
        if (minutes >= 60) {
            return '1 小时';
        }
        return `${minutes} 分钟`;
    }
    const hours = Math.floor(value / 3600);
    // 分位向下取整：7199 秒是 1 小时 59 分，不能四舍五入成「1 小时 60 分」
    const minutes = Math.floor((value % 3600) / 60);
    if (minutes === 0) {
        return `${hours} 小时`;
    }
    return `${hours} 小时 ${minutes} 分`;
}
</script>

<template>
    <div class="account-page fit-page tk-page">
        <section class="acct-panel">
            <div class="acct-toolbar tk-toolbar">
                <div class="acct-field">
                    <span class="acct-field-label">搜索</span>
                    <n-input
                        v-model:value="keyword"
                        size="small"
                        clearable
                        placeholder="任务 / 描述 / 来源 / 失败原话"
                        class="acct-search"
                    />
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">任务类型</span>
                    <div class="seg">
                        <button
                            v-for="item in kindSegments"
                            :key="item.value"
                            class="seg-btn"
                            :class="{ active: kindFilter === item.value }"
                            @click="kindFilter = item.value"
                        >
                            {{ item.label }} <b class="seg-count">{{ item.count }}</b>
                        </button>
                    </div>
                </div>
                <div class="acct-field">
                    <span class="acct-field-label">状态</span>
                    <div class="seg">
                        <button
                            v-for="item in statusSegments"
                            :key="item.value"
                            class="seg-btn"
                            :class="{ active: statusFilter === item.value }"
                            @click="statusFilter = item.value"
                        >
                            {{ item.label }} <b class="seg-count">{{ item.count }}</b>
                        </button>
                    </div>
                </div>
                <div class="acct-toolbar-actions">
                    <span class="tk-toolbar-note">
                        {{ filterActive ? `筛出 ${filteredTasks.length} / ${scopedTasks.length} 个任务` : `共 ${scopedTasks.length} 个任务` }}
                    </span>
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="notice" class="tk-alert info">{{ notice }}</div>
            <div v-if="error" class="tk-alert danger">读取失败：{{ error }}</div>

            <section class="tk-section">
                <div class="tk-head">
                    <div class="tk-head-left">
                        <span class="tk-head-icon"><Icon name="calendar" /></span>
                        <span class="tk-title">任务运行情况</span>
                        <span class="tk-sub">下次预计 = 上次跑完 + 间隔；重启后台账从第一轮重新记</span>
                    </div>
                    <span class="tk-count">
                        {{ filterActive ? `${filteredTasks.length} / ${scopedTasks.length}` : scopedTasks.length }} 个任务
                    </span>
                </div>

                <!-- 首轮加载：骨架行 -->
                <div v-if="!updatedAt && loading" class="tk-skeleton" aria-hidden="true">
                    <div v-for="row in 8" :key="row" class="tk-skeleton-row">
                        <span class="sk sk-no"></span>
                        <span class="sk sk-name"></span>
                        <span class="sk sk-kind"></span>
                        <span class="sk sk-desc"></span>
                        <span class="sk sk-num"></span>
                        <span class="sk sk-result"></span>
                    </div>
                </div>

                <!-- 首次就读不到：说明是没读到，不把「读失败」画成「任务还没跑」 -->
                <div v-else-if="!updatedAt && error" class="tk-empty">
                    <span class="tk-empty-icon"><Icon name="clock" /></span>
                    <p>任务台账这次没读到</p>
                    <span>看上方错误提示，点「刷新」重试。</span>
                </div>

                <!-- 空态：图标 + 说明 -->
                <div v-else-if="filteredTasks.length === 0" class="tk-empty">
                    <span class="tk-empty-icon"><Icon name="clock" /></span>
                    <p>{{ scopedTasks.length === 0 ? '任务还没跑过第一轮，等一会儿再来看' : '没有符合筛选条件的任务，换个关键词或点「全部」' }}</p>
                    <span v-if="scopedTasks.length === 0">后端跑完第一轮就有台账了</span>
                </div>

                <div v-else class="fit-scroll tk-scroll">
                    <table class="tk-table">
                        <colgroup>
                            <col class="t-no" />
                            <col class="t-name" />
                            <col class="t-kind" />
                            <col class="t-desc" />
                            <col class="t-source" />
                            <col class="t-interval" />
                            <col class="t-last" />
                            <col class="t-ms" />
                            <col class="t-result" />
                            <col class="t-next" />
                            <col class="t-act" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>序号</th>
                                <th>任务</th>
                                <th>任务类型</th>
                                <th>描述</th>
                                <th>来源</th>
                                <th class="ta-right">间隔</th>
                                <th class="ta-right">上次跑</th>
                                <th class="ta-right">耗时</th>
                                <th>结果</th>
                                <th class="ta-right">下次预计</th>
                                <th>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            <!-- 分块展示：块标题行插在该块第一条任务前面；单接入模式没有标题行 -->
                            <template v-for="row in pagedRows" :key="row.key">
                                <tr v-if="row.type === 'head'" class="tk-group-row">
                                    <td colspan="11">
                                        <div class="tk-group-head">
                                            <AccessChip v-if="row.group.accessId" :access-id="row.group.accessId" />
                                            <span v-else class="tk-group-tag">路由级</span>
                                            <span v-if="row.group.title" class="tk-group-name">{{ row.group.title }}</span>
                                            <span class="tk-group-count">{{ row.group.tasks.length }} 个任务</span>
                                        </div>
                                    </td>
                                </tr>
                                <tr v-else>
                                    <td class="tk-no">{{ row.no }}</td>
                                    <td class="tk-name" :title="row.task.label">{{ row.task.label }}</td>
                                    <td>
                                        <span class="tk-kind" :class="kindChipClass(row.task.kind)">{{ row.task.kind || '—' }}</span>
                                    </td>
                                    <td class="tk-desc" :title="row.task.descDetail || row.task.desc">{{ row.task.descDetail || row.task.desc || '—' }}</td>
                                    <td class="tk-source" :title="row.task.source">{{ row.task.source || '—' }}</td>
                                    <td class="ta-right tk-num">{{ fmtInterval(row.task.intervalSec) }}</td>
                                    <td class="ta-right tk-num">{{ row.task.lastAt ? fmtClock(row.task.lastAt) : '—' }}</td>
                                    <td class="ta-right tk-num" :title="fmtDurationTitle(row.task.lastMs)">{{ fmtDuration(row.task.lastMs) }}</td>
                                    <td>
                                        <span v-if="row.task.lastOk === null" class="tk-state muted">—</span>
                                        <span v-else-if="row.task.lastOk" class="tk-state ok"><i class="chip-dot"></i>成功</span>
                                        <span v-else class="tk-state danger" :title="row.task.lastDetail"><i class="chip-dot"></i>失败</span>
                                    </td>
                                    <td class="ta-right tk-num">{{ row.task.nextAt ? fmtClock(row.task.nextAt) : '—' }}</td>
                                    <td>
                                        <!-- manual=false 的行没有手动触发入口：不渲染按钮，只给一句说明 -->
                                        <button
                                            v-if="row.task.manual !== false"
                                            class="btn small"
                                            :disabled="isBusy(row.task)"
                                            :title="row.task.running ? '这个任务正在跑' : '不等间隔，马上跑一轮（成败看本行结果）'"
                                            @click="trigger(row.task)"
                                        >{{ isBusy(row.task) ? '跑着…' : '立即跑' }}</button>
                                        <span v-else class="tk-no-run" title="后台常驻轮询，没有手动触发入口">常驻轮询</span>
                                    </td>
                                </tr>
                            </template>
                        </tbody>
                    </table>
                </div>

                <div class="fit-pager">
                    <SimplePager v-model:page="page" :page-size="pageSize" :total="filteredTasks.length" unit="个任务" />
                </div>
            </section>

            <div class="acct-footer">
                <span class="footer-note">每 30 秒自动刷新 · 「立即跑」不等间隔，成败看本行结果</span>
                <span class="footer-note">失败原话去「任务失败记录」页看</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 工具条 ───────────────────────────────────────────── */
/* 底色交给全局 .acct-toolbar 的浅色渐变（本页不再盖成纯白） */
.tk-toolbar {
    padding: 8px 14px;
    gap: 12px;
}

.tk-toolbar-note {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* ── 提示条 ───────────────────────────────────────────── */
.tk-alert {
    margin: 8px 14px 0;
    padding: 7px 10px;
    border: 1px solid #f5ddb0;
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    color: #92400e;
    font-size: 12px;
}

.tk-alert.info {
    border-color: #c4e5f8;
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    color: #0369a1;
}

.tk-alert.danger {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
}

/* ── 分区 ─────────────────────────────────────────────── */
.tk-section {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    margin: 0;
}

.tk-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px 8px;
    flex-shrink: 0;
}

.tk-head-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

/* 分区图标：品牌软底小方块，与卡片头 / 空态图标同一套口径 */
.tk-head-icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: 1px solid #e0e7ff;
    border-radius: var(--radius-xs);
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 0 0 3px rgba(79, 70, 229, 0.05);
}

.tk-head-icon :deep(.nav-icon) {
    width: 13px;
    height: 13px;
    flex: 0 0 13px;
    opacity: 1;
}

.tk-title {
    flex: none;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.tk-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--muted);
}

.tk-count {
    flex: none;
    padding: 1px 9px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--text-soft);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
}

/* ── 表格 ─────────────────────────────────────────────── */
.tk-scroll {
    flex: 1;
    min-height: 0;
    margin: 0 16px 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    overflow: auto;
}

.tk-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
}

/* 列宽按百分比：宽屏不把「描述」拉成一条长空白带，窄屏各列一起收 */
.tk-table col.t-no {
    width: 4%;
}

.tk-table col.t-name {
    width: 9%;
}

.tk-table col.t-kind {
    width: 7%;
}

.tk-table col.t-desc {
    width: 26%;
}

.tk-table col.t-source {
    width: 12%;
}

.tk-table col.t-interval {
    width: 6%;
}

.tk-table col.t-last {
    width: 8%;
}

.tk-table col.t-ms {
    width: 6%;
}

.tk-table col.t-result {
    width: 7%;
}

.tk-table col.t-next {
    width: 9%;
}

.tk-table col.t-act {
    width: 6%;
}

.tk-table th {
    height: 34px;
    padding: 0 10px;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    letter-spacing: 0.04em;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    white-space: nowrap;
    text-align: left;
    position: sticky;
    top: 0;
    z-index: 2;
}

.tk-table th.ta-right {
    text-align: right;
}

.tk-table td {
    height: 40px;
    padding: 6px 10px;
    font-size: 12.5px;
    color: var(--text-soft);
    border-bottom: 1px solid var(--line);
    vertical-align: middle;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.tk-table tbody tr:hover td {
    background: #f3f7ff;
}

.tk-table tbody tr:last-child td {
    border-bottom: 0;
}

/* ── 接入分块标题行 ──────────────────────────────────── */
/* 标题行横跨整表：浅底 + 上边框，像表格里的一条分隔带；不受 hover 高亮影响 */
.tk-table tbody tr.tk-group-row td {
    height: 30px;
    padding: 0 10px;
    background: linear-gradient(180deg, #f8faff 0%, #f1f4fd 100%);
    border-bottom: 1px solid var(--line);
}

.tk-table tbody tr.tk-group-row:hover td {
    background: linear-gradient(180deg, #f8faff 0%, #f1f4fd 100%);
}

/* 分块首格一条品牌细脊：扫读时一眼分出「这块是哪家接入」 */
.tk-table tbody tr.tk-group-row td:first-child {
    box-shadow: inset 2px 0 0 rgba(79, 70, 229, 0.35);
}

.tk-group-head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

/* 路由级任务没有接入，用中性小胶囊占位，和 AccessChip 视觉一致 */
.tk-group-tag {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--panel);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.tk-group-name {
    flex: none;
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
}

.tk-group-count {
    flex: none;
    color: var(--faint);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
}

.tk-table td.ta-right {
    text-align: right;
}

.tk-no {
    color: var(--faint);
    font-family: var(--font-mono);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
}

.tk-name {
    font-weight: 600;
    color: var(--text);
}

.tk-num {
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
}

.tk-desc,
.tk-source {
    color: var(--muted);
    font-size: 12px;
}

/* 没有手动入口的任务：操作列给一句灰字，不留空白也不给假按钮 */
.tk-no-run {
    color: var(--faint);
    font-size: 11.5px;
    white-space: nowrap;
}

/* 任务类型 / 状态胶囊：软底 + 细边 + 顶部内高光，文字始终带标签（不只靠颜色区分） */
.tk-kind,
.tk-state {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 20px;
    padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8);
}

.tk-kind.info {
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    border-color: #c4e5f8;
    color: #0369a1;
}

.tk-kind.warn {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.tk-kind.ok {
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    border-color: #c6ead8;
    color: #047857;
}

.tk-kind.muted {
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    border-color: #e2e7f1;
    color: var(--muted);
}

.tk-state.ok {
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    border-color: #c6ead8;
    color: #047857;
}

.tk-state.ok .chip-dot {
    box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.14);
}

.tk-state.danger {
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    border-color: #f6c9c9;
    color: #b91c1c;
}

.tk-state.danger .chip-dot {
    box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.14);
}

.tk-state.muted {
    background: transparent;
    border-color: transparent;
    color: var(--faint);
    box-shadow: none;
}

/* ── 空态 / 骨架 ─────────────────────────────────────── */
.tk-page .acct-panel .tk-empty {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 24px;
    text-align: center;
    color: var(--muted);
    background-image: radial-gradient(360px 160px at 50% 30%, rgba(79, 70, 229, 0.055) 0%, rgba(79, 70, 229, 0) 70%);
}

.tk-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    margin-bottom: 2px;
    border: 1px solid #e0e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.05),
        0 10px 22px -14px rgba(79, 70, 229, 0.5);
}

.tk-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.tk-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.tk-empty span {
    font-size: 12px;
}

.tk-skeleton {
    flex: 1;
    min-height: 0;
    padding: 0 16px 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.tk-skeleton-row {
    display: flex;
    align-items: center;
    gap: 16px;
    height: 40px;
    padding: 0 14px;
    border: 1px solid #e6ebf5;
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #ffffff 0%, #fbfcff 100%);
}

/* 骨架：浅底 + 一道横向流光，不再整块灰闪 */
.sk {
    position: relative;
    display: block;
    height: 10px;
    overflow: hidden;
    border-radius: 999px;
    background: #e9edf6;
}

.sk::after {
    content: '';
    position: absolute;
    inset: 0;
    background: linear-gradient(90deg, rgba(247, 250, 255, 0) 0%, rgba(247, 250, 255, 0.95) 50%, rgba(247, 250, 255, 0) 100%);
    transform: translateX(-100%);
    animation: tk-sk-sheen 1.5s ease-in-out infinite;
}

.sk-no {
    width: 24px;
}

.sk-name {
    width: 100px;
}

.sk-kind {
    width: 62px;
}

.sk-desc {
    flex: 1;
}

.sk-num {
    width: 58px;
}

.sk-result {
    width: 54px;
}

@keyframes tk-sk-sheen {
    0% {
        transform: translateX(-100%);
    }

    60%,
    100% {
        transform: translateX(100%);
    }
}

/* 系统要求减少动态效果时：流光停住、只留静态骨架 */
@media (prefers-reduced-motion: reduce) {
    .sk::after {
        animation: none;
        opacity: 0;
    }
}

:deep(.simple-pager) {
    padding: 4px 16px 8px;
}
</style>
