<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { NSwitch } from 'naive-ui';
import {
    fetchCustomCheckinStatus,
    refreshCustomCheckinAccounts,
    saveCustomCheckinConfig,
    runCustomCheckinNow,
    checkCustomCheckinHubUpdate
} from '../api.js';
import CustomCheckinLoomy from './CustomCheckinLoomy.vue';

/**
 * 自定义签到页（独立于「每日签到」）。
 *
 * 定位：处理「官方要求用户手动点领、普通 HTTP 签到过不去验证码」的积分，当前为小浣熊每日积分。
 * - 定时由 Router 进程内定时器执行（不依赖 Windows 计划任务），不进入每日签到的队列、分母与重试规则；
 * - 领取由笔记本本机 workbuddy2api-hub 打开小浣熊官网页面完成（Playwright + 官方滑块），
 *   Router 负责从网关导出登录态、逐号调用 hub 领取接口并汇总结果；
 * - 页面同时展示 workbuddy2api-hub 当前版本与是否有新发布可升级（Router 直查 GitHub releases）；
 * - 页面只读本地状态接口轮询（有任务在跑时 3 秒一次，平时 15 秒一次），离开页面即清理定时器。
 */
const data = ref(null);
const loading = ref(false);
const acting = ref(false);
const errorText = ref('');
const okText = ref('');
const nowTick = ref(Date.now());
const activeTab = ref('raccoon');

const draft = reactive({
    enabled: true,
    mainTime: '09:37',
    eveningTime: '20:37'
});

/** 把后端 status 同步进表单草稿（只在非用户编辑冲突时覆盖简单默认值） */
function applyStatus(next) {
    data.value = next;
    if (next && next.config) {
        draft.enabled = next.config.enabled === true;
        if (next.config.mainTime) {
            draft.mainTime = next.config.mainTime;
        }
        if (next.config.eveningTime) {
            draft.eveningTime = next.config.eveningTime;
        }
    }
}

function showError(msg) {
    errorText.value = msg;
    okText.value = '';
}

function showOk(msg) {
    okText.value = msg;
    errorText.value = '';
}

async function pullStatus(silent) {
    if (!silent) {
        loading.value = true;
    }
    try {
        const next = await fetchCustomCheckinStatus();
        applyStatus(next);
        if (!silent) {
            errorText.value = '';
        }
    } catch (err) {
        showError('读取自定义签到状态失败：' + err.message);
    } finally {
        loading.value = false;
    }
}

async function pullGatewaySnapshot() {
    acting.value = true;
    try {
        const next = await refreshCustomCheckinAccounts();
        applyStatus(next);
        showOk('已从网关同步登录态并刷新 hub 账号清单');
    } catch (err) {
        showError(err.message);
    } finally {
        acting.value = false;
    }
}

async function onSaveConfig() {
    acting.value = true;
    try {
        const next = await saveCustomCheckinConfig({
            enabled: draft.enabled === true,
            mainTime: draft.mainTime,
            eveningTime: draft.eveningTime
        });
        applyStatus(next);
        showOk('定时自动领取设置已保存（立即生效，无需重启 Router）');
    } catch (err) {
        showError('保存定时设置失败：' + err.message);
    } finally {
        acting.value = false;
    }
}

async function onRun(uids) {
    acting.value = true;
    try {
        const res = await runCustomCheckinNow(uids);
        let okMsg = '已开始后台领取';
        if (res && res.message) {
            okMsg = String(res.message);
        }
        showOk(okMsg);
        await pullStatus(true);
    } catch (err) {
        showError('启动领取失败：' + err.message);
    } finally {
        acting.value = false;
    }
}

async function onRunAll() {
    await onRun(null);
}

async function onRunOne(row) {
    await onRun([row.uid]);
}

