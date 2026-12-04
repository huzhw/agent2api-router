<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { deleteIterLog, fetchIterLog, syncIterLog } from '../api.js';
import { fmtClock } from '../format.js';

/**
 * 更新日志页：每次提交自动叠一个迭代版本。
 * - 每天 12:00（北京时间）后端把基线之后的新提交合并成一条记录；
 * - 提交完想立刻收录就点「立即收录」；
 * - 页面同时给其他部署实例写清更新步骤（git pull → 构建 → 重启）。
 */
const REFRESH_MS = 30000;

const list = ref([]);
const version = ref('');
const loading = ref(false);
const syncing = ref(false);
const error = ref('');
const notice = ref('');
const updatedAt = ref(0);
let timer = null;

/** 拉列表：错误只覆盖 error，不清操作提示。 */
async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchIterLog();
        list.value = Array.isArray(payload?.list) ? payload.list : [];
        version.value = payload?.version || '';
        updatedAt.value = Date.now();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

/** 手动立即收录：按返回的 reason 给一句人话。 */
async function syncNow() {
    syncing.value = true;
    notice.value = '';
    error.value = '';
    try {
        const result = await syncIterLog();
        if (result?.ok) {
            if (result.added) {
                notice.value = `已收录新提交，叠版本 ${result.version}`;
            } else if (result.reason === 'running') {
                notice.value = '正在收录，稍等几秒再刷新';
            } else if (result.reason === 'first-baseline') {
                notice.value = '首次收录：已记基线，历史提交不回溯';
            } else if (result.reason === 'baseline-lost') {
                notice.value = '收录基线丢失，已重置；历史提交不回溯';
            } else if (result.reason === 'no-git') {
                notice.value = '没有可读的 git 提交记录，无法收录';
            } else {
                notice.value = '没有新提交需要收录';
            }
        } else {
            error.value = `收录失败：${result?.message || '见服务日志'}`;
        }
        await pull();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        syncing.value = false;
    }
}

/** 删除误录记录：先确认，删完刷新列表与当前版本。 */
async function remove(item) {
    if (!window.confirm(`确定删除 ${item.version}（${item.release_date}）？`)) {
        return;
    }
    notice.value = '';
    error.value = '';
    try {
        const result = await deleteIterLog(item.id);
        if (result?.ok) {
            notice.value = `已删除 ${item.version}`;
        } else {
            error.value = `删除失败：${item.version} 不存在`;
        }
        await pull();
    } catch (e) {
        error.value = e.message || String(e);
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
                <span class="muted-text acct-toolbar-note">
                    每次提交自动叠版本：每天 12:00（北京时间）检查 git 新提交；提交完想立刻收录就点「立即收录」
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">
                        当前版本 {{ version || '—' }} · 更新于 {{ fmtClock(updatedAt) }}
                    </span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                    <button class="btn small primary" :disabled="syncing" @click="syncNow">
                        {{ syncing ? '收录中…' : '立即收录' }}
                    </button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">{{ error }}</div>
            <div v-else-if="notice" class="plan-notice">{{ notice }}</div>

            <!-- 版本列表：卡片内滚动；最新在前，首条标当前版本 -->
            <div class="fit-scroll iter-list">
                <!-- 更新步骤：其他 clone 部署的实例看到上游提示后照这里做 -->
                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">更</div>
                            <div>
                                <div class="channel-name">怎么更新到最新版</div>
                                <div class="channel-id">上游有新代码时，按这三步拉取并重启</div>
                            </div>
                        </div>
                    </div>
                    <ol class="iter-steps">
                        <li><code>git pull</code></li>
                        <li><code>cd web &amp;&amp; npm install &amp;&amp; npm run build</code>（依赖有变化时先 install）</li>
                        <li>重启 Router：管理台「重启」按钮，或 <code>nssm restart agent2api-router</code></li>
                    </ol>
                    <p class="iter-hint">只改后端代码时也要重启服务；前端构建后浏览器强刷一次，避免旧 index.html 缓存。</p>
                    <p class="iter-repos">
                        <a href="https://github.com/aimod-cc/Agent2API" target="_blank" rel="noopener noreferrer">Agent2API 网关仓库</a>
                        <span>·</span>
                        <a href="https://github.com/huzhw/agent2api-router" target="_blank" rel="noopener noreferrer">Agent2API 路由仓库</a>
                    </p>
                </section>

                <section v-for="(item, index) in list" :key="item.id" class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge iter-ver-badge">{{ item.version }}</div>
                            <div>
                                <div class="channel-name">
                                    {{ item.release_date }}
                                    <span v-if="index === 0" class="chip status ok iter-current">当前版本</span>
                                </div>
                                <div class="channel-id">
                                    {{ item.note || '手动录入' }}
                                    <template v-if="item.source_commit"> · 来源 {{ item.source_commit.slice(0, 7) }}</template>
                                </div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ item.itemList.length }} 条</span>
                            <button class="btn small danger-text" @click="remove(item)">删除</button>
                        </div>
                    </div>
                    <ul class="iter-items">
                        <li v-for="(line, i) in item.itemList" :key="i">{{ line }}</li>
                    </ul>
                </section>

                <div v-if="!list.length && !loading" class="empty acct-empty">
                    还没有版本记录，点「立即收录」开始
                </div>
            </div>
        </section>
    </div>
</template>

<style scoped>
.iter-ver-badge {
    min-width: 54px;
    font-weight: 700;
}

.iter-current {
    margin-left: 8px;
    vertical-align: middle;
}

.iter-steps {
    margin: 0;
    padding: 8px 18px 4px 34px;
    color: var(--text);
    font-size: 13px;
    line-height: 2;
}

.iter-steps code {
    background: var(--glass-bg-2);
    border: 1px solid var(--line);
    border-radius: 5px;
    padding: 1px 6px;
    font-size: 12px;
}

.iter-hint {
    margin: 0;
    padding: 0 18px 14px;
    color: var(--muted);
    font-size: 12px;
}

.iter-repos {
    margin: 0;
    padding: 0 18px 14px;
    font-size: 12px;
}

.iter-repos a {
    color: var(--primary);
    text-decoration: none;
}

.iter-repos a:hover {
    text-decoration: underline;
}

.iter-repos span {
    margin: 0 6px;
    color: var(--muted);
}

.iter-items {
    margin: 0;
    padding: 6px 18px 14px 34px;
    color: var(--text);
    font-size: 13px;
    line-height: 1.9;
}

.iter-items li::before {
    content: '·';
    margin-right: 6px;
    color: var(--primary);
    font-weight: 700;
}
</style>
