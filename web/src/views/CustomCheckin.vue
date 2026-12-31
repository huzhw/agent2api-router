<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { NSwitch } from 'naive-ui';
import {
    fetchCustomCheckinStatus,
    refreshCustomCheckinAccounts,
    saveCustomCheckinConfig,
    saveCustomCheckinSecrets,
    runCustomCheckinNow,
    runCustomCheckinSelfTest
} from '../api.js';

/**
 * 自定义签到页（独立于「每日签到」）。
 *
 * 定位：处理「官方要求用户手动点领、普通 HTTP 签到过不去验证码」的积分，当前为小浣熊每日积分。
 * - 定时由 Router 进程内定时器执行（不依赖 Windows 计划任务），不进入每日签到的队列、分母与重试规则；
 * - 密钥只写不回显：云码 token 与账号密码留空表示不修改，页面只展示「已配置 / 未配置」；
 * - 页面只读本地状态接口轮询（有任务在跑时 3 秒一次，平时 15 秒一次），离开页面即清理定时器。
 */
const data = ref(null);
const loading = ref(false);
const acting = ref(false);
const errorText = ref('');
const okText = ref('');
const nowTick = ref(Date.now());

const draft = reactive({
    enabled: true,
    mainTime: '09:30',
    eveningTime: '18:40'
});
const tokenInput = ref('');
const passwordInputs = reactive({});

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
        showOk('已读取网关最新的账号昵称、代理出口绑定与登录状态');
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

async function onSaveSecrets() {
    const payload = {};
    const t = tokenInput.value.trim();
    if (t) {
        payload.yimaToken = t;
    }
    const pw = {};
    let hasPw = false;
    for (const [phone, val] of Object.entries(passwordInputs)) {
        const v = String(val).trim();
        if (v) {
            pw[phone] = v;
            hasPw = true;
        }
    }
    if (hasPw) {
        payload.passwords = pw;
    }
    if (!payload.yimaToken && !payload.passwords) {
        showError('没有填写新的 token 或密码：留空的项不会修改');
        return;
    }
    acting.value = true;
    try {
        const next = await saveCustomCheckinSecrets(payload);
        applyStatus(next);
        tokenInput.value = '';
        for (const k of Object.keys(passwordInputs)) {
            passwordInputs[k] = '';
        }
        showOk('密钥已安全写入本地受限文件（页面不回显明文）');
    } catch (err) {
        showError('保存密钥失败：' + err.message);
    } finally {
        acting.value = false;
    }
}