async function onCheckUpdate() {
    acting.value = true;
    try {
        const res = await checkCustomCheckinHubUpdate();
        if (data.value && res && res.versionCheck) {
            data.value = { ...data.value, versionCheck: res.versionCheck };
        }
        if (res && res.versionCheck && res.versionCheck.ok === true) {
            if (res.versionCheck.updateAvailable === true) {
                showOk('检查完成：发现新发布 ' + res.versionCheck.latestVersion + '，可升级');
            } else {
                showOk('检查完成：workbuddy2api-hub 已是最新');
            }
        } else {
            let reason = '';
            if (res && res.versionCheck && res.versionCheck.error) {
                reason = res.versionCheck.error;
            }
            showError('版本检查未通过：' + reason);
        }
    } catch (err) {
        showError('检查更新失败：' + err.message);
    } finally {
        acting.value = false;
    }
}

const runningInfo = computed(() => {
    if (data.value && data.value.running) {
        return data.value.running;
    }
    return null;
});
const isRunning = computed(() => runningInfo.value !== null);

const accountsList = computed(() => {
    if (data.value && Array.isArray(data.value.accounts)) {
        return data.value.accounts;
    }
    return [];
});

const todayDoneCount = computed(() => {
    return accountsList.value.filter((r) => r.todayDone === true).length;
});

const versionInfo = computed(() => {
    if (data.value && data.value.versionCheck) {
        return data.value.versionCheck;
    }
    return {
        at: '',
        lastSuccessAt: '',
        currentVersion: '',
        latestVersion: '',
        latestTag: '',
        latestPublishedAt: '',
        releaseUrl: '',
        updateAvailable: false,
        ok: false,
        error: '尚未检查'
    };
});

const hubBaseUrlText = computed(() => {
    if (data.value && data.value.hubBaseUrl) {
        return data.value.hubBaseUrl;
    }
    return '—';
});

const currentVersionText = computed(() => {
    const v = versionInfo.value.currentVersion;
    if (v) {
        return 'v' + String(v);
    }
    return '—';
});

const latestVersionText = computed(() => {
    const v = versionInfo.value.latestVersion;
    if (v) {
        return String(v);
    }
    return '—';
});

const versionBadgeClass = computed(() => {
    const vc = versionInfo.value;
    if (!vc.at) {
        return 'chip muted';
    }
    if (vc.ok === true && vc.updateAvailable === true) {
        return 'chip status warn';
    }
    if (vc.ok === true) {
        return 'chip status ok';
    }
    return 'chip status danger';
});

const versionBadgeText = computed(() => {
    const vc = versionInfo.value;
    if (vc.ok === true && vc.updateAvailable === true) {
        return '可升级到 ' + latestVersionText.value;
    }
    if (vc.ok === true) {
        return '已是最新';
    }
    if (vc.at) {
        return '检查失败';
    }
    return '尚未检查';
});

const versionNoteText = computed(() => {
    const vc = versionInfo.value;
    if (vc.ok === true) {
        if (vc.latestPublishedAt) {
            return '最新发布 ' + latestVersionText.value + '（' + vc.latestPublishedAt + '）';
        }
        return '最新发布 ' + latestVersionText.value;
    }
    if (vc.error) {
        return vc.error;
    }
    return '';
});

const lastSyncText = computed(() => {
    if (data.value && data.value.lastSyncAt) {
        return data.value.lastSyncAt;
    }
    return '尚未刷新';
});

const draftEnabledText = computed(() => {
    if (draft.enabled) {
        return '启用';
    }
    return '停用';
});

const lastRunText = computed(() => {
    if (data.value && data.value.lastRun) {
        const r = data.value.lastRun;
        let text = r.at + ' · ' + r.trigger + '：成功 ' + r.claimed + ' · 今日已领 ' + r.already_claimed
            + ' · 跳过 ' + r.skipped + ' · 失败 ' + r.failed;
        return text;
    }
    if (data.value && data.value.lastRunSummary) {
        return data.value.lastRunSummary;
    }
    return '还没有运行记录';
});

/** 各展示格式函数（显式判空，不用 || / ?? 兜底） */
function fmtPoints(v) {
    if (v === null || v === undefined) {
        return '—';
    }
    return String(v);
}

function fmtClock(v) {
    if (!v) {
        return '—';
    }
    return String(v);
}

