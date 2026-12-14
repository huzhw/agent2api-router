<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from '../components/Icon.vue';
import RepoLink from '../components/RepoLink.vue';
import { fetchIterLog } from '../api.js';
import { fmtClock } from '../format.js';
import { repoLinksOf } from '../accessRepos.js';

/**
 * 更新日志页：只读展示仓库根 CHANGELOG.md 里的版本记录。
 * - CHANGELOG.md 由 scripts/gen-changelog.mjs 在构建时从 git 提交记录自动生成，跟代码一起提交；
 * - 本页不收录、不删除，只把版本段（版本号 / 日期 / 条目 / 来源提交）渲染出来；
 * - 文件缺失或格式跑偏时，后端把问题连同行号回给页面，页面顶部指明第几行；
 * - 页面同时给其他部署实例写清更新步骤（git pull → 构建 → 重启）。
 *
 * 版面：版本卡片列表（版本号 / 日期 / 最新徽章 / 条目），
 * 顶部一行工具栏，更新步骤收成一张说明卡。
 */
const REFRESH_MS = 30000;

/** 更新日志页固定展示 Agent2API 网关仓库 + Router 仓库（与左下角同一份清单） */
const repoLinks = repoLinksOf('agent2api');

const list = ref([]);
const version = ref('');
const problems = ref([]);
const loading = ref(false);
const error = ref('');
const updatedAt = ref(0);
let timer = null;
/**
 * 轮询与手动刷新可能叠起来：慢的旧响应回来得晚会把新列表盖掉。
 * 用序号只接受最新一轮的结果。
 */
let requestSeq = 0;

