<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { NSwitch } from 'naive-ui';
import {
    fetchLoomyCheckinStatus,
    refreshLoomyCheckinAccounts,
    saveLoomyCheckinConfig,
    runLoomyCheckinNow,
    checkLoomySolverUpdate
} from '../api.js';

/**
 * 自定义签到 · Loomy 每日签到面板（挂在「自定义签到」页的 Loomy 标签页）。
 *
 * - 定时由 Router 进程内定时器执行，不占每日签到队列；
 * - 领取由笔记本本机 Python 脚本完成（查汇总 → 签到 → 极验 V4 求解 → 提交验证 → 重放 → 回读确认）；
 * - 每个号严格按网关绑定的代理出口请求，代理不可用直接跳过，绝不回退直连；
 * - 页面展示求解器 PyPasser 版本与是否有新版本；页面只轮询本地状态接口。
 */
const data = ref(null);
const loading = ref(false);
const acting = ref(false);
const errorText = ref('');
const okText = ref('');
const nowTick = ref(Date.now());

const draft = reactive({
    enabled: true,
    mainTime: '09:53',
    eveningTime: '20:53'
});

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
        const next = await fetchLoomyCheckinStatus();
        applyStatus(next);
        if (!silent) {
            errorText.value = '';
        }
    } catch (err) {
        showError('读取 Loomy 自定义签到状态失败：' + err.message);
    } finally {
        loading.value = false;
    }
}

async function pullGatewaySnapshot() {
    acting.value = true;
    try {
        const next = await refreshLoomyCheckinAccounts();
        applyStatus(next);
        showOk('已从网关同步 Loomy 账号、自检求解器并探测今日签到状态');
    } catch (err) {
        showError(err.message);
    } finally {
        acting.value = false;
    }
}

async function onSaveConfig() {
    acting.value = true;
    try {
        const next = await saveLoomyCheckinConfig({
            enabled: draft.enabled === true,
            mainTime: draft.mainTime,
            eveningTime: draft.eveningTime
        });
        applyStatus(next);
        showOk('Loomy 定时自动领取设置已保存（立即生效，无需重启 Router）');
    } catch (err) {
        showError('保存 Loomy 定时设置失败：' + err.message);
    } finally {
        acting.value = false;
    }
}