function rowCheckinLabel(row) {
    const st = row.checkinStatus;
    if (st === 'already' || st === 'claimed') {
        return '今日已到账';
    }
    if (st === 'claimable') {
        return '待领取';
    }
    if (st === 'pending') {
        return '待确认';
    }
    if (st === 'unbound') {
        return '未绑设备';
    }
    if (st === 'ineligible') {
        return '不满足条件';
    }
    if (st === 'busy') {
        return '查询中';
    }
    return '—';
}

function rowCheckinClass(row) {
    const st = row.checkinStatus;
    if (st === 'already' || st === 'claimed') {
        return 'chip status ok';
    }
    if (st === 'claimable') {
        return 'chip status warn';
    }
    if (st === 'unbound' || st === 'ineligible') {
        return 'chip status danger';
    }
    return 'chip muted';
}

function rowResultClass(row) {
    const lr = row.lastResult;
    if (!lr) {
        return 'chip muted';
    }
    if (lr.status === 'claimed') {
        return 'chip status ok';
    }
    if (lr.status === 'already_claimed') {
        return 'chip status info';
    }
    if (lr.status === 'failed') {
        return 'chip status danger';
    }
    return 'chip muted';
}

function rowResultLabel(row) {
    const lr = row.lastResult;
    if (!lr) {
        return '今日未执行';
    }
    if (lr.status === 'claimed') {
        return '领取成功';
    }
    if (lr.status === 'already_claimed') {
        return '今日已领';
    }
    if (lr.status === 'skipped') {
        return '跳过';
    }
    if (lr.status === 'failed') {
        return '失败';
    }
    return '已执行';
}

function rowTimeText(row) {
    const lr = row.lastResult;
    if (!lr) {
        return '—';
    }
    if (lr.finishedAt) {
        return lr.finishedAt;
    }
    return '—';
}

function rowMessage(row) {
    const lr = row.lastResult;
    if (!lr) {
        return '还没有运行记录，可点「领取此号」或顶部「全部领取」试跑。';
    }
    let extra = '';
    if (lr.stage) {
        extra = '（stage ' + lr.stage + '）';
    }
    let msg = lr.message;
    if (!msg) {
        msg = '—';
    }
    return msg + extra;
}

function rowCreditsText(row) {
    return fmtPoints(row.credits);
}

function rowGatewayNote(row) {
    const parts = [];
    if (row.gatewayName && row.gatewayName !== row.nickname) {
        parts.push('网关名：' + row.gatewayName);
    }
    if (row.needsRelogin === true) {
        parts.push('网关登录态需重登');
    }
    if (row.disabled === true) {
        parts.push('hub 已停用');
    }
    if (parts.length === 0) {
        return 'hub uid ' + row.uid;
    }
    return 'hub uid ' + row.uid + ' · ' + parts.join(' · ');
}

let timer = null;
function scheduleLoop() {
    let delay = 15000;
    if (isRunning.value) {
        delay = 3000;
    }
    timer = setTimeout(async () => {
        nowTick.value = Date.now();
        await pullStatus(true);
        if (!timerClosed) {
            scheduleLoop();
        }
    }, delay);
}
let timerClosed = false;

onMounted(async () => {
    await pullStatus(false);
    scheduleLoop();
});

onBeforeUnmount(() => {
    timerClosed = true;
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
});
</script>

