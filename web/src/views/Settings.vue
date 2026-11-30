<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchConfig, fetchState, fetchTaskFails } from '../api.js';
import { fmtClock } from '../format.js';

/**
 * 服务设置页（只读）：配置来源与数据库状态、网关地址、同步频率、监听地址。
 * 这些都是启动引导配置，改要改 server/config.json 并重启；页面上只做展示。
 */
const REFRESH_MS = 30000;

const config = ref(null);
const state = ref(null);
const taskFails = ref([]);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        // fetchTaskFails 内部吞错返回空表，失败历史拿不到也不挡主数据
        const [configPayload, statePayload, fails] = await Promise.all([fetchConfig(), fetchState(), fetchTaskFails()]);
        config.value = configPayload;
        state.value = statePayload;
        taskFails.value = fails;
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

const db = computed(() => config.value?.db ?? {});
const gateway = computed(() => config.value?.gateway ?? {});
const sync = computed(() => config.value?.sync ?? {});
const listen = computed(() => config.value?.listen ?? {});
const source = computed(() => (config.value?.source === 'mysql' ? '数据库' : '本地文件'));

const syncRows = computed(() => ([
    { key: 'accountsIntervalSec', label: '账号清单', hint: '多久重拉一次账号与状态' },
    { key: 'usageIntervalSec', label: '余额快照', hint: '多久重拉一次余额读数' },
    { key: 'connectionsIntervalSec', label: '连接数', hint: '多久重拉一次连接数读数' },
    { key: 'groupsIntervalSec', label: '模型池与账号通道', hint: '多久重拉一次账号通道' },
    { key: 'modelsIntervalSec', label: '模型目录', hint: '模型清单的重拉周期' },
    { key: 'pluginsIntervalSec', label: '插件目录', hint: '插件清单的重拉周期' },
    { key: 'publicModelsIntervalSec', label: '对外模型', hint: '对外 models 列表的刷新周期' },
    { key: 'iconsIntervalSec', label: '渠道图标', hint: '图标缓存的重拉周期' },
    { key: 'requestTimeoutMs', label: '请求超时', hint: '访问网关的超时（毫秒）' }
]));