async function onRun(uids) {
    acting.value = true;
    try {
        const res = await runLoomyCheckinNow(uids);
        let okMsg = '已开始后台领取';
        if (res && res.message) {
            okMsg = String(res.message);
        }
        showOk(okMsg);
        await pullStatus(true);
    } catch (err) {
        showError('启动 Loomy 领取失败：' + err.message);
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
        const res = await checkLoomySolverUpdate();
        if (data.value && res && res.versionCheck) {
            data.value = { ...data.value, versionCheck: res.versionCheck };
        }
        let vc = null;
        if (res && res.versionCheck) {
            vc = res.versionCheck;
        }
        if (vc && vc.ok === true) {
            if (vc.updateAvailable === true) {
                showOk('检查完成：PyPasser 有新版本 ' + vc.latestVersion + '，可用 pip 升级');
            } else {
                showOk('检查完成：PyPasser 已是最新');
            }
        } else {
            let reason = '';
            if (vc && vc.error) {
                reason = vc.error;
            }
            showError('求解器版本检查未通过：' + reason);
        }
    } catch (err) {
        showError('检查求解器更新失败：' + err.message);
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

const solverInfo = computed(() => {
    if (data.value && data.value.solverCheck) {
        return data.value.solverCheck;
    }
    return {
        at: '',
        ok: false,
        pythonVersion: '',
        pypasserVersion: '',
        pythonPath: '',
        error: '尚未自检'
    };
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
        updateAvailable: false,
        ok: false,
        error: '尚未检查'
    };
});

const solverStatusClass = computed(() => {
    const s = solverInfo.value;
    if (s.ok === true) {
        return 'chip status ok';
    }
    if (s.at) {
        return 'chip status danger';
    }
    return 'chip muted';
});

const solverStatusText = computed(() => {
    const s = solverInfo.value;
    if (s.ok === true) {
        return '可用';
    }
    if (s.at) {
        return '不可用';
    }
    return '尚未自检';
});

const solverStatusNote = computed(() => {
    const s = solverInfo.value;
    if (s.ok === true) {
        let text = 'Python ' + s.pythonVersion + ' · PyPasser v' + s.pypasserVersion;
        return text;
    }
    if (s.error) {
        return s.error;
    }
    return '尚未自检';
});

const solverPythonPath = computed(() => {
    const s = solverInfo.value;
    if (s.pythonPath) {
        return s.pythonPath;
    }
    if (data.value && data.value.pythonPath) {
        return data.value.pythonPath;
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
        return 'v' + String(v);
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
        return 'PyPI 最新版 ' + latestVersionText.value;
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
        return r.at + ' · ' + r.trigger + '：成功 ' + r.claimed + ' · 今日已领 ' + r.already_claimed
            + ' · 跳过 ' + r.skipped + ' · 失败 ' + r.failed;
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

function rowProbeLabel(row) {
    const st = row.probeStatus;
    if (st === 'claimed') {
        return '今日已领';
    }
    if (st === 'available') {
        return '待领取';
    }
    if (st === 'blocked') {
        return '出口不可用';
    }
    if (st === 'error') {
        return '探测失败';
    }
    if (!st) {
        return '尚未探测';
    }
    return st;
}

function rowProbeClass(row) {
    const st = row.probeStatus;
    if (st === 'claimed') {
        return 'chip status ok';
    }
    if (st === 'available') {
        return 'chip status warn';
    }
    if (st === 'blocked' || st === 'error') {
        return 'chip status danger';
    }
    return 'chip muted';
}

function rowProbePointsText(row) {
    return fmtPoints(row.probePoints);
}

function rowProbeAmountText(row) {
    return fmtPoints(row.probeAmount);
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

function rowProxyClass(row) {
    if (row.proxyAvailable === true) {
        return 'chip status ok';
    }
    return 'chip status danger';
}

function rowProxyBadge(row) {
    if (row.proxyAvailable === true) {
        return '已按网关绑定出口';
    }
    return '出口不可用';
}

let timer = null;
let timerClosed = false;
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
    <div class="cl-page">
        <div class="cl-toolbar">
            <div class="cl-toolbar-note">
                独立于「每日签到」运行 · 网关 Loomy 登录态 + 按账号绑定代理出口 · 笔记本本机 Python 完成极验 V4 与领取
            </div>
            <div class="cl-toolbar-actions">
                <span class="chip status info" v-if="isRunning">正在执行</span>
                <button class="btn small" :disabled="loading" @click="pullStatus(false)">刷新页面</button>
                <button class="btn small" :disabled="acting || isRunning" @click="pullGatewaySnapshot">同步并刷新账号</button>
            </div>
        </div>

        <div v-if="errorText" class="cl-alert danger">{{ errorText }}</div>
        <div v-if="okText" class="cl-alert ok">{{ okText }}</div>

        <div v-if="runningInfo" class="cl-alert running">
            <div class="cl-run-title">
                正在执行：{{ runningInfo.trigger }} · 已完成 {{ runningInfo.doneCount }} / {{ runningInfo.totalCount }} 个号
                <span v-if="runningInfo.currentNickname">（当前 {{ runningInfo.currentNickname }}）</span>
            </div>
            <div class="cl-run-note">{{ runningInfo.note }}</div>
        </div>

        <div class="cl-grid-2">
            <section class="cl-card">
                <div class="cl-card-head">
                    <div>
                        <div class="cl-card-title">定时自动领取</div>
                        <div class="cl-card-sub">由 Router 服务内置定时器执行 · 到点逐号串行调用本机 Python 领取 · 随 Router 启停 · 不用 Windows 计划任务</div>
                    </div>
                </div>
                <div class="cl-time-row">
                    <div class="cl-time-item">
                        <label class="cl-label">主轮开始时间（北京时间）</label>
                        <input v-model="draft.mainTime" type="time" class="cl-input time-input" />
                    </div>
                    <div class="cl-time-item">
                        <label class="cl-label">晚场轮时间（只补当天未领成的号）</label>
                        <input v-model="draft.eveningTime" type="time" class="cl-input time-input" />
                    </div>
                </div>
                <div class="cl-actions-line">
                    <NSwitch :value="draft.enabled" @update:value="(v) => { draft.enabled = v; }" />
                    <span class="cl-muted">定时开关：{{ draftEnabledText }}</span>
                    <button class="btn primary small" :disabled="acting" @click="onSaveConfig">保存定时设置</button>
                </div>
                <div class="cl-help">
                    主轮：到点后先随机错峰 0–5 分钟，再逐号串行调用本机 Python（含极验 V4 求解，单号上限约 95 秒）；
                    晚场轮：今天已经领到的号自动跳过，只补未领成的号；进程重启错过主轮会在当天补跑一次。
                    每轮领取前现导网关 Loomy 登录态与代理绑定，凭证和代理密码只经 stdin 交给 Python，不落盘不进日志。
                </div>
                <div class="cl-health-line">
                    <span class="cl-muted">最近一次运行：{{ lastRunText }}</span>
                </div>
            </section>

            <section class="cl-card">
                <div class="cl-card-head">
                    <div>
                        <div class="cl-card-title">安全验证求解器（PyPasser）</div>
                        <div class="cl-card-sub">本机 Python 依赖 · 当前版本来自求解器自检 · 最新版本由 Router 直查 PyPI（缓存 6 小时）</div>
                    </div>
                </div>
                <div class="cl-version-row">
                    <div class="cl-version-item">
                        <div class="cl-label">求解器状态</div>
                        <div>
                            <span :class="solverStatusClass">{{ solverStatusText }}</span>
                        </div>
                    </div>
                    <div class="cl-version-item">
                        <div class="cl-label">当前版本</div>
                        <div class="cl-version-value">{{ currentVersionText }}</div>
                    </div>
                    <div class="cl-version-item">
                        <div class="cl-label">PyPI 最新</div>
                        <div class="cl-version-value">{{ latestVersionText }}</div>
                    </div>
                    <div class="cl-version-item">
                        <div class="cl-label">升级状态</div>
                        <div>
                            <span :class="versionBadgeClass">{{ versionBadgeText }}</span>
                        </div>
                    </div>
                </div>
                <div class="cl-help">{{ solverStatusNote }}</div>
                <div v-if="versionNoteText" class="cl-help">{{ versionNoteText }}</div>
                <div class="cl-actions-line">
                    <button class="btn primary small" :disabled="acting" @click="onCheckUpdate">检查求解器更新</button>
                    <span class="cl-muted">上次检查：{{ fmtClock(versionInfo.at) }} · 上次成功：{{ fmtClock(versionInfo.lastSuccessAt) }}</span>
                </div>
                <div class="cl-help">
                    求解器自检时间：{{ fmtClock(solverInfo.at) }} · Python：{{ solverPythonPath }}
                </div>
                <div class="cl-help">
                    升级求解器走笔记本 pyenv Python 的 pip 手工升级（PyPasser[vision]），不在此页直接写入。
                </div>
            </section>
        </div>

        <section class="cl-card">
            <div class="cl-card-head">
                <div>
                    <div class="cl-card-title">Loomy 每日签到账号</div>
                    <div class="cl-card-sub">
                        今日已完成 {{ todayDoneCount }} / {{ accountsList.length }} 个号 · 网关登录态与出口最近同步：{{ lastSyncText }}
                    </div>
                </div>
                <div class="cl-head-actions">
                    <span class="cl-muted">全部领取：后台逐号串行执行，已领的号自动跳过</span>
                    <button class="btn primary small" :disabled="acting || isRunning" @click="onRunAll">全部领取</button>
                </div>
            </div>

            <div class="cl-table-wrap">
                <table class="cl-table">
                    <colgroup>
                        <col style="width: 16%" />
                        <col style="width: 17%" />
                        <col style="width: 18%" />
                        <col style="width: 39%" />
                        <col style="width: 10%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>账号</th>
                            <th>出口代理</th>
                            <th>今日签到状态</th>
                            <th>最近领取结果</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in accountsList" :key="row.uid">
                            <td>
                                <div class="cl-cell-main">{{ row.name }}</div>
                                <div class="cl-cell-sub">uid {{ row.uid }}</div>
                            </td>
                            <td>
                                <div class="cl-cell-main">{{ row.proxyLabel }}</div>
                                <div class="cl-cell-sub">
                                    <span :class="rowProxyClass(row)">{{ rowProxyBadge(row) }}</span>
                                </div>
                                <div class="cl-cell-sub" v-if="row.proxyAvailable !== true">{{ row.proxyReason }}</div>
                            </td>
                            <td>
                                <div>
                                    <span :class="rowProbeClass(row)">{{ rowProbeLabel(row) }}</span>
                                </div>
                                <div class="cl-cell-sub">积分：{{ rowProbePointsText(row) }} · 奖励：{{ rowProbeAmountText(row) }}</div>
                                <div class="cl-cell-sub" v-if="row.probeBusinessDate">业务日：{{ row.probeBusinessDate }}</div>
                                <div class="cl-cell-sub" v-if="row.probeMessage">{{ row.probeMessage }}</div>
                                <div class="cl-cell-sub">{{ fmtClock(row.probeAt) }}</div>
                            </td>
                            <td>
                                <div class="cl-result-line">
                                    <span :class="rowResultClass(row)">{{ rowResultLabel(row) }}</span>
                                    <span class="cl-cell-sub">{{ rowTimeText(row) }}</span>
                                </div>
                                <div class="cl-cell-sub cl-wrap-text">{{ rowMessage(row) }}</div>
                            </td>
                            <td>
                                <button
                                    class="btn small"
                                    :disabled="acting || isRunning || row.proxyAvailable !== true"
                                    @click="onRunOne(row)"
                                >领取此号</button>
                            </td>
                        </tr>
                        <tr v-if="accountsList.length === 0">
                            <td colspan="5" class="cl-empty">还没有 Loomy 账号快照，点右上角「同步并刷新账号」读取</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </section>
    </div>
</template>

<style scoped>
.cl-page {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-bottom: 8px;
}

.cl-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
}

.cl-toolbar-note {
    font-size: 13px;
    color: var(--muted, #64748b);
}

.cl-toolbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
}

.cl-alert {
    padding: 10px 14px;
    border-radius: var(--radius-sm, 8px);
    font-size: 13px;
    border: 1px solid transparent;
}

.cl-alert.danger {
    border-color: #fecaca;
    background: var(--danger-soft, #fef2f2);
    color: var(--danger, #dc2626);
}

.cl-alert.ok {
    border-color: #bbf7d0;
    background: #f0fdf4;
    color: #15803d;
}

.cl-alert.running {
    border-color: #bfdbfe;
    background: #eff6ff;
    color: #1d4ed8;
}

.cl-run-title {
    font-weight: 650;
    font-size: 13px;
}

.cl-run-note {
    margin-top: 4px;
    font-size: 12px;
}

.cl-grid-2 {
    display: grid;
    grid-template-columns: 50% 50%;
    gap: 10px;
}

@media (max-width: 1200px) {
    .cl-grid-2 {
        grid-template-columns: 100%;
    }
}

.cl-card {
    position: relative;
    background-color: var(--panel, #ffffff);
    border: 1px solid var(--vr-card-border, #e2e8f0);
    border-radius: var(--radius, 10px);
    padding: 11px 14px;
    box-shadow: var(--vr-card-shadow, none);
}

.cl-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 7px;
}

.cl-card-head > div {
    min-width: 0;
}

.cl-card-title {
    font-size: 14px;
    font-weight: 650;
    color: var(--text, #0f172a);
}

.cl-card-sub {
    margin-top: 2px;
    font-size: 12px;
    line-height: 1.45;
    color: var(--muted, #64748b);
}

.cl-time-row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 2px;
}

.cl-time-item {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.cl-label {
    font-size: 12px;
    line-height: 1.35;
    color: var(--text, #0f172a);
}

.cl-input {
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

.cl-actions-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 8px;
}

.cl-actions-line :deep(.n-switch) {
    flex-shrink: 0;
}

.cl-muted {
    font-size: 12px;
    color: var(--muted, #64748b);
}

.cl-help {
    margin-top: 7px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--muted, #64748b);
}

.cl-health-line {
    margin-top: 8px;
    padding-top: 6px;
    border-top: 1px dashed var(--vr-card-border, #e2e8f0);
}

.cl-version-row {
    display: flex;
    align-items: flex-start;
    gap: 18px;
    margin-bottom: 2px;
    flex-wrap: wrap;
}

.cl-version-item {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
}

.cl-version-value {
    font-size: 15px;
    font-weight: 650;
    color: var(--text, #0f172a);
}

.cl-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: flex-end;
}

.cl-table-wrap {
    width: 100%;
    overflow-x: auto;
}

.cl-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
}

.cl-table th {
    text-align: left;
    padding: 5px 8px;
    font-size: 12px;
    color: var(--muted, #64748b);
    border-bottom: 1px solid var(--vr-card-border, #e2e8f0);
    font-weight: 600;
}

.cl-table td {
    padding: 6px 8px;
    vertical-align: top;
    border-bottom: 1px solid var(--vr-card-border, #eef2f7);
}

.cl-cell-main {
    color: var(--text, #0f172a);
    font-weight: 550;
    line-height: 1.35;
    word-break: break-word;
}

.cl-cell-sub {
    margin-top: 2px;
    font-size: 12px;
    line-height: 1.4;
    color: var(--muted, #64748b);
}

.cl-result-line {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.cl-wrap-text {
    line-height: 1.45;
    word-break: break-word;
}

.cl-empty {
    text-align: center;
    color: var(--muted, #64748b);
    padding: 20px 0;
}
</style>
