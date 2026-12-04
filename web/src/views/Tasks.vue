<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import { fetchState, runTaskNow } from '../api.js';
import { fmtClock, fmtDuration, fmtDurationTitle } from '../format.js';
import SimplePager from '../components/SimplePager.vue';

/**
 * 定时任务页：后台各定时任务跑得怎么样，也可以手动催一次。
 * 运行台账在后端内存里（重启后从第一轮重新记）；失败历史独立到「定时任务日志」页。
 */
const REFRESH_MS = 30000;
/** 每页任务数：一屏放得下 15 行，1080p 不滚、720 窗口卡片内滚 */
const PAGE_SIZE = 15;

const tasks = ref([]);
const page = ref(1);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
const notice = ref('');
/** 正在提交手动触发的任务名：按钮置灰，防连点（后端也有一把锁，这里只是手感） */
const pendingLabels = ref(new Set());
let timer = null;

/** 筛选条件：关键词 + 任务类型 + 运行状态，三者取交集 */
const keyword = ref('');
const kindFilter = ref('全部');
const statusFilter = ref('全部');

/** 任务类型的展示顺序：与「任务类型」列 chip 同一套口径，数据里出现的新类型自动排在后面 */
const KIND_ORDER = ['数据同步', '自动维护', '外部检测', '记录', '台账'];
const STATUS_ORDER = ['全部', '成功', '失败', '未跑'];

/** 任务实际类型：空值统一显示成「—」，筛选与表格列一致 */
function kindOf(task) {
    return task.kind || '—';
}

