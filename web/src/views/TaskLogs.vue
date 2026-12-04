<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput } from 'naive-ui';
import { fetchTaskFails } from '../api.js';
import { fmtClock } from '../format.js';
import SimplePager from '../components/SimplePager.vue';

/**
 * 定时任务日志页（只读）：后台定时任务失败记录。
 * 数据落 MySQL 的 router_task_fail 表，跨重启可查；一次取最近 500 条，本地搜索 + 分页。
 * 每 30 秒自动刷新；刷新后页码自动夹回有效范围。
 */
const REFRESH_MS = 30000;
const PAGE_SIZE = 20;

const fails = ref([]);
const keyword = ref('');
const page = ref(1);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;

/** 搜索后的失败行：同时匹配任务名与失败原话。 */
const filtered = computed(() => {
    const kw = keyword.value.trim().toLowerCase();
    if (!kw) {
        return fails.value;
    }
    return fails.value.filter((fail) => `${fail.task ?? ''} ${fail.message ?? ''}`.toLowerCase().includes(kw));
});

/** 当前页的行。 */
const paged = computed(() => filtered.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));

/** 页码夹回有效范围：数据变少时停到最后一页。 */
function clampPage() {
    const maxPage = Math.max(1, Math.ceil(filtered.value.length / PAGE_SIZE));
    if (page.value > maxPage) {
        page.value = maxPage;
    }
}

// 搜索一变，回到第一页
watch(keyword, () => {
    page.value = 1;
});

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        fails.value = await fetchTaskFails(500);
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
                        placeholder="任务 / 失败原话…"
                        class="acct-search"
                    />
                </div>
                <span class="muted-text acct-toolbar-note">
                    失败写数据库 router_task_fail 表 · 同一错误连着失败只记一条 · 新的在前 · 只显示最近 500 条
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
                        <div class="plan-pool-badge">败</div>
                        <div>
                            <div class="channel-name">最近失败</div>
                            <div class="channel-id">数据库留底，跨重启可查；同一错误连续失败只在第一轮记一条</div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status" :class="fails.length > 0 ? 'warn' : 'ok'">
                            <i class="chip-dot"></i>{{ fails.length }} 条
                        </span>
                    </div>
                </div>
                <div class="fit-scroll">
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
                            <tr v-for="(fail, index) in paged" :key="index">
                                <td>{{ fail.at || '—' }}</td>
                                <td>{{ fail.task || '—' }}</td>
                                <td class="task-detail" :title="fail.message">{{ fail.message || '—' }}</td>
                            </tr>
                            <tr v-if="paged.length === 0">
                                <td colspan="3" class="muted-text">{{ fails.length === 0 ? '还没有失败记录' : '没有匹配的记录' }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div class="fit-pager">
                    <SimplePager v-model:page="page" :page-size="PAGE_SIZE" :total="filtered.length" unit="条" />
                </div>
            </section>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 30 秒自动刷新</span>
                <span class="footer-note">失败原话在数据库 router_task_fail 表</span>
            </div>
        </section>
    </div>
</template>