async function onRun(tails) {
    acting.value = true;
    try {
        const res = await runCustomCheckinNow(tails);
        showOk(res.message || '已开始后台领取');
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
    await onRun([row.tail]);
}

async function onSelfTest() {
    acting.value = true;
    try {
        const res = await runCustomCheckinSelfTest();
        showOk(res.message || '滑块自检已开始');
        await pullStatus(true);
    } catch (err) {
        showError('启动滑块自检失败：' + err.message);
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

const secretsInfo = computed(() => {
    if (data.value && data.value.secrets) {
        return data.value.secrets;
    }
    return { hasYimaToken: false, passwordConfiguredCount: 0, bindingCount: 0 };
});

const yimaTokenStatusText = computed(() => {
    if (secretsInfo.value.hasYimaToken) {
        return '已配置';
    }
    return '未配置';
});

const passwordSummaryText = computed(() => {
    return '已配置密码 ' + secretsInfo.value.passwordConfiguredCount + ' / ' + secretsInfo.value.bindingCount + ' 个账号';
});

const draftEnabledText = computed(() => {
    if (draft.enabled) {
        return '启用';
    }
    return '停用';
});

function passwordStateLabel(row) {
    if (row.hasPassword) {
        return '已配置';
    }
    return '未配置';
}

function passwordPlaceholder(row) {
    if (row.hasPassword) {
        return '已配置密码，留空不修改';
    }
    return '未配置，请输入登录密码';
}

function selfTestChipClass(info) {
    if (info.ok) {
        return 'chip status ok';
    }
    return 'chip status danger';
}

function selfTestBadgeText(info) {
    if (info.ok) {
        return '自检通过';
    }
    return '自检未通过';
}

const selfTestInfo = computed(() => {
    if (data.value && data.value.selfTest) {
        return data.value.selfTest;
    }
    return null;
});

const lastRefreshText = computed(() => {
    if (data.value && data.value.lastRefreshAt) {
        return data.value.lastRefreshAt;
    }
    return '尚未刷新';
});

/** 各展示格式函数（显式判空，不用 || 或 ?? 兜底） */
function fmtPoints(v) {
    if (v === null || v === undefined) {
        return '—';
    }
    return String(v);
}

function rowCreditText(row) {
    const lr = row.lastResult;
    if (!lr) {
        return '—';
    }
    return fmtPoints(lr.credit) + ' / ' + fmtPoints(lr.remaining);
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
    if (lr.status === 'failed' || lr.status === 'skipped_proxy') {
        return 'chip status danger';
    }
    return 'chip status warn';
}

function rowResultLabel(row) {
    const lr = row.lastResult;
    if (!lr) {
        return '今日未执行';
    }
    return lr.statusLabel || '已执行';
}

function rowTimeText(row) {
    const lr = row.lastResult;
    if (!lr) {
        return '—';
    }
    return lr.finishedAt || '—';
}

function rowMessage(row) {
    const lr = row.lastResult;
    if (!lr) {
        return '还没有运行记录，可点「领取此号」或顶部「全部领取」试跑。';
    }
    let extra = '';
    if (lr.attemptsUsed) {
        extra = '（尝试 ' + lr.attemptsUsed + ' 轮）';
    }
    return (lr.message || '') + extra;
}

function proxyChipClass(row) {
    if (row.proxyAvailable === false) {
        return 'chip status danger';
    }
    if (row.proxyAvailable === true) {
        return 'chip status ok';
    }
    return 'chip muted';
}

function proxyStatusText(row) {
    if (row.proxyAvailable === false) {
        return '代理异常';
    }
    if (row.proxyAvailable === true) {
        return '代理已就绪';
    }
    return '待刷新';
}

function gatewayReloginText(row) {
    if (row.gatewayNeedsRelogin === null || row.gatewayNeedsRelogin === undefined) {
        return '未知（点刷新读取）';
    }
    if (row.gatewayNeedsRelogin) {
        return '需要重新登录';
    }
    return '正常';
}

let timer = null;
function scheduleLoop() {
    const delay = isRunning.value ? 3000 : 15000;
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
    // 首次打开自动拉一次网关侧代理与昵称（只读 POST，不开浏览器）；失败不阻断页面
    try {
        const next = await refreshCustomCheckinAccounts();
        applyStatus(next);
    } catch (err) {
        // 网关暂不可达时只显示缓存，不弹错挡住操作
    }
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
        <div class="cc-toolbar">
            <div class="cc-toolbar-note">
                独立于「每日签到」运行：不占自动签到队列、不计入自动签到进度分母 · 当前支持小浣熊每日积分
            </div>
            <div class="cc-toolbar-actions">
                <span class="chip status info" v-if="isRunning">正在执行</span>
                <button class="btn small" :disabled="loading" @click="pullStatus(false)">刷新页面</button>
                <button class="btn small" :disabled="acting || isRunning" @click="pullGatewaySnapshot">刷新账号信息</button>
            </div>
        </div>

        <div v-if="errorText" class="cc-alert danger">{{ errorText }}</div>
        <div v-if="okText" class="cc-alert ok">{{ okText }}</div>

        <div v-if="runningInfo" class="cc-alert running">
            <div class="cc-run-title">
                正在执行：{{ runningInfo.triggerLabel }} · 已完成 {{ runningInfo.doneCount }} / {{ runningInfo.totalCount }} 个号
                <span v-if="runningInfo.currentTail">（当前尾号 {{ runningInfo.currentTail }}）</span>
            </div>
            <div class="cc-run-note">{{ runningInfo.note }}</div>
        </div>

        <div class="cc-grid-2">
            <section class="cc-card">
                <div class="cc-card-head">
                    <div>
                        <div class="cc-card-title">定时自动领取</div>
                        <div class="cc-card-sub">由 Router 服务内置定时器执行 · 随 Router 启停 · 不用 Windows 计划任务</div>
                    </div>
                    <NSwitch :value="draft.enabled" @update:value="(v) => { draft.enabled = v; }" />
                </div>
                <div class="cc-form-row">
                    <label class="cc-label">主轮开始时间（北京时间）</label>
                    <input v-model="draft.mainTime" type="time" class="cc-input time-input" />
                </div>
                <div class="cc-form-row">
                    <label class="cc-label">补跑轮时间（只补当天未领成的号）</label>
                    <input v-model="draft.eveningTime" type="time" class="cc-input time-input" />
                </div>
                <div class="cc-actions-line">
                    <button class="btn primary small" :disabled="acting" @click="onSaveConfig">保存定时设置</button>
                    <span class="cc-muted">开关：{{ draftEnabledText }}</span>
                </div>
                <div class="cc-help">
                    主轮：到点后先随机错峰 0–10 分钟，4 个号串行且号与号之间随机隔 10–20 分钟；
                    补跑轮：今天已经领到的号自动跳过，只补失败的号。出口代理始终跟随网关绑定，代理失效宁可跳过也不改直连。
                </div>
            </section>

            <section class="cc-card">
                <div class="cc-card-head">
                    <div>
                        <div class="cc-card-title">打码平台与密钥（只写不回显）</div>
                        <div class="cc-card-sub">密码与 token 保存在笔记本本地受限权限文件中，不进 MySQL、不进日志、不回传明文</div>
                    </div>
                    <span class="chip status info">{{ yimaTokenStatusText }}</span>
                </div>
                <div class="cc-form-row">
                    <label class="cc-label">云码打码 token（当前：{{ yimaTokenStatusText }}）</label>
                    <input v-model="tokenInput" type="password" class="cc-input" placeholder="粘贴新 token 后保存（留空不修改）" autocomplete="off" />
                </div>
                <div class="cc-muted-line">{{ passwordSummaryText }}（以下账号密码均独立保存）</div>
                <details class="cc-details">
                    <summary>展开修改账号登录密码（4 个手机号）</summary>
                    <div v-for="row in accountsList" :key="row.gatewayAccountId" class="cc-form-row">
                        <label class="cc-label">{{ row.phoneMasked }}（尾号 {{ row.tail }}）</label>
                        <input
                            v-model="passwordInputs[row.tail]"
                            type="password"
                            class="cc-input"
                            :placeholder="passwordPlaceholder(row)"
                            autocomplete="off"
                        />
                    </div>
                </details>
                <div class="cc-actions-line">
                    <button class="btn primary small" :disabled="acting" @click="onSaveSecrets">保存填写的密钥</button>
                    <span class="cc-muted">保存成功后输入框会自动清空</span>
                </div>
            </section>
        </div>

        <section class="cc-card">
            <div class="cc-card-head">
                <div>
                    <div class="cc-card-title">滑块链路自检（零业务副作用）</div>
                    <div class="cc-card-sub">走官方同参数阿里云验证：无痕验证被小浣熊复核拒绝后自动升级为滑块，按滑块类型直接拖动到最右或云码识图 + 轨迹拖动；拿到验证参数立即停下，绝不提交领取、不发短信</div>
                </div>
                <button class="btn small" :disabled="acting || isRunning" @click="onSelfTest">运行滑块自检</button>
            </div>
            <div v-if="selfTestInfo" class="cc-selftest-box">
                <div class="cc-selftest-top">
                    <span :class="selfTestChipClass(selfTestInfo)">
                        {{ selfTestBadgeText(selfTestInfo) }}
                    </span>
                    <span class="cc-muted">本次云码消耗积分：{{ fmtPoints(selfTestInfo.costScore) }}</span>
                    <span class="cc-muted">剩余云码积分：{{ fmtPoints(selfTestInfo.scoreAfter) }}</span>
                    <span class="cc-muted">{{ selfTestInfo.finishedAt }}</span>
                </div>
                <div class="cc-selftest-msg">{{ selfTestInfo.message }}</div>
            </div>
            <div v-else class="cc-help">还没有跑过自检。点右上角按钮验证「无痕验证升级滑块 → 轨迹拖动 / 云码识图 → 拿到验证参数」整条链路，全程不碰小浣熊积分与短信。</div>
        </section>

        <section class="cc-card">
            <div class="cc-card-head">
                <div>
                    <div class="cc-card-title">小浣熊（商汤）每日积分账号</div>
                    <div class="cc-card-sub">
                        今日已完成 {{ todayDoneCount }} / {{ accountsList.length }} 个号 · 网关信息最近刷新：{{ lastRefreshText }}
                    </div>
                </div>
                <div class="cc-head-actions">
                    <span class="cc-muted">全部领取：后台串行，号间随机隔 3–5 分钟（自动轮为 10–20 分钟）</span>
                    <button class="btn primary small" :disabled="acting || isRunning" @click="onRunAll">全部领取</button>
                </div>
            </div>

            <div class="cc-table-wrap">
                <table class="cc-table">
                    <colgroup>
                        <col style="width: 17%" />
                        <col style="width: 20%" />
                        <col style="width: 11%" />
                        <col style="width: 12%" />
                        <col style="width: 28%" />
                        <col style="width: 12%" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>账号（脱敏手机号）</th>
                            <th>出口代理（跟随网关）</th>
                            <th>最近一次状态</th>
                            <th>到账 / 剩余积分</th>
                            <th>最近执行时间与说明</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="row in accountsList" :key="row.gatewayAccountId">
                            <td>
                                <div class="cc-cell-main">{{ row.nickname }}</div>
                                <div class="cc-cell-sub">{{ row.phoneMasked }} · 密码{{ passwordStateLabel(row) }}</div>
                            </td>
                            <td>
                                <div class="cc-cell-main">{{ row.proxyLabel }}</div>
                                <div class="cc-cell-sub">
                                    <span :class="proxyChipClass(row)">{{ proxyStatusText(row) }}</span>
                                </div>
                            </td>
                            <td>
                                <span :class="rowResultClass(row)">{{ rowResultLabel(row) }}</span>
                            </td>
                            <td>
                                <div class="cc-cell-main">{{ rowCreditText(row) }}</div>
                                <div class="cc-cell-sub">网关状态：{{ gatewayReloginText(row) }}</div>
                            </td>
                            <td>
                                <div class="cc-cell-main">{{ rowTimeText(row) }}</div>
                                <div class="cc-cell-sub cc-wrap-text">{{ rowMessage(row) }}</div>
                            </td>
                            <td>
                                <button class="btn small" :disabled="acting || isRunning" @click="onRunOne(row)">领取此号</button>
                            </td>
                        </tr>
                        <tr v-if="accountsList.length === 0">
                            <td colspan="6" class="cc-empty">尚未配置绑定账号</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </section>
    </div>
</template>

<style scoped>
.cc-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding-bottom: 20px;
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
    grid-template-columns: 48% 52%;
    gap: 14px;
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
    padding: 16px;
    box-shadow: var(--vr-card-shadow, none);
}

.cc-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 12px;
}

.cc-card-title {
    font-size: 14px;
    font-weight: 650;
    color: var(--text, #0f172a);
}

.cc-card-sub {
    margin-top: 3px;
    font-size: 12px;
    color: var(--muted, #64748b);
}

.cc-form-row {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 10px;
}

.cc-label {
    width: 44%;
    font-size: 13px;
    color: var(--text, #0f172a);
}

.cc-input {
    flex: 1;
    min-width: 0;
    padding: 7px 10px;
    border: 1px solid var(--vr-card-border, #cbd5e1);
    border-radius: var(--radius-sm, 8px);
    background: var(--panel, #ffffff);
    color: var(--text, #0f172a);
    font-size: 13px;
}

.time-input {
    max-width: 40%;
}

.cc-actions-line {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 12px;
}

.cc-muted {
    font-size: 12px;
    color: var(--muted, #64748b);
}

.cc-muted-line {
    font-size: 12px;
    color: var(--muted, #64748b);
    margin-bottom: 6px;
}

.cc-help {
    margin-top: 10px;
    font-size: 12px;
    line-height: 1.6;
    color: var(--muted, #64748b);
}

.cc-details {
    margin-bottom: 8px;
    font-size: 12px;
}

.cc-details summary {
    cursor: pointer;
    color: var(--text, #334155);
    margin-bottom: 8px;
}

.cc-selftest-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.cc-selftest-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
}

.cc-selftest-msg {
    font-size: 13px;
    color: var(--text, #0f172a);
}

.cc-head-actions {
    display: flex;
    align-items: center;
    gap: 10px;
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
    padding: 9px 8px;
    font-size: 12px;
    color: var(--muted, #64748b);
    border-bottom: 1px solid var(--vr-card-border, #e2e8f0);
    font-weight: 600;
}

.cc-table td {
    padding: 11px 8px;
    vertical-align: top;
    border-bottom: 1px solid var(--vr-card-border, #eef2f7);
}

.cc-cell-main {
    color: var(--text, #0f172a);
    font-weight: 550;
    word-break: break-word;
}

.cc-cell-sub {
    margin-top: 4px;
    font-size: 12px;
    color: var(--muted, #64748b);
}

.cc-wrap-text {
    line-height: 1.5;
}

.cc-empty {
    text-align: center;
    color: var(--muted, #64748b);
    padding: 20px 0;
}
</style>
