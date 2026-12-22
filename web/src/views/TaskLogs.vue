<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import Icon from '../components/Icon.vue';
import AccessChip from '../components/AccessChip.vue';
import { fetchTaskFails } from '../api.js';
import { accessIdOfRow, accessLabelOf } from '../composables/useChannelMeta.js';
import { fmtClock } from '../format.js';
import SimplePager from '../components/SimplePager.vue';

/**
 * 定时任务日志页（只读）：后台定时任务失败记录。
 * 数据落 MySQL 的 router_task_fail 表，跨重启可查；一次取最近 200 条，本地搜索 + 分页。
 * 每 30 秒自动刷新；刷新后页码自动夹回有效范围。
 *
 * 多接入（2026-12-08）：每行带 accessId（历史行后端兜底成 'agent2api'），
 * 顶部可按接入筛选 —— 筛选走接口参数，切接入等于换一份数据。
 */
const REFRESH_MS = 30000;
const PAGE_SIZE = 20;
/** 接口每次最多回 200 条（后端 limit 夹取上限），页面按这个上限取与说明 */
const FETCH_LIMIT = 200;

/** 锁定接入（各接入自己的页面传 accessId）：传了就把筛选钉死在这一家、隐藏切换 */
const props = defineProps({
    accessId: { type: String, default: '' }
});

const fails = ref([]);
const keyword = ref('');
const page = ref(1);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
/** 接入筛选：'all' = 全部（接口参数传空串）；其余是接入 id */
const accessFilter = ref(props.accessId || 'all');
/**
 * 见过的接入 id（累加，不因筛选而缩水）：筛选后接口只回一家的行，
 * 若选项只按当前行生成，选了 zcode2api 就再没有 agent2api 可切 —— 选项会塌成一个。
 */
const knownAccessIds = ref(new Set());
/**
 * 筛选下拉的可选项：全部 + 见过的接入。
 * 不写死接入清单 —— 新增接入时页面不用跟着改；某家一条失败都没有就不占一个空选项。
 */
const accessOptions = computed(() => {
    const options = [{ value: 'all', label: '全部接入' }];
    for (const id of knownAccessIds.value) {
        options.push({ value: id, label: accessLabelOf(id) });
    }
    return options;
});
let timer = null;
/**
 * 切接入筛选会立刻重拉，定时轮询也可能同时有一份在跑：慢的旧响应回来得晚会把新筛的数据盖掉。
 * 用序号只接受最新一轮的结果。
 */
let requestSeq = 0;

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

// 切接入筛选：回第一页并重拉（接口按接入过滤，本地不再二次筛）
watch(accessFilter, () => {
    page.value = 1;
    pull();
});