<template>
    <div class="cc-page">
        <div class="cc-tabs">
            <button
                class="cc-tab"
                :class="{ active: activeTab === 'raccoon' }"
                @click="activeTab = 'raccoon'"
            >小浣熊每日积分</button>
            <button
                class="cc-tab"
                :class="{ active: activeTab === 'loomy' }"
                @click="activeTab = 'loomy'"
            >Loomy 每日签到</button>
        </div>
        <template v-if="activeTab === 'raccoon'">
        <div class="cc-toolbar">
            <div class="cc-toolbar-note">
                独立于「每日签到」运行：不占自动签到队列、不计入自动签到进度分母 · 当前支持小浣熊每日积分（笔记本 workbuddy2api-hub 自动过滑块领取，按网关绑定出口走代理）
            </div>
            <div class="cc-toolbar-actions">
                <span class="chip status info" v-if="isRunning">正在执行</span>
                <button class="btn small" :disabled="loading" @click="pullStatus(false)">刷新页面</button>
                <button class="btn small" :disabled="acting || isRunning" @click="pullGatewaySnapshot">同步并刷新账号</button>
            </div>
        </div>

        <div v-if="errorText" class="cc-alert danger">{{ errorText }}</div>
        <div v-if="okText" class="cc-alert ok">{{ okText }}</div>

        <div v-if="runningInfo" class="cc-alert running">
            <div class="cc-run-title">
                正在执行：{{ runningInfo.trigger }} · 已完成 {{ runningInfo.doneCount }} / {{ runningInfo.totalCount }} 个号
                <span v-if="runningInfo.currentNickname">（当前 {{ runningInfo.currentNickname }}）</span>
            </div>
            <div class="cc-run-note">{{ runningInfo.note }}</div>
        </div>

        <div class="cc-grid-2">
            <section class="cc-card">
                <div class="cc-card-head">
                    <div>
                        <div class="cc-card-title">定时自动领取</div>
                        <div class="cc-card-sub">由 Router 服务内置定时器执行 · 到点调笔记本 workbuddy2api-hub 领取 · 随 Router 启停 · 不用 Windows 计划任务</div>
                    </div>
                </div>
                <div class="cc-time-row">
                    <div class="cc-time-item">
                        <label class="cc-label">主轮开始时间（北京时间）</label>
                        <input v-model="draft.mainTime" type="time" class="cc-input time-input" />
                    </div>
                    <div class="cc-time-item">
                        <label class="cc-label">晚场轮时间（只补当天未领成的号）</label>
                        <input v-model="draft.eveningTime" type="time" class="cc-input time-input" />
                    </div>
                </div>
                <div class="cc-actions-line">
                    <NSwitch :value="draft.enabled" @update:value="(v) => { draft.enabled = v; }" />
                    <span class="cc-muted">定时开关：{{ draftEnabledText }}</span>
                    <button class="btn primary small" :disabled="acting" @click="onSaveConfig">保存定时设置</button>
                </div>
                <div class="cc-help">
                    主轮：到点后先随机错峰 0–5 分钟，再逐号串行调 hub 领取（每号约 1–3 分钟）；
                    晚场轮：今天已经领到的号自动跳过，只补未领成的号；进程重启错过主轮会在当天补跑一次。
                    每轮领取前先从网关现导最新登录态给 hub（只导 access_token，不导 refresh_token，刷新权仍在网关）。
                </div>
                <div class="cc-health-line">
                    <span class="cc-muted">最近一次运行：{{ lastRunText }}</span>
                </div>
            </section>

            <section class="cc-card">
                <div class="cc-card-head">
                    <div>
                        <div class="cc-card-title">workbuddy2api-hub 版本</div>
                        <div class="cc-card-sub">hub 地址 {{ hubBaseUrlText }} · 当前版本读 hub /updates · 最新发布由 Router 直查 GitHub releases（缓存 6 小时）</div>
                    </div>
                </div>
                <div class="cc-version-row">
                    <div class="cc-version-item">
                        <div class="cc-label">当前版本</div>
                        <div class="cc-version-value">{{ currentVersionText }}</div>
                    </div>
                    <div class="cc-version-item">
                        <div class="cc-label">最新发布</div>
                        <div class="cc-version-value">{{ latestVersionText }}</div>
                    </div>
                    <div class="cc-version-item">
                        <div class="cc-label">升级状态</div>
                        <div>
                            <span :class="versionBadgeClass">{{ versionBadgeText }}</span>
                        </div>
                    </div>
                </div>
                <div v-if="versionNoteText" class="cc-help">{{ versionNoteText }}</div>
                <div class="cc-actions-line">
                    <button class="btn primary small" :disabled="acting" @click="onCheckUpdate">检查更新</button>
                    <span class="cc-muted">上次检查：{{ fmtClock(versionInfo.at) }} · 上次成功：{{ fmtClock(versionInfo.lastSuccessAt) }}</span>
                </div>
                <div class="cc-help">
                    升级 hub 走笔记本手工换包流程（项目技能 upgrade-agent2api-gateway 旁的 hub 升级脚本），不在此页直接写入。
                </div>
            </section>
        </div>

        <section class="cc-card">
            <div class="cc-card-head">
                <div>
                    <div class="cc-card-title">小浣熊（商汤）每日积分账号</div>
                    <div class="cc-card-sub">
                        今日已完成 {{ todayDoneCount }} / {{ accountsList.length }} 个号 · 网关登录态最近同步：{{ lastSyncText }}
                    </div>
                </div>
                <div class="cc-head-actions">
                    <span class="cc-muted">全部领取：后台逐号串行调 hub（hub 对已领的号秒回跳过）</span>
                    <button class="btn primary small" :disabled="acting || isRunning" @click="onRunAll">全部领取</button>
                </div>
            </div>

            <div class="cc-table-wrap">
                <table class="cc-table">
                    <colgroup>
                        <col style="width: 17%" />
                        <col style="width: 17%" />
                        <col style="width: 7%" />
                        <col style="width: 16%" />
                        <col style="width: 33%" />
                        <col style="width: 10%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>出口代理</th>
                            <th>积分余额</th>
                            <th>hub 今日探测</th>
                            <th>最近领取结果</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in accountsList" :key="row.uid">
                            <td>
                                <div class="cc-cell-main">{{ row.nickname }}</div>
                                <div class="cc-cell-sub">{{ rowGatewayNote(row) }}</div>
                            </td>
                            <td>
                                <div class="cc-cell-main">{{ row.proxyLabel }}</div>
                                <div class="cc-cell-sub" v-if="row.proxyAvailable === true">
                                    <span class="chip status ok" v-if="row.proxyConsistent === true">已绑定网关出口</span>
                                    <span class="chip status warn" v-else>绑定待确认</span>
                                </div>
                                <div class="cc-cell-sub" v-else>{{ row.proxyReason }}</div>
                            </td>
                            <td>
                                <div class="cc-cell-main">{{ rowCreditsText(row) }}</div>
                            </td>
                            <td>
                                <div>
                                    <span :class="rowCheckinClass(row)">{{ rowCheckinLabel(row) }}</span>
                                </div>
                                <div class="cc-cell-sub">{{ row.checkinMessage }}</div>
                                <div class="cc-cell-sub">{{ fmtClock(row.checkinAt) }}</div>
                            </td>
                            <td>
                                <div class="cc-result-line">
                                    <span :class="rowResultClass(row)">{{ rowResultLabel(row) }}</span>
                                    <span class="cc-cell-sub">{{ rowTimeText(row) }}</span>
                                </div>
                                <div class="cc-cell-sub cc-wrap-text">{{ rowMessage(row) }}</div>
                            </td>
                            <td>
                                <button class="btn small" :disabled="acting || isRunning || row.disabled === true" @click="onRunOne(row)">领取此号</button>
                            </td>
                        </tr>
                        <tr v-if="accountsList.length === 0">
                            <td colspan="6" class="cc-empty">还没有 hub 账号快照，点右上角「同步并刷新账号」读取</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </section>
        </template>
        <CustomCheckinLoomy v-else />
    </div>
