<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from '../components/Icon.vue';
import { fetchConfig, fetchState, readAuthToken, saveAuthToken } from '../api.js';
import { askConfirm } from '../confirm.js';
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

/**
 * 保存本机 token：清空输入框再保存等于删掉已存的 token，
 * 之后所有写接口都会 401 而页面只显示「已保存」——这种方向先问一句。
 */
async function saveAuth() {
    const next = String(authToken.value ?? '').trim();
    const had = String(readAuthToken() ?? '').trim();
    if (had && !next) {
        const ok = await askConfirm({
            title: '清掉本机 token？',
            text: '输入框是空的，保存会删掉这台浏览器已存的 token。',
            hint: '鉴权开着时，删掉后所有写操作都会 401。',
            okText: '清掉',
            tone: 'danger'
        });
        if (!ok) {
            return;
        }
    }
    saveAuthToken(next);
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
    <div class="account-page st-page">
        <section class="acct-panel">
            <!-- 工具条：页面说明 + 手动刷新 -->
            <div class="st-toolbar">
                <span class="st-toolbar-note">
                    <span class="ro-chip"><Icon name="eye" />只读</span>
                    这里只做展示；改端口 / 网关地址 / 同步频率要改 server/config.json 并重启服务
                </span>
                <div class="st-toolbar-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <!-- 错误态：明确原因与重试方式 -->
            <div v-if="error" class="st-alert danger" role="alert">
                <span class="st-alert-title">读取失败</span>
                <span class="st-alert-text">{{ error }}</span>
                <span class="st-alert-hint">页面每 30 秒自动重试，也可以点右上角「刷新」。</span>
            </div>

            <!-- 首轮加载：骨架卡 -->
            <div v-if="!config && loading" class="st-skeleton" aria-hidden="true">
                <div v-for="row in 3" :key="row" class="st-skeleton-card">
                    <span class="sk sk-title"></span>
                    <span class="sk sk-line"></span>
                    <span class="sk sk-line short"></span>
                </div>
            </div>

            <!-- 空态：读不到配置时给明确提示，不留空白 -->
            <div v-else-if="!config" class="st-empty">
                <span class="st-empty-icon"><Icon name="settings" /></span>
                <span class="st-empty-title">暂无配置数据</span>
                <span class="st-empty-note">服务端还没有返回配置，点右上角「刷新」重试。</span>
            </div>

            <div v-else class="st-grid">
                <!-- 配置来源 -->
                <section class="st-card">
                    <div class="st-card-head">
                        <span class="st-card-icon"><Icon name="settings" /></span>
                        <div class="st-card-head-text">
                            <div class="st-card-title">配置来源</div>
                            <div class="st-card-sub">路由策略以 MySQL 为唯一真源</div>
                        </div>
                        <span v-if="source === '数据库'" class="st-state ok">
                            <i class="chip-dot"></i>数据库
                        </span>
                        <span v-else class="st-state danger">
                            <i class="chip-dot"></i>本地文件
                        </span>
                    </div>
                    <dl class="st-kv">
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">配置版本</span>
                                <span class="st-row-hint">每次保存递增，用于冲突校验</span>
                            </dt>
                            <dd class="st-row-value st-mono">{{ db.revision ?? '—' }}</dd>
                        </div>
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">最后保存</span>
                                <span class="st-row-hint">最近一次写入数据库的时间</span>
                            </dt>
                            <dd class="st-row-value st-mono">{{ db.updatedAt ?? '—' }}</dd>
                        </div>
                    </dl>
                    <div v-if="source !== '数据库'" class="st-note danger">
                        数据库不可用，当前在跑本地文件配置；恢复后打开任意配置页会自动切回数据库。
                    </div>
                </section>

                <!-- 数据库 -->
                <section class="st-card">
                    <div class="st-card-head">
                        <span class="st-card-icon"><Icon name="server" /></span>
                        <div class="st-card-head-text">
                            <div class="st-card-title">数据库</div>
                            <div class="st-card-sub">路由配置与账本的落地库</div>
                        </div>
                    </div>
                    <dl class="st-kv">
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">地址</span>
                                <span class="st-row-hint">MySQL 主机地址</span>
                            </dt>
                            <dd class="st-row-value st-mono st-ellipsis" :title="db.host ?? ''">{{ db.host ?? '—' }}</dd>
                        </div>
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">库名</span>
                                <span class="st-row-hint">路由策略与账本所在的库</span>
                            </dt>
                            <dd class="st-row-value st-mono st-ellipsis" :title="db.database ?? ''">{{ db.database ?? '—' }}</dd>
                        </div>
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">连接状态</span>
                                <span class="st-row-hint">后台连接池最近一次探活结果</span>
                            </dt>
                            <dd class="st-row-value">
                                <span v-if="db.connected === true" class="st-dot-text ok"><i class="chip-dot"></i>可达</span>
                                <span v-else-if="db.connected === false" class="st-dot-text danger"><i class="chip-dot"></i>不可达</span>
                                <span v-else class="st-dot-text idle"><i class="chip-dot"></i>未查询</span>
                            </dd>
                        </div>
                    </dl>
                </section>

                <!-- 网关 -->
                <section class="st-card st-card-wide">
                    <div class="st-card-head">
                        <span class="st-card-icon"><Icon name="channels" /></span>
                        <div class="st-card-head-text">
                            <div class="st-card-title">网关</div>
                            <div class="st-card-sub">上游 Agent2API 地址与凭据来源</div>
                        </div>
                        <span v-if="state?.gateway?.ok === true" class="st-state ok">
                            <i class="chip-dot"></i>可达
                        </span>
                        <span v-else-if="state?.gateway" class="st-state danger">
                            <i class="chip-dot"></i>不可达
                        </span>
                        <span v-else class="st-state idle">
                            <i class="chip-dot"></i>未查询
                        </span>
                    </div>
                    <dl class="st-kv">
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">地址</span>
                                <span class="st-row-hint">网关 HTTP 入口，客户端模型请求最终转到这里</span>
                            </dt>
                            <dd class="st-row-value st-mono st-ellipsis" :title="gateway.baseUrl ?? ''">{{ gateway.baseUrl ?? '—' }}</dd>
                        </div>
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">密钥文件</span>
                                <span class="st-row-hint">网关 API Key 的本机存放位置（只读）</span>
                            </dt>
                            <dd class="st-row-value st-mono st-ellipsis" :title="gateway.apiKeyFile ?? ''">{{ gateway.apiKeyFile ?? '—' }}</dd>
                        </div>
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">网关数据库</span>
                                <span class="st-row-hint">网关 SQLite 文件，Router 只读不写</span>
                            </dt>
                            <dd class="st-row-value st-mono st-ellipsis" :title="gateway.dbFile ?? ''">{{ gateway.dbFile ?? '—' }}</dd>
                        </div>
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">最近错误</span>
                                <span class="st-row-hint">网关探活或同步失败时的最后一条报错</span>
                            </dt>
                            <dd class="st-row-value st-ellipsis" :title="state?.gateway?.lastError ?? ''">{{ state?.gateway?.lastError ?? '—' }}</dd>
                        </div>
                    </dl>
                </section>

                <!-- 服务监听 -->
                <section class="st-card">
                    <div class="st-card-head">
                        <span class="st-card-icon"><Icon name="pulse" /></span>
                        <div class="st-card-head-text">
                            <div class="st-card-title">服务监听</div>
                            <div class="st-card-sub">客户端 baseURL 指向这里</div>
                        </div>
                    </div>
                    <dl class="st-kv">
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">地址</span>
                                <span class="st-row-hint">Router 绑定的网卡地址</span>
                            </dt>
                            <dd class="st-row-value st-mono st-ellipsis" :title="listen.host ?? ''">{{ listen.host ?? '—' }}</dd>
                        </div>
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">端口</span>
                                <span class="st-row-hint">客户端 baseURL 里的端口号</span>
                            </dt>
                            <dd class="st-row-value st-mono">{{ listen.port ?? '—' }}</dd>
                        </div>
                        <div class="st-row">
                            <dt>
                                <span class="st-row-label">服务名</span>
                                <span class="st-row-hint">NSSM 托管的 Windows 服务名</span>
                            </dt>
                            <dd class="st-row-value st-mono">agent2api-router</dd>
                        </div>
                    </dl>
                </section>

                <!-- 对外鉴权 -->
                <section class="st-card">
                    <div class="st-card-head">
                        <span class="st-card-icon"><Icon name="policy" /></span>
                        <div class="st-card-head-text">
                            <div class="st-card-title">对外鉴权</div>
                            <div class="st-card-sub">config.auth.enabled=true 时接口要求 Bearer token</div>
                        </div>
                    </div>
                    <div class="st-auth-row">
                        <label class="st-auth-label" for="st-auth-token">
                            <span class="st-row-label">本机 token</span>
                            <span class="st-row-hint">只存这台浏览器的 localStorage，不进 git 不进库</span>
                        </label>
                        <div class="st-auth-input-wrap">
                            <input
                                id="st-auth-token"
                                v-model="authToken"
                                class="st-auth-input"
                                type="password"
                                autocomplete="off"
                                placeholder="鉴权关着时留空即可"
                            />
                            <span v-if="authSaved" class="st-state ok" role="status">
                                <i class="chip-dot"></i>已保存
                            </span>
                        </div>
                    </div>
                    <div class="st-note">
                        服务端 token 在 server/config.json 的 auth 段（改后重启）；这里填同一个值，
                        管理台全部接口自动带上，不填则只在鉴权关闭时能用写接口。
                    </div>
                </section>

                <!-- 同步频率：一行一参数 -->
                <section class="st-card st-card-wide">
                    <div class="st-card-head">
                        <span class="st-card-icon"><Icon name="clock" /></span>
                        <div class="st-card-head-text">
                            <div class="st-card-title">同步频率</div>
                            <div class="st-card-sub">多久回网关重拉一次各类数据</div>
                        </div>
                    </div>
                    <dl class="st-kv">
                        <div v-for="row in syncRows" :key="row.key" class="st-row">
                            <dt>
                                <span class="st-row-label">{{ row.label }}</span>
                                <span class="st-row-hint">{{ row.hint }}</span>
                            </dt>
                            <dd class="st-row-value st-mono" :title="syncPeriodTitle(row.key)">{{ syncPeriodText(row.key) }}</dd>
                        </div>
                    </dl>
                </section>
            </div>

            <!-- 保存条：只作用于本机 token -->
            <div class="st-savebar">
                <span class="st-savebar-text">本机 token 只存这台浏览器；改完点右侧保存</span>
                <button class="btn small primary" @click="saveAuth">保存</button>
            </div>

            <div class="st-footer">
                <span>只读 · 端口和网关地址改本地配置文件后重启 · 鉴权 token 存本机浏览器</span>
                <span>路由策略在「运行参数 / 规格档位 / 模型池」页改</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 页面骨架 / 工具条 ───────────────────────────────── */
.st-page {
    display: flex;
    flex-direction: column;
}

.st-toolbar {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    border-top-left-radius: 11px;
    border-top-right-radius: 11px;
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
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

.st-toolbar-note {
    color: var(--muted);
    font-size: 11.5px;
}

.st-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
}

/* ── 错误态 / 空态 ───────────────────────────────────── */
.st-alert {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 6px;
    margin: 10px 14px 0;
    padding: 8px 12px;
    border: 1px solid #f6c9c9;
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
    font-size: 12px;
}

.st-alert-title {
    font-weight: 600;
}

.st-alert-text {
    min-width: 0;
    word-break: break-all;
}

.st-alert-hint {
    color: var(--muted);
    font-size: 11px;
}

.st-empty {
    margin: 14px;
    padding: 36px 16px;
    border: 1px dashed #dfe5f1;
    border-radius: 10px;
    background-color: #fbfcff;
    background-image:
        radial-gradient(260px 120px at 50% 0%, rgba(79, 70, 229, 0.06) 0%, rgba(79, 70, 229, 0) 72%),
        linear-gradient(100deg, rgba(255, 255, 255, 0) 22%, rgba(99, 102, 241, 0.05) 46%, rgba(255, 255, 255, 0) 70%),
        linear-gradient(180deg, #ffffff 0%, #f8faff 100%);
    background-repeat: no-repeat;
    background-size: auto, 220% 100%, auto;
    /* 出现时扫一道极淡流光（1.6 秒一次），不永续重绘 */
    animation: st-empty-sheen 1.6s ease 0.15s 1 both;
    text-align: center;
}

.st-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    margin-bottom: 8px;
    border: 1px solid #e0e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.05),
        0 10px 22px -14px rgba(79, 70, 229, 0.5);
}

.st-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    flex: 0 0 18px;
    opacity: 1;
}