async function pull() {
    const seq = requestSeq + 1;
    requestSeq = seq;
    loading.value = true;
    error.value = '';
    try {
        // 'all' 是页面自己的「不筛」哨兵值，接口只认空串表示全部
        const accessId = accessFilter.value === 'all' ? '' : accessFilter.value;
        const rows = await fetchTaskFails(FETCH_LIMIT, accessId);
        // 已经有更新的一轮在跑 / 已跑完 → 丢弃本轮结果（否则会显示另一家接入的行）
        if (seq !== requestSeq) {
            return;
        }
        fails.value = rows;
        // 记住出现过的接入：切到某一家后选项表不会塌成一项，随时能切回「全部」
        const next = new Set(knownAccessIds.value);
        for (const fail of fails.value) {
            next.add(accessIdOfRow(fail));
        }
        knownAccessIds.value = next;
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
    <div class="account-page fit-page tl-page">
        <section class="acct-panel">
            <div class="acct-toolbar tl-toolbar">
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
                <!-- 接入筛选：只出现过的接入满两家才显示（单接入时这一栏只是噪音；锁定接入的页面不出现） -->
                <div v-if="!accessId && knownAccessIds.size > 1" class="acct-field">
                    <span class="acct-field-label">接入</span>
                    <n-select
                        v-model:value="accessFilter"
                        :options="accessOptions"
                        size="small"
                        class="tl-access-select"
                    />
                </div>
                <span class="tl-toolbar-note">
                    <span class="ro-chip"><Icon name="eye" />只读</span>
                    失败写数据库的失败台账表（router_task_fail） · 同一错误连着失败只记一条 · 新的在前 · 只显示最近 200 条
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="tl-alert danger">读取失败：{{ error }}</div>

            <section class="tl-section">
                <div class="tl-head">
                    <div class="tl-head-left">
                        <span class="tl-head-icon"><Icon name="list" /></span>
                        <span class="tl-title">最近失败</span>
                        <span class="tl-sub">数据库留底，跨重启可查；同一错误连续失败只在第一轮记一条</span>
                    </div>
                    <span class="tl-count" :class="fails.length > 0 ? 'warn' : 'ok'">
                        <i class="chip-dot"></i>{{ fails.length }} 条
                    </span>
                </div>

                <!-- 首轮加载：骨架行 -->
                <div v-if="!updatedAt && loading" class="tl-skeleton" aria-hidden="true">
                    <div v-for="row in 8" :key="row" class="tl-skeleton-row">
                        <span class="sk sk-time"></span>
                        <span class="sk sk-access"></span>
                        <span class="sk sk-task"></span>
                        <span class="sk sk-reason"></span>
                    </div>
                </div>

                <!-- 空态：图标 + 说明（选了某个接入时话术跟着换，别让人以为全局都没失败） -->
                <div v-else-if="paged.length === 0" class="tl-empty">
                    <span class="tl-empty-icon"><Icon name="list" /></span>
                    <p>{{ fails.length === 0 ? (accessFilter === 'all' ? '还没有失败记录' : '这个接入还没有失败记录') : '没有匹配的记录' }}</p>
                    <span>{{ fails.length === 0 ? '定时任务都跑得顺，失败时才会在这里留底' : '换个关键词再找找' }}</span>
                </div>

                <div v-else class="fit-scroll tl-scroll">
                    <table class="tl-table">
                        <colgroup>
                            <col class="t-time" />
                            <col class="t-access" />
                            <col class="t-task" />
                            <col class="t-reason" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>时刻</th>
                                <th>接入</th>
                                <th>任务</th>
                                <th>失败原话</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(fail, index) in paged" :key="index">
                                <td class="tl-time">{{ fail.at || '—' }}</td>
                                <td><AccessChip :access-id="accessIdOfRow(fail)" /></td>
                                <td class="tl-task">{{ fail.task || '—' }}</td>
                                <td class="tl-reason" :title="fail.message">{{ fail.message || '—' }}</td>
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
                <span class="footer-note">失败原话在数据库的失败台账表（router_task_fail）</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 工具条 ───────────────────────────────────────────── */
/* 底色交给全局 .acct-toolbar 的浅色渐变（本页不再盖成纯白） */
.tl-toolbar {
    padding: 8px 14px;
}

/* 只读徽标：品牌软底细边，与本组只读页同一口径（本页复用全局 .ro-chip 的类名） */
.ro-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex: none;
    height: 18px;
    padding: 0 8px;
    border: 1px solid #c7d2fe;
    border-radius: 99px;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    letter-spacing: 0.02em;
    white-space: nowrap;
    vertical-align: middle;
}

.ro-chip :deep(.nav-icon) {
    width: 11px;
    height: 11px;
    flex: 0 0 11px;
    opacity: 1;
}

.tl-toolbar-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
    font-size: 11.5px;
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 接入下拉：比搜索框窄一点，只放一枚接入名 */
.tl-access-select {
    width: 140px;
}

.tl-alert {
    margin: 8px 14px 0;
    padding: 7px 10px;
    border: 1px solid #f6c9c9;
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
    font-size: 12px;
}

/* ── 分区 ─────────────────────────────────────────────── */
.tl-section {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    margin: 0;
}

.tl-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px 8px;
    flex-shrink: 0;
}

.tl-head-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

/* 分区图标：品牌软底小方块，与任务页 / 空态图标同一套口径 */
.tl-head-icon {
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

.tl-head-icon :deep(.nav-icon) {
    width: 13px;
    height: 13px;
    flex: 0 0 13px;
    opacity: 1;
}

.tl-title {
    flex: none;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.tl-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--muted);
}

.tl-count {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.tl-count.warn {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.tl-count.ok {
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    border-color: #c6ead8;
    color: #047857;
}

/* ── 表格 ─────────────────────────────────────────────── */
.tl-scroll {
    flex: 1;
    min-height: 0;
    margin: 0 16px 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    overflow: auto;
}

.tl-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
}

.tl-table col.t-time {
    width: 13%;
}

/* 接入列只放一枚小胶囊，给窄一点 */
.tl-table col.t-access {
    width: 10%;
}

.tl-table col.t-task {
    width: 15%;
}

.tl-table col.t-reason {
    width: 62%;
}

.tl-table th {
    height: 34px;
    padding: 0 12px;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    letter-spacing: 0.04em;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    text-align: left;
    white-space: nowrap;
    position: sticky;
    top: 0;
    z-index: 2;
}

.tl-table td {
    height: 40px;
    padding: 6px 12px;
    font-size: 12.5px;
    color: var(--text-soft);
    border-bottom: 1px solid var(--line);
    vertical-align: middle;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.tl-table tbody tr:hover td {
    background: #f3f7ff;
}

.tl-table tbody tr:last-child td {
    border-bottom: 0;
}

.tl-time {
    color: var(--muted);
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
}

.tl-task {
    font-weight: 600;
    color: var(--text);
}

.tl-reason {
    /* 失败原话用深一档红：#dc2626 在 12px 正文上不到 4.5:1 */
    color: #b91c1c;
    font-size: 12px;
}

/* ── 空态 / 骨架 ─────────────────────────────────────── */
.tl-page .acct-panel .tl-empty {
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

.tl-empty-icon {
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

.tl-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.tl-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.tl-empty span {
    font-size: 12px;
}

.tl-skeleton {
    flex: 1;
    min-height: 0;
    padding: 0 16px 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.tl-skeleton-row {
    display: flex;
    align-items: center;
    gap: 20px;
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
    animation: tl-sk-sheen 1.5s ease-in-out infinite;
}

.sk-time {
    width: 110px;
}

.sk-access {
    width: 68px;
}

.sk-task {
    width: 110px;
}

.sk-reason {
    flex: 1;
}

@keyframes tl-sk-sheen {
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