</template>

<style scoped>
.cc-page {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-bottom: 8px;
}

.cc-tabs {
    display: flex;
    align-items: center;
    gap: 8px;
    border-bottom: 1px solid var(--vr-card-border, #e2e8f0);
    padding-bottom: 6px;
}

.cc-tab {
    padding: 6px 14px;
    border: 1px solid var(--vr-card-border, #cbd5e1);
    border-radius: var(--radius-sm, 8px);
    background: var(--panel, #ffffff);
    color: var(--text, #0f172a);
    font-size: 13px;
    cursor: pointer;
}

.cc-tab.active {
    border-color: #4f46e5;
    background: #eef2ff;
    color: #4338ca;
    font-weight: 650;
}

.cc-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
}

.cc-toolbar-note {
    font-size: 13px;
    color: var(--muted, #64748b);
}

.cc-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.cc-alert {
    padding: 10px 14px;
    border-radius: var(--radius-sm, 8px);
    font-size: 13px;
    border: 1px solid transparent;
}

.cc-alert.danger {
    border-color: #fecaca;
    background: var(--danger-soft, #fef2f2);
    color: var(--danger, #dc2626);
}

.cc-alert.ok {
    border-color: #bbf7d0;
    background: #f0fdf4;
    color: #15803d;
}

.cc-alert.running {
    border-color: #bfdbfe;
    background: #eff6ff;
    color: #1d4ed8;
}

.cc-run-title {
    font-weight: 650;
    font-size: 13px;
}

.cc-run-note {
    margin-top: 4px;
    font-size: 12px;
}

.cc-grid-2 {
    display: grid;
    grid-template-columns: 50% 50%;
    gap: 10px;
}

@media (max-width: 1200px) {
    .cc-grid-2 {
        grid-template-columns: 100%;
    }
}

.cc-card {
    position: relative;
    background-color: var(--panel, #ffffff);
    border: 1px solid var(--vr-card-border, #e2e8f0);
    border-radius: var(--radius, 10px);
    padding: 11px 14px;
    box-shadow: var(--vr-card-shadow, none);
}

.cc-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 7px;
}

.cc-card-head > div {
    min-width: 0;
}

.cc-card-title {
    font-size: 14px;
    font-weight: 650;
    color: var(--text, #0f172a);
}

.cc-card-sub {
    margin-top: 2px;
    font-size: 12px;
    line-height: 1.45;
    color: var(--muted, #64748b);
}

.cc-time-row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 2px;
}

.cc-time-item {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.cc-label {
    font-size: 12px;
    line-height: 1.35;
    color: var(--text, #0f172a);
}

.cc-input {
    flex: 1;
    min-width: 0;
    padding: 5px 8px;
    border: 1px solid var(--vr-card-border, #cbd5e1);
    border-radius: var(--radius-sm, 8px);
    background: var(--panel, #ffffff);
    color: var(--text, #0f172a);
    font-size: 12px;
}

.time-input {
    max-width: 150px;
}

.cc-actions-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 8px;
}

.cc-actions-line :deep(.n-switch) {
    flex-shrink: 0;
}

.cc-muted {
    font-size: 12px;
    color: var(--muted, #64748b);
}

.cc-help {
    margin-top: 7px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--muted, #64748b);
}

.cc-health-line {
    margin-top: 8px;
    padding-top: 6px;
    border-top: 1px dashed var(--vr-card-border, #e2e8f0);
}

.cc-version-row {
    display: flex;
    align-items: flex-start;
    gap: 18px;
    margin-bottom: 2px;
}

.cc-version-item {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.cc-version-value {
    font-size: 15px;
    font-weight: 650;
    color: var(--text, #0f172a);
}

.cc-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: flex-end;
}

.cc-table-wrap {
    width: 100%;
    overflow-x: auto;
}

.cc-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
}

.cc-table th {
    text-align: left;
    padding: 5px 8px;
    font-size: 12px;
    color: var(--muted, #64748b);
    border-bottom: 1px solid var(--vr-card-border, #e2e8f0);
    font-weight: 600;
}

.cc-table td {
    padding: 6px 8px;
    vertical-align: top;
    border-bottom: 1px solid var(--vr-card-border, #eef2f7);
}

.cc-cell-main {
    color: var(--text, #0f172a);
    font-weight: 550;
    line-height: 1.35;
    word-break: break-word;
}

.cc-cell-sub {
    margin-top: 2px;
    font-size: 12px;
    line-height: 1.4;
    color: var(--muted, #64748b);
}

.cc-result-line {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.cc-wrap-text {
    line-height: 1.45;
    word-break: break-word;
}

.cc-empty {
    text-align: center;
    color: var(--muted, #64748b);
    padding: 20px 0;
}
</style>