/** 拉列表：请求失败只覆盖 error；文件格式问题走 problems，不混进 error。 */
async function pull() {
    const seq = requestSeq + 1;
    requestSeq = seq;
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchIterLog();
        if (seq !== requestSeq) {
            return;
        }
        list.value = Array.isArray(payload?.list) ? payload.list : [];
        version.value = payload?.version || '';
        problems.value = Array.isArray(payload?.problems) ? payload.problems : [];
        updatedAt.value = Date.now();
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

/** 列表条数合计：卡片头右侧的小计数。 */
const totalItems = computed(() => list.value.reduce((sum, item) => sum + (item.count ?? 0), 0));

/** 格式问题拼成一句话：带行号的指明第几行，文件缺失的不带行号。 */
const problemText = computed(() => problems.value
    .map((item) => {
        if (item.line > 0) {
            return `第 ${item.line} 行：${item.message}`;
        }
        return item.message;
    })
    .join('；'));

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
    <div class="account-page fit-page iter-page">
        <section class="acct-panel">
            <div class="acct-toolbar iter-toolbar">
                <span class="iter-toolbar-note">
                    <span class="ro-chip"><Icon name="eye" />只读</span>
                    版本记录来自仓库 CHANGELOG.md：构建时由 git 提交记录自动生成，不用手动维护
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">
                        当前版本 <b class="iter-ver-now">{{ version || '—' }}</b> · 更新于 {{ fmtClock(updatedAt) }}
                    </span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="iter-error">{{ error }}</div>
            <div v-else-if="problemText" class="iter-error">CHANGELOG.md 有问题：{{ problemText }}</div>

            <!-- 版本列表：卡片内滚动；最新在前，首条标最新 -->
            <div class="fit-scroll iter-list">
                <!-- 更新步骤：其他 clone 部署的实例看到上游提示后照这里做 -->
                <section class="iter-card iter-card-steps">
                    <div class="iter-card-head iter-card-head-steps">
                        <span class="iter-card-icon"><Icon name="swap" /></span>
                        <span class="iter-card-title">怎么更新到最新版</span>
                        <span class="iter-card-sub">上游有新代码时，按这三步拉取并重启</span>
                    </div>
                    <ol class="iter-steps">
                        <li><code>git pull</code></li>
                        <li><code>cd web &amp;&amp; npm install &amp;&amp; npm run build</code><span class="iter-step-note">（依赖有变化时先 install）</span></li>
                        <li>重启 Router：管理台「重启」按钮，或 <code>nssm restart agent2api-router</code></li>
                    </ol>
                    <p class="iter-hint">只改后端代码时也要重启服务；前端构建后浏览器强刷一次，避免旧 index.html 缓存。</p>
                    <p class="iter-repos">
                        <template v-for="(repo, index) in repoLinks" :key="repo.url">
                            <span v-if="index > 0" class="iter-repo-sep">·</span>
                            <RepoLink :label="repo.label" :url="repo.url" />
                        </template>
                    </p>
                </section>

                <!-- 首轮加载：骨架卡片 -->
                <div v-if="!updatedAt && loading" class="iter-skeleton" aria-hidden="true">
                    <div v-for="row in 3" :key="row" class="iter-skeleton-card">
                        <span class="sk sk-ver"></span>
                        <span class="sk sk-line"></span>
                        <span class="sk sk-line short"></span>
                    </div>
                </div>

                <section v-for="(item, index) in list" :key="item.version" class="iter-card" :class="{ 'iter-card-current': index === 0 }">
                    <div class="iter-card-head">
                        <div class="iter-ver-block">
                            <span class="iter-ver">{{ item.version }}</span>
                            <span v-if="index === 0" class="iter-current">最新</span>
                        </div>
                        <div class="iter-card-meta">
                            <span class="iter-date">{{ item.date }}</span>
                            <span class="iter-count">{{ item.count }} 条</span>
                        </div>
                    </div>
                    <div v-for="group in item.groups" :key="group.name" class="iter-group">
                        <div class="iter-group-title">{{ group.name }}<span class="iter-group-count">{{ group.items.length }}</span></div>
                        <ul class="iter-items">
                            <li v-for="(line, i) in group.items" :key="i">{{ line.text }}<span v-if="line.hash" class="iter-commit">（{{ line.hash }}）</span></li>
                        </ul>
                    </div>
                </section>

                <!-- 首次就读不到：说明是没读到，不把「读失败」画成「没有版本记录」 -->
                <div v-if="!updatedAt && error && !loading" class="iter-empty">
                    <span class="iter-empty-icon"><Icon name="list" /></span>
                    <p>更新日志这次没读到</p>
                    <span>看上方错误提示，点「刷新」重试。</span>
                </div>

                <div v-else-if="!list.length && !loading && !error" class="iter-empty">
                    <span class="iter-empty-icon"><Icon name="list" /></span>
                    <p>还没有版本记录</p>
                    <span>跑一次 cd web &amp;&amp; npm run build，就会从 git 提交记录生成 CHANGELOG.md。</span>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读列表 · 每 30 秒自动刷新 · 共 {{ list.length }} 个版本 / {{ totalItems }} 条变更</span>
                <span class="footer-note">内容来自仓库 CHANGELOG.md（git log 自动生成）</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 工具栏 ──────────────────────────────────────────── */
/* 底色交给全局 .acct-toolbar 的浅色渐变（本页不再盖成纯白） */
.iter-toolbar {
    padding: 8px 14px;
}

/* 只读徽标：品牌软底细边，与本组只读页同一口径（复用全局 .ro-chip 的类名） */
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

.iter-toolbar-note {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.iter-ver-now {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid #c7d2fe;
    border-radius: 6px;
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    color: var(--brand);
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
}

/* 提示条：错误红字左细条，不铺整行底色 */
.iter-error {
    flex: none;
    margin: 8px 14px 0;
    padding: 2px 0 2px 10px;
    border-left: 2px solid var(--danger);
    color: #b91c1c;
    font-size: 12px;
}

/* ── 列表：卡片内滚动 ─────────────────────────────────── */
/* 用 .iter-page 前缀压过全局 .fit-page .iter-list 的内边距，避免两处打架 */
.iter-page .iter-list {
    padding: 10px 14px 4px;
}

.iter-card {
    position: relative;
    margin-bottom: 10px;
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 52%, #fafbfe 100%);
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
    overflow: hidden;
}

/* 最新一版：左侧一条品牌细脊，滚到哪都能认出「当前这版」
   用伪元素而不是 inset 阴影：卡片头自带底色，会把 inset 阴影盖住 */
.iter-card-current {
    border-color: #dcdffb;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 18px 36px -28px rgba(30, 41, 89, 0.32);
}

.iter-card-current::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    z-index: 1;
    width: 3px;
    background: linear-gradient(180deg, rgba(79, 70, 229, 0.62) 0%, rgba(79, 70, 229, 0.34) 100%);
}

.iter-card:last-child {
    margin-bottom: 0;
}

/* 说明卡：浅底区分，不和版本卡抢层级 */
.iter-card-steps {
    border-color: #e0e6f5;
    background: linear-gradient(180deg, #f8faff 0%, #f2f6fe 100%);
}

.iter-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 14px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

/* 说明卡头的小图标：品牌软底方块，与版本号同一行不抢视线 */
.iter-card-icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border: 1px solid #e0e7ff;
    border-radius: var(--radius-xs);
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.05);
}

