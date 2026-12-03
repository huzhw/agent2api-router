<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchConfig, fetchState, readAuthToken, saveAuthToken } from '../api.js';
import { fmtClock, fmtDuration } from '../format.js';

/**
 * 服务设置页（只读）：配置来源与数据库状态、网关地址、同步频率、监听地址。
 * 这些都是启动引导配置，改要改 server/config.json 并重启；页面上只做展示。
 * 对外鉴权 token 是唯一的可写项：存浏览器 localStorage（不进 git、不进库），
 * 鉴权开着时全部接口自动带上；服务端 token 改动后这里同步改一次即可。
 */
const REFRESH_MS = 30000;

const config = ref(null);
const state = ref(null);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
let timer = null;

/** 鉴权 token：页面打开时读一次本地存的值，保存按钮写回 localStorage。 */
const authToken = ref(readAuthToken());
const authSaved = ref(false);
let authSavedTimer = null;

function saveAuth() {
    saveAuthToken(authToken.value);
    authSaved.value = true;
    if (authSavedTimer) {
        clearTimeout(authSavedTimer);
    }
    authSavedTimer = setTimeout(() => {
        authSaved.value = false;
    }, 2000);
}

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const [configPayload, statePayload] = await Promise.all([fetchConfig(), fetchState()]);
        config.value = configPayload;
        state.value = statePayload;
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
    if (authSavedTimer) {
        clearTimeout(authSavedTimer);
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
    { key: 'poolAutoIntervalSec', label: '池自动维护', hint: '自动加新模型 / 清失效归类的周期（config.json 的 sync.poolAutoAdd 可关自动加）' },
    { key: 'modelReasoningIntervalSec', label: '模型映射等级', hint: '启用中的映射设成各模型最高推理等级的周期（sync.modelReasoningAuto 可关；自定义渠道走整表保存，写在模型行的 reasoning 上）' },
    { key: 'modelPruneIntervalSec', label: '模型启停清理', hint: '禁用网关里认不出的杂模型的周期（sync.modelPruneAuto 可关；自定义渠道走整表保存，每轮每家上限 sync.modelPruneCustomMaxPerRun）' },
    { key: 'modelsIntervalSec', label: '模型清单', hint: '模型清单的重拉周期' },
    { key: 'pluginsIntervalSec', label: '插件目录', hint: '插件清单的重拉周期' },
    { key: 'publicModelsIntervalSec', label: '对外模型', hint: '对外 models 列表的刷新周期' },
    { key: 'iconsIntervalSec', label: '渠道图标', hint: '图标缓存的重拉周期' },
    { key: 'requestTimeoutMs', label: '请求超时', hint: '访问网关的超时（毫秒）' }
]));

/**
 * 同步周期展示：统一折成人话（秒 → 分 / 小时，毫秒 → 同口径）。
 * 配置原值仍能通过悬停查到，方便对着 config.json 核。
 */
function syncPeriodText(key) {
    const value = sync.value[key];
    if (value === null || value === undefined || value === '') {
        return '—';
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return '—';
    }
    if (key.endsWith('Ms')) {
        return fmtDuration(num);
    }
    return fmtDuration(num * 1000);
}

/** 同步周期悬停：原始配置值（带单位），对配置用。 */
function syncPeriodTitle(key) {
    const value = sync.value[key];
    if (value === null || value === undefined || value === '') {
        return '';
    }
    if (key.endsWith('Ms')) {
        return `${value} ms`;
    }
    return `${value} 秒`;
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
                            <div class="plan-pool-badge">钥</div>
                            <div>
                                <div class="channel-name">对外鉴权</div>
                                <div class="channel-id">config.auth.enabled=true 时接口要求 Bearer token</div>
                            </div>
                        </div>
                    </div>
                    <dl class="kv-list">
                        <div class="kv-row">
                            <dt>本机 token<span class="kv-hint">只存这台浏览器的 localStorage，不进 git 不进库</span></dt>
                            <dd>
                                <div class="auth-token-row">
                                    <input
                                        v-model="authToken"
                                        class="auth-token-input"
                                        type="password"
                                        autocomplete="off"
                                        placeholder="鉴权关着时留空即可"
                                    />
                                    <button class="btn small" @click="saveAuth">保存</button>
                                    <span v-if="authSaved" class="chip status ok"><i class="chip-dot"></i>已保存</span>
                                </div>
                            </dd>
                        </div>
                    </dl>
                    <div class="plan-notice settings-note">
                        服务端 token 在 server/config.json 的 auth 段（改后重启）；这里填同一个值，
                        管理台全部接口自动带上，不填则只在鉴权关闭时能用写接口。
                    </div>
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
                            <dd :title="syncPeriodTitle(row.key)">{{ syncPeriodText(row.key) }}</dd>
                        </div>
                    </dl>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读 · 端口和网关地址改本地配置文件后重启 · 鉴权 token 存本机浏览器</span>
                <span class="footer-note">路由策略在「运行参数 / 规格档位 / 模型池」页改</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* 鉴权 token 行：输入框与保存按钮同行，宽度吃满卡片 */
.auth-token-row {
    display: flex;
    align-items: center;
    gap: 8px;
}

.auth-token-input {
    flex: 1;
    min-width: 0;
    padding: 6px 10px;
    border: 1px solid var(--border, #d0d7de);
    border-radius: 6px;
    font-size: 13px;
    font-family: monospace;
}
</style>