/** 类型分段：全部 + 各类型，带任务数；后端新增类型也不用改页面 */
const kindSegments = computed(() => {
    const counts = new Map();
    for (const task of tasks.value) {
        const kind = kindOf(task);
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    const known = KIND_ORDER.filter((kind) => counts.has(kind));
    const extra = [...counts.keys()].filter((kind) => !KIND_ORDER.includes(kind)).sort();
    const segments = ['全部', ...known, ...extra].map((kind) => ({
        value: kind,
        label: kind,
        count: kind === '全部' ? tasks.value.length : (counts.get(kind) ?? 0)
    }));
    return segments;
});

/** 状态分段：成功 / 失败 / 未跑（lastOk 为 null 表示这一轮还没跑过），带任务数 */
const statusSegments = computed(() => {
    const counts = { 全部: tasks.value.length, 成功: 0, 失败: 0, 未跑: 0 };
    for (const task of tasks.value) {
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
    return tasks.value.filter((task) => {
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

/** 当前页的任务行（从筛选后的清单切页） */
const pagedTasks = computed(() => filteredTasks.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));

// 筛选条件一变就回第一页，避免停在空白页
watch([keyword, kindFilter, statusFilter], () => {
    page.value = 1;
});

/** 页码夹回有效范围：任务清单变短（或筛得只剩几行）时停到最后一页。 */
function clampPage() {
    const maxPage = Math.max(1, Math.ceil(filteredTasks.value.length / PAGE_SIZE));
    if (page.value > maxPage) {
        page.value = maxPage;
    }
}

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const statePayload = await fetchState();
        tasks.value = Array.isArray(statePayload.tasks) ? statePayload.tasks : [];
        updatedAt.value = Date.now();
        clampPage();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

/** 按钮是否置灰：后端说正在跑，或自己刚点过还没回包。 */
function isBusy(task) {
    return task.running === true || pendingLabels.value.has(task.label);
}

/**
 * 手动触发一个任务：后端只回「有没有启动」，成败看台账（本页 30 秒轮询会刷出来）。
 * 409 = 后端同一任务正在跑，直接给一句人话。
 */
async function trigger(task) {
    if (isBusy(task)) {
        return;
    }
    const next = new Set(pendingLabels.value);
    next.add(task.label);
    pendingLabels.value = next;
    notice.value = '';
    error.value = '';
    try {
        const result = await runTaskNow(task.label);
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
        const done = new Set(pendingLabels.value);
        done.delete(task.label);
        pendingLabels.value = done;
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
        return `${Math.round(value / 60)} 分钟`;
    }
    const hours = Math.floor(value / 3600);
    const minutes = Math.round((value % 3600) / 60);
    if (minutes === 0) {
        return `${hours} 小时`;
    }
    return `${hours} 小时 ${minutes} 分`;
}
</script>

<template>
    <div class="account-page fit-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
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
                    <span class="muted-text acct-toolbar-note">
                        {{ filterActive ? `筛出 ${filteredTasks.length} / ${tasks.length} 个任务` : `共 ${tasks.length} 个任务` }}
                    </span>
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="notice" class="plan-notice info">{{ notice }}</div>
            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}</div>

            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">任</div>
                        <div>
                            <div class="channel-name">任务运行情况</div>
                            <div class="channel-id">下次预计 = 上次跑完 + 间隔；重启后台账从第一轮重新记</div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status info"><i class="chip-dot"></i>{{ filterActive ? `${filteredTasks.length} / ${tasks.length}` : tasks.length }} 个任务</span>
                    </div>
                </div>
                <div class="fit-scroll">
                    <table class="plan-table settings-task-table tasks-table">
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
                                <th>间隔</th>
                                <th>上次跑</th>
                                <th>耗时</th>
                                <th>结果</th>
                                <th>下次预计</th>
                                <th>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(task, index) in pagedTasks" :key="task.label">
                                <td class="task-no">{{ (page - 1) * PAGE_SIZE + index + 1 }}</td>
                                <td>{{ task.label }}</td>
                                <td>
                                    <span class="chip" :class="kindChipClass(task.kind)">{{ task.kind || '—' }}</span>
                                </td>
                                <td class="task-desc" :title="task.descDetail || task.desc">{{ task.descDetail || task.desc || '—' }}</td>
                                <td class="task-source" :title="task.source">{{ task.source || '—' }}</td>
                                <td>{{ fmtInterval(task.intervalSec) }}</td>
                                <td>{{ task.lastAt ? fmtClock(task.lastAt) : '—' }}</td>
                                <td class="num" :title="fmtDurationTitle(task.lastMs)">{{ fmtDuration(task.lastMs) }}</td>
                                <td>
                                    <span v-if="task.lastOk === null" class="muted-text">—</span>
                                    <span v-else-if="task.lastOk" class="chip status ok"><i class="chip-dot"></i>成功</span>
                                    <span v-else class="chip status danger" :title="task.lastDetail"><i class="chip-dot"></i>失败</span>
                                </td>
                                <td>{{ task.nextAt ? fmtClock(task.nextAt) : '—' }}</td>
                                <td>
                                    <button
                                        class="btn small"
                                        :disabled="isBusy(task)"
                                        :title="task.running ? '这个任务正在跑' : '不等间隔，马上跑一轮（成败看本行结果）'"
                                        @click="trigger(task)"
                                    >{{ isBusy(task) ? '跑着…' : '立即跑' }}</button>
                                </td>
                            </tr>
                            <tr v-if="tasks.length === 0">
                                <td colspan="11" class="muted-text task-empty">任务还没跑过第一轮，等一会儿再来看</td>
                            </tr>
                            <tr v-else-if="pagedTasks.length === 0">
                                <td colspan="11" class="muted-text task-empty">没有符合筛选条件的任务，换个关键词或点「全部」</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div class="fit-pager">
                    <SimplePager v-model:page="page" :page-size="PAGE_SIZE" :total="filteredTasks.length" unit="个任务" />
                </div>
            </section>

            <div class="acct-footer">
                <span class="footer-note">每 30 秒自动刷新 · 「立即跑」不等间隔，成败看本行结果</span>
                <span class="footer-note">失败原话去「定时任务日志」页看</span>
            </div>
        </section>
    </div>
</template>