.iter-card-icon :deep(.nav-icon) {
    width: 12px;
    height: 12px;
    flex: 0 0 12px;
    opacity: 1;
}

/* 说明卡是单一分区：标题与说明贴着排，不学版本卡左右分栏 */
.iter-card-head-steps {
    justify-content: flex-start;
    gap: 10px;
}

.iter-card-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.iter-card-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--muted);
}

/* 版本号：等宽大字，一眼扫出先后 */
.iter-ver-block {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.iter-ver {
    font-family: var(--font-mono);
    font-size: 14px;
    font-weight: 650;
    color: var(--text);
    font-variant-numeric: tabular-nums;
}

.iter-current {
    padding: 0 7px;
    border: 1px solid #c6ead8;
    border-radius: 999px;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 18px;
    white-space: nowrap;
}

.iter-card-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    flex: none;
}

.iter-date {
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.iter-count {
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    line-height: 18px;
    white-space: nowrap;
}

/* 条目末尾的来源提交短 hash */
.iter-commit {
    flex: none;
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--faint);
    white-space: nowrap;
}

/* ── 更新步骤 ────────────────────────────────────────── */
.iter-steps {
    margin: 0;
    padding: 0 14px 6px 32px;
    color: var(--text-soft);
    font-size: 12.5px;
    line-height: 1.9;
}

.iter-steps code {
    background: linear-gradient(180deg, #f5f7ff 0%, #eef2ff 100%);
    border: 1px solid #dbe1fb;
    border-radius: 6px;
    padding: 1px 6px;
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--text);
}

.iter-step-note {
    color: var(--faint);
    font-size: 11.5px;
}

.iter-hint {
    margin: 0;
    padding: 0 14px 6px;
    color: var(--muted);
    font-size: 11.5px;
}

.iter-repos {
    margin: 0;
    padding: 0 14px 10px;
    font-size: 11.5px;
}

.iter-repos a {
    color: var(--brand);
    text-decoration: none;
}

.iter-repos a:hover {
    text-decoration: underline;
}

.iter-repos .iter-repo-sep {
    margin: 0 6px;
    color: var(--faint);
}

/* ── 小节：新功能 / 修复 / 其他，标题一行压住，条目跟在下面 ───── */
/* 小节容器：只兜住窄屏收缩，块间留白由标题/条目自身的 padding 负责 */
.iter-group {
    min-width: 0;
}

.iter-group-title {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px 2px;
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
}

.iter-group-count {
    padding: 0 6px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 400;
    line-height: 16px;
}

/* ── 条目列表：每条一行，圆点用品牌色，不堆成大段 ─────── */
.iter-items {
    margin: 0;
    padding: 2px 14px 10px 14px;
    list-style: none;
    color: var(--text-soft);
    font-size: 12.5px;
    line-height: 1.85;
}

.iter-items li {
    position: relative;
    padding-left: 14px;
}

.iter-items li::before {
    content: '';
    position: absolute;
    left: 3px;
    top: 0.72em;
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--brand);
    opacity: 0.55;
}

/* ── 空态 / 骨架 ─────────────────────────────────────── */
.iter-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 40px 24px;
    text-align: center;
    color: var(--muted);
    background-image: radial-gradient(360px 160px at 50% 26%, rgba(79, 70, 229, 0.055) 0%, rgba(79, 70, 229, 0) 70%);
}

.iter-empty-icon {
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

.iter-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.iter-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.iter-empty span {
    font-size: 12px;
    color: var(--muted);
}

.iter-skeleton {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.iter-skeleton-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px;
    border: 1px solid #e6ebf5;
    border-radius: var(--radius);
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
    animation: iter-sk-sheen 1.5s ease-in-out infinite;
}

.sk-ver {
    width: 64px;
    height: 14px;
}

.sk-line {
    width: 70%;
}

.sk-line.short {
    width: 45%;
}

@keyframes iter-sk-sheen {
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
</style>