.st-empty-title {
    display: block;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

.st-empty-note {
    display: block;
    margin-top: 6px;
    color: var(--muted);
    font-size: 12px;
}

/* ── 卡片网格 ────────────────────────────────────────── */
.st-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: start;
    gap: 12px;
    padding: 12px 14px;
}

.st-card {
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 52%, #fafbfe 100%);
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
    overflow: hidden;
}

.st-card-wide {
    grid-column: 1 / -1;
}

/* ── 卡片头：13px / 600 标题 + 12px 说明 ─────────────── */
.st-card-head {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 14px 10px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
}

.st-card-icon {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border: 1px solid #e0e7ff;
    border-radius: var(--radius-xs);
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 0 0 3px rgba(79, 70, 229, 0.05);
}

.st-card-icon :deep(.nav-icon) {
    width: 14px;
    height: 14px;
    opacity: 1;
}

.st-card-head-text {
    flex: 1;
    min-width: 0;
}

.st-card-title {
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

.st-card-sub {
    margin-top: 2px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.4;
}

/* ── 状态：细胶囊 + 圆点 ─────────────────────────────── */
.st-state {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 20px;
    padding: 0 8px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.st-state.ok {
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f2fdf8 0%, #e8fbf2 100%);
    color: #047857;
}

.st-state.danger {
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
}

.st-state.idle {
    border-color: #e2e7f1;
    background: linear-gradient(180deg, #f6f8fc 0%, #eef1f8 100%);
    color: var(--muted);
}

/* 行内状态：圆点 + 文字，不占胶囊宽度 */
.st-dot-text {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    font-weight: 600;
}

.st-dot-text.ok {
    color: #047857;
}

.st-dot-text.danger {
    color: #b91c1c;
}

.st-dot-text.idle {
    color: var(--muted);
    font-weight: 400;
}

/* ── 参数行：一行一参数，标签 / 说明 / 值 ─────────────── */
.st-kv {
    margin: 0;
    padding: 0;
}

.st-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 24px;
    min-height: 40px;
    padding: 9px 14px;
    border-top: 1px solid var(--line);
    transition: background-color 0.15s ease;
}

/* 参数行悬停淡蓝：长卡片里扫行时视线不丢 */
.st-row:hover {
    background: #f7faff;
}

.st-row:first-child {
    border-top: none;
}

.st-row dt {
    flex: 1 1 auto;
    min-width: 0;
}

.st-row-label {
    display: block;
    color: var(--text-soft);
    font-size: 12.5px;
    font-weight: 500;
}

.st-row-hint {
    display: block;
    margin-top: 2px;
    color: var(--muted);
    font-size: 10.5px;
    line-height: 1.5;
    word-break: break-word;
}

.st-row-value {
    flex: 0 1 auto;
    max-width: 62%;
    min-width: 0;
    margin: 0;
    padding-top: 1px;
    color: var(--text-soft);
    font-size: 12.5px;
    text-align: right;
    font-variant-numeric: tabular-nums;
}

.st-mono {
    font-family: var(--font-mono);
    font-size: 11.5px;
}

.st-ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.st-note {
    padding: 9px 14px 11px;
    border-top: 1px dashed var(--line);
    background: linear-gradient(180deg, #fbfcff 0%, #f6f9fe 100%);
    color: var(--muted);
    font-size: 11px;
    line-height: 1.6;
}

.st-note.danger {
    border-top-color: #f6c9c9;
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    color: #b91c1c;
}

/* ── 对外鉴权 ────────────────────────────────────────── */
.st-auth-row {
    display: flex;
    align-items: flex-start;
    gap: 14px;
    padding: 10px 14px;
    border-top: 1px solid var(--line);
}

.st-auth-label {
    flex: 0 0 136px;
    min-width: 0;
}

.st-auth-input-wrap {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
}

.st-auth-input {
    flex: 1;
    min-width: 0;
    height: 30px;
    padding: 0 10px;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-xs);
    background: linear-gradient(180deg, #ffffff 0%, #fbfcff 100%);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 12px;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.st-auth-input:focus {
    outline: none;
    border-color: var(--brand);
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.16);
}

/* ── 保存条 / 页脚 ───────────────────────────────────── */
.st-savebar {
    position: sticky;
    bottom: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 12px;
    padding: 10px 14px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
    box-shadow: 0 -10px 18px -18px rgba(30, 41, 89, 0.28);
}

.st-savebar-text {
    margin-right: auto;
    min-width: 0;
    color: var(--muted);
    font-size: 11.5px;
}

.st-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 8px 14px;
    border-top: 1px solid var(--line);
    border-radius: 0 0 11px 11px;
    background: linear-gradient(180deg, #fcfdff 0%, #f7f9fe 100%);
    color: var(--muted);
    font-size: 11.5px;
}

/* ── 骨架 ────────────────────────────────────────────── */
.st-skeleton {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    padding: 12px 14px;
}

.st-skeleton-card {
    min-height: 140px;
    padding: 14px;
    border: 1px solid #e6ebf5;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fbfcff 100%);
    display: flex;
    flex-direction: column;
    gap: 12px;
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
    animation: st-sk-sheen 1.5s ease-in-out infinite;
}

.sk-title {
    width: 96px;
    height: 12px;
}

.sk-line {
    width: 100%;
}

.sk-line.short {
    width: 62%;
}

@keyframes st-empty-sheen {
    0% {
        background-position: 0 0, 130% 0, 0 0;
    }

    100% {
        background-position: 0 0, -30% 0, 0 0;
    }
}

@keyframes st-sk-sheen {
    0% {
        transform: translateX(-100%);
    }

    60%,
    100% {
        transform: translateX(100%);
    }
}

/* 系统要求减少动态效果时：流光与参数行过渡都收掉 */
@media (prefers-reduced-motion: reduce) {
    .st-empty {
        animation: none;
    }

    .sk::after {
        animation: none;
        opacity: 0;
    }

    .st-row {
        transition: none;
    }
}

@media (max-width: 1100px) {
    .st-grid,
    .st-skeleton {
        grid-template-columns: 1fr;
    }

    .st-card-wide {
        grid-column: auto;
    }
}

@media (max-width: 760px) {
    .st-row {
        gap: 14px;
    }

    .st-row-value {
        max-width: 55%;
    }

    .st-auth-row {
        flex-direction: column;
        gap: 6px;
    }

    .st-auth-label {
        flex-basis: auto;
    }
}
</style>
