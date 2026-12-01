<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchState, fetchTaskFails } from '../api.js';
import { fmtClock, fmtDuration, fmtDurationTitle } from '../format.js';

/**
 * 定时任务页（只读）：后台各同步任务跑得怎么样、最近失败记录。
 * 运行台账在后端内存里（重启后从第一轮重新记）；
 * 失败历史写 MySQL 的 router_task_fail 表，跨重启可查。
 */
const REFRESH_MS = 30000;

const tasks = ref([]);
const fails = ref([]);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        // fetchTaskFails 内部吞错返回空表，失败历史拿不到也不挡任务台账
        const [statePayload, failRows] = await Promise.all([fetchState(), fetchTaskFails()]);
        tasks.value = Array.isArray(statePayload.tasks) ? statePayload.tasks : [];
        fails.value = failRows;
        updatedAt.value = Date.now();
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
    <div class="account-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    每个任务按各自的间隔自动跑；失败写数据库 router_task_fail 表留底，同一错误连着失败只记一条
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
                        <col class="t-name" />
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
                            <th>任务</th>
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
                        <tr v-for="task in tasks" :key="task.label">
                            <td>{{ task.label }}</td>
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
                            <td colspan="8" class="muted-text">任务还没跑过第一轮，等一会儿再来看</td>
                        </tr>
                    </tbody>
                </table>
            </section>

            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">败</div>
                        <div>
                            <div class="channel-name">最近失败</div>
                            <div class="channel-id">数据库留底，跨重启可查；新的在前</div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status" :class="fails.length > 0 ? 'warn' : 'ok'">
                            <i class="chip-dot"></i>{{ fails.length }} 条
                        </span>
                    </div>
                </div>
                <table class="plan-table settings-task-table">
                    <colgroup>
                        <col class="t-time" />
                        <col class="t-task" />
                        <col class="t-reason" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>时刻</th>
                            <th>任务</th>
                            <th>失败原话</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="(fail, index) in fails" :key="index">
                            <td>{{ fail.at || '—' }}</td>
                            <td>{{ fail.task || '—' }}</td>
                            <td class="task-detail" :title="fail.message">{{ fail.message || '—' }}</td>
                        </tr>
                        <tr v-if="fails.length === 0">
                            <td colspan="3" class="muted-text">还没有失败记录</td>
                        </tr>
                    </tbody>
                </table>
            </section>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 30 秒自动刷新</span>
                <span class="footer-note">失败原话在数据库 router_task_fail 表</span>
            </div>
        </section>
    </div>
</template>