/** 定时任务台账：后端各同步任务的最近运行情况。 */
const tasks = computed(() => (Array.isArray(state.value?.tasks) ? state.value.tasks : []));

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
                    这里只做展示；改端口 / 网关地址 / 同步频率要改 server/config.json 并重启服务
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}</div>

            <div class="settings-grid">
                <section class="channel-section settings-card">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">库</div>
                            <div>
                                <div class="channel-name">配置来源</div>
                                <div class="channel-id">路由策略以 MySQL 为唯一真源</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status" :class="source === '数据库' ? 'ok' : 'danger'">
                                <i class="chip-dot"></i>{{ source }}
                            </span>
                        </div>
                    </div>
                    <dl class="kv-list">
                        <div class="kv-row"><dt>数据库</dt><dd>{{ db.host || '—' }} / {{ db.database || '—' }}</dd></div>
                        <div class="kv-row"><dt>连接状态</dt><dd>{{ db.connected ? '可达' : '不可达' }}</dd></div>
                        <div class="kv-row"><dt>配置版本</dt><dd>{{ db.revision ?? '—' }}</dd></div>
                        <div class="kv-row"><dt>最后保存</dt><dd>{{ db.updatedAt || '—' }}</dd></div>
                    </dl>
                    <div v-if="source !== '数据库'" class="plan-notice danger settings-note">
                        数据库不可用，当前在跑本地文件配置；恢复后打开任意配置页会自动切回数据库。
                    </div>
                </section>

                <section class="channel-section settings-card">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">网</div>
                            <div>
                                <div class="channel-name">网关</div>
                                <div class="channel-id">上游 Agent2API 地址与凭据来源</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status" :class="state?.gateway?.ok ? 'ok' : 'danger'">
                                <i class="chip-dot"></i>{{ state?.gateway?.ok ? '可达' : '不可达' }}
                            </span>
                        </div>
                    </div>
                    <dl class="kv-list">
                        <div class="kv-row"><dt>地址</dt><dd>{{ gateway.baseUrl || '—' }}</dd></div>
                        <div class="kv-row"><dt>密钥文件</dt><dd>{{ gateway.apiKeyFile || '—' }}</dd></div>
                        <div class="kv-row"><dt>网关数据库</dt><dd>{{ gateway.dbFile || '—' }}</dd></div>
                        <div class="kv-row"><dt>最近错误</dt><dd>{{ state?.gateway?.lastError || '—' }}</dd></div>
                    </dl>
                </section>

                <section class="channel-section settings-card">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">听</div>
                            <div>
                                <div class="channel-name">服务监听</div>
                                <div class="channel-id">客户端 baseURL 指向这里</div>
                            </div>
                        </div>
                    </div>
                    <dl class="kv-list">
                        <div class="kv-row"><dt>地址</dt><dd>{{ listen.host || '—' }}</dd></div>
                        <div class="kv-row"><dt>端口</dt><dd>{{ listen.port ?? '—' }}</dd></div>
                        <div class="kv-row"><dt>服务名</dt><dd>agent2api-router</dd></div>
                    </dl>
                </section>

                <section class="channel-section settings-card">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">同</div>
                            <div>
                                <div class="channel-name">同步频率</div>
                                <div class="channel-id">多久回网关重拉一次各类数据</div>
                            </div>
                        </div>
                    </div>
                    <dl class="kv-list">
                        <div v-for="row in syncRows" :key="row.key" class="kv-row">
                            <dt>{{ row.label }}<span class="kv-hint">{{ row.hint }}</span></dt>
                            <dd>{{ sync[row.key] ?? '—' }}{{ row.key.endsWith('Ms') ? ' ms' : ' 秒' }}</dd>
                        </div>
                    </dl>
                </section>

                <section class="channel-section settings-card settings-card-wide">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">任</div>
                            <div>
                                <div class="channel-name">定时任务</div>
                                <div class="channel-id">后台各同步任务的运行情况；失败写数据库 router_task_fail 表留底，同一错误连着失败只记一条</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ tasks.length }} 个任务</span>
                        </div>
                    </div>
                    <table class="plan-table settings-task-table">
                        <thead>
                            <tr>
                                <th>任务</th>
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
                                <td>{{ fmtInterval(task.intervalSec) }}</td>
                                <td>{{ task.lastAt ? fmtClock(task.lastAt) : '—' }}</td>
                                <td>{{ task.lastMs != null ? task.lastMs + ' ms' : '—' }}</td>
                                <td>
                                    <span v-if="task.lastOk === null" class="muted-text">—</span>
                                    <span v-else-if="task.lastOk" class="chip status ok"><i class="chip-dot"></i>成功</span>
                                    <span v-else class="chip status danger" :title="task.lastDetail"><i class="chip-dot"></i>失败</span>
                                </td>
                                <td>{{ task.nextAt ? fmtClock(task.nextAt) : '—' }}</td>
                            </tr>
                            <tr v-if="tasks.length === 0">
                                <td colspan="6" class="muted-text">任务还没跑过第一轮，等一会儿再来看</td>
                            </tr>
                        </tbody>
                    </table>
                    <div class="settings-fails-head">最近失败（数据库留底，跨重启可查）</div>
                    <table class="plan-table settings-task-table">
                        <thead>
                            <tr>
                                <th>时刻</th>
                                <th>任务</th>
                                <th>失败原话</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(fail, index) in taskFails" :key="index">
                                <td>{{ fail.at || '—' }}</td>
                                <td>{{ fail.task || '—' }}</td>
                                <td class="task-detail" :title="fail.message">{{ fail.message || '—' }}</td>
                            </tr>
                            <tr v-if="taskFails.length === 0">
                                <td colspan="3" class="muted-text">还没有失败记录</td>
                            </tr>
                        </tbody>
                    </table>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读 · 端口和网关地址改本地配置文件后重启</span>
                <span class="footer-note">路由策略在「运行参数 / 规格档位 / 模型档位」页改</span>
            </div>
        </section>
    </div>
</template>
