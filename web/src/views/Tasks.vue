<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchState } from '../api.js';
import { fmtClock, fmtDuration, fmtDurationTitle } from '../format.js';
import SimplePager from '../components/SimplePager.vue';

/**
 * 定时任务页（只读）：后台各定时任务跑得怎么样。
 * 运行台账在后端内存里（重启后从第一轮重新记）；失败历史独立到「定时任务日志」页。
 */
const REFRESH_MS = 30000;
const PAGE_SIZE = 20;

const tasks = ref([]);
const page = ref(1);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;

/** 当前页的任务行。 */
const pagedTasks = computed(() => tasks.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));

/** 页码夹回有效范围：任务清单变短时停到最后一页。 */
function clampPage() {
    const maxPage = Math.max(1, Math.ceil(tasks.value.length / PAGE_SIZE));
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
    <div class="account-page tasks-fill">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    每个任务按各自的间隔自动跑；失败记录去「定时任务日志」页看
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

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
                        <span class="chip status info"><i class="chip-dot"></i>{{ tasks.length }} 个任务</span>
                    </div>
                </div>
                <table class="plan-table settings-task-table">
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
                        </tr>
                        <tr v-if="tasks.length === 0">
                            <td colspan="10" class="muted-text">任务还没跑过第一轮，等一会儿再来看</td>
                        </tr>
                    </tbody>
                </table>
                <SimplePager v-model:page="page" :page-size="PAGE_SIZE" :total="tasks.length" unit="个任务" />
            </section>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 30 秒自动刷新</span>
                <span class="footer-note">失败原话去「定时任务日志」页看</span>
            </div>
        </section>
    </div>
</template>
