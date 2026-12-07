<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchLocks, fetchLockRules } from '../api.js';
import { fmtClock, fmtFullTime, fmtDuration, accountShort } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';

/**
 * 锁与冷却页（只读）：谁被锁了、哪一类锁、还剩多久。
 * 数据来自 GET /api/router/locks（后端把本侧十类锁 + 网关侧受限拉平成一张表）。
 * 30 秒自动刷新；解锁倒计时按秒自走（nowTick），不用等轮询才跳一格。
 * 原因列是「规则推断」（按冷却时长反推触发规则），冷却本体不存原因，页面明说。
 */
const REFRESH_MS = 30000;

const locks = ref([]);
const at = ref(0);
const updatedAt = ref(0);
const loading = ref(false);
const error = ref('');
/** 当前筛选的锁类型：'' = 全部 */
const filterType = ref('');
/** 规则弹窗：打开时拉一次 GET /api/router/locks/rules，现行时长由后端读配置生成 */
const rulesOpen = ref(false);
const rulesLoading = ref(false);
const rulesError = ref('');
const rulesGroups = ref([]);
const rulesAt = ref(0);
/** 渠道族口径说明（后端下发）：渠道级规则实际按族生效 */
const familyNote = ref('');
/** 规则弹窗当前分组：penalty = 惩罚型锁 / gate = 资格门 */
const rulesGroupKey = ref('penalty');
/** 每秒跳一次的时钟：倒计时心跳，只驱动显示，不碰数据 */
const nowTick = ref(Date.now());
let timer = null;
let tickTimer = null;

/** 十类锁的展示定义：key 对应后端 type 字段。 */
const TYPE_DEFS = [
    { key: 'accountCooldown', label: '账号冷却', tone: 'danger', hint: '失败策略歇号：429 / 401 / 403 / 风控 / 额度 / 慢超时' },
    { key: 'channelBackoff', label: '渠道退避', tone: 'warn', hint: '整条渠道歇：5xx / 连不上 / 超时 / 40302 冻结' },
    { key: 'switchLock', label: '换号锁', tone: 'muted', hint: '换号后的稳定锁，只挡换号不挡请求' },
    { key: 'featureBlock', label: '特性限制', tone: 'info', hint: '该号不带工具照常用，带工具的请求跳过它；撞上的那单换渠道重试' },
    { key: 'modelExclusion', label: '条目排除', tone: 'info', hint: '「渠道 × 模型」临时排除，同渠道其它模型照常' },
    { key: 'accountModelExclusion', label: '号×模型排除', tone: 'info', hint: '这个号没这个模型的权限：只跳过该组合，同号其它模型照常' },
    { key: 'visionBlock', label: '图片屏蔽', tone: 'info', hint: '只挡带图请求：图片上传失败 / 不支持图片输入，纯文本照常' },
    { key: 'contextCap', label: '上下文上限', tone: 'info', hint: '该条目实测装不下更大的请求：超过上限的请求跳过它，小请求照常' },
    { key: 'rateLimitStrikes', label: '429 计数', tone: 'warn', hint: '窗口内反复撞限流，满阈值升级成锁号' },
    { key: 'gatewayLimited', label: '网关受限', tone: 'danger', hint: '网关判的：要重登 / 余额低 / 网关冷却' }
];

function typeDef(type) {
    return TYPE_DEFS.find(item => item.key === type) ?? { key: type, label: type, tone: 'muted', hint: '' };
}

async function pull() {
    loading.value = true;
    error.value = '';
    try {
        const payload = await fetchLocks();
        locks.value = Array.isArray(payload.locks) ? payload.locks : [];
        at.value = Number(payload.at) || Date.now();
        updatedAt.value = Date.now();
    } catch (e) {
        error.value = e.message || String(e);
    } finally {
        loading.value = false;
    }
}

/**
 * 打开规则弹窗：每次打开都重拉，保证「现行配置」是最新的（管理台刚改完参数也能看到）。
 * 分组表首次加载后默认停在「惩罚型锁」。
 */
async function openRules() {
    rulesOpen.value = true;
    rulesLoading.value = true;
    rulesError.value = '';
    try {
        const payload = await fetchLockRules();
        rulesGroups.value = Array.isArray(payload.groups) ? payload.groups : [];
        familyNote.value = String(payload.familyNote ?? '');
        rulesAt.value = Number(payload.at) || Date.now();
    } catch (e) {
        rulesError.value = e.message || String(e);
    } finally {
        rulesLoading.value = false;
    }
}

/** 关闭规则弹窗（不清缓存，下次打开会重拉覆盖）。 */
function closeRules() {
    rulesOpen.value = false;
}

/** 当前选中的规则分组；接口没回来或分组被删时返回 null。 */
const shownRulesGroup = computed(() => (
    rulesGroups.value.find(group => group.key === rulesGroupKey.value) ?? null
));

onMounted(() => {
    pull();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    timer = setInterval(pull, REFRESH_MS);
    tickTimer = setInterval(() => {
        nowTick.value = Date.now();
    }, 1000);
});

onBeforeUnmount(() => {
    if (timer) {
        clearInterval(timer);
    }
    if (tickTimer) {
        clearInterval(tickTimer);
    }
});

/** 各类锁计数（含已筛选外的研究兜底用）。 */
const counts = computed(() => {
    const map = {};
    for (const item of TYPE_DEFS) {
        map[item.key] = 0;
    }
    for (const lock of locks.value) {
        map[lock.type] = (map[lock.type] ?? 0) + 1;
    }
    return map;
});

/** 筛选后的列表：按解锁时刻近的在前（后端已排，这里保序）。 */
const shownLocks = computed(() => (
    filterType.value === ''
        ? locks.value
        : locks.value.filter(lock => lock.type === filterType.value)
));

/**
 * 锁对象展示主体：模型条目锁显示模型名，其余显示账号
 * （账号名只遮夹带的手机号，没有账号名才退回短号按 ID 口径遮）。
 * 「号 × 模型排除」两个身份都有，两个一起显示（否则看不出是哪个号被排除的）。
 */
function subjectOf(lock) {
    if (lock.type === 'accountModelExclusion') {
        const model = lock.model ? String(lock.model) : '';
        const account = lock.accountId
            ? (lock.accountName ? maskAccountName(lock.accountName) : maskAccount(accountShort(lock.accountId)))
            : '';
        if (model && account) {
            return `${model} @ ${account}`;
        }
        return model || account || '整条渠道';
    }
    if (lock.model) {
        return lock.model;
    }
    if (lock.accountId) {
        if (lock.accountName) {
            return maskAccountName(lock.accountName);
        }
        return maskAccount(accountShort(lock.accountId));
    }
    return '整条渠道';
}

/** 剩余毫秒：没有 until 的（429 计数 / 网关标记）返回 null。 */
function remainingMs(lock) {
    if (!lock.until) {
        return null;
    }
    return Math.max(0, lock.until - nowTick.value);
}

/** 倒计时文案。 */
function countdownText(lock) {
    const ms = remainingMs(lock);
    if (ms === null) {
        return '—';
    }
    if (ms <= 0) {
        return '即将解锁';
    }
    return fmtDuration(ms);
}

/** 剩余比例（0–1）：进度条用；没有 until 的不给条。 */
function remainingRatio(lock) {
    const ms = remainingMs(lock);
    if (ms === null || !lock.until) {
        return null;
    }
    // 上锁总时长未知（快照里只有 until），用「剩余 ÷ max(剩余, 已知典型时长)」做粗条：
    // 典型时长取 4 小时（最长档），条形只示意多少，不精确
    const typical = 4 * 3600 * 1000;
    return Math.min(1, ms / typical);
}
</script>

<template>
    <div class="account-page fit-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    本侧十类锁 + 网关侧受限，一页看全；原因随锁一起记录，带「（推断）」的是升级前的旧锁（缺原因），排障以请求流水为准
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" @click="openRules">上锁规则</button>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="plan-notice danger">读取失败：{{ error }}</div>

            <!-- 类型胶囊：点哪类筛哪类，再点一次取消 -->
            <div class="locks-filter">
                <button
                    class="locks-chip"
                    :class="{ active: filterType === '' }"
                    @click="filterType = ''"
                >全部 {{ locks.length }}</button>
                <button
                    v-for="def in TYPE_DEFS"
                    :key="def.key"
                    class="locks-chip"
                    :class="[`tone-${def.tone}`, { active: filterType === def.key }]"
                    :title="def.hint"
                    @click="filterType = filterType === def.key ? '' : def.key"
                >{{ def.label }} {{ counts[def.key] ?? 0 }}</button>
            </div>

            <section class="channel-section">
                <div class="channel-section-head">
                    <div class="channel-head-left">
                        <div class="plan-pool-badge">锁</div>
                        <div>
                            <div class="channel-name">当前生效的锁与冷却</div>
                            <div class="channel-id">解锁倒计时按秒自走；刷新数据每 30 秒一次</div>
                        </div>
                    </div>
                    <div class="channel-counts">
                        <span class="chip status info"><i class="chip-dot"></i>{{ shownLocks.length }} 条</span>
                    </div>
                </div>

                <div v-if="shownLocks.length === 0" class="locks-empty fit-empty">
                    当前没有任何锁，所有渠道全量在岗。
                </div>

                <div v-else class="fit-scroll">
                    <table class="plan-table locks-table">
                        <colgroup>
                            <col class="l-type" />
                            <col class="l-channel" />
                            <col class="l-subject" />
                            <col class="l-cause" />
                            <col class="l-remain" />
                            <col class="l-until" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>锁类型</th>
                                <th>渠道</th>
                                <th>账号 / 模型</th>
                                <th>原因</th>
                                <th>剩余</th>
                                <th>解锁时刻</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="(lock, index) in shownLocks" :key="`${lock.type}-${lock.provider}-${lock.accountId ?? ''}-${lock.model ?? ''}-${index}`">
                                <td>
                                    <span class="locks-badge" :class="`tone-${typeDef(lock.type).tone}`" :title="typeDef(lock.type).hint">
                                        {{ typeDef(lock.type).label }}
                                    </span>
                                </td>
                                <td class="mono locks-channel" :title="providerLabel(lock.provider) || lock.provider">
                                    {{ providerLabel(lock.provider) || lock.provider }}
                                    <span
                                        v-if="(lock.members?.length ?? 1) > 1"
                                        class="locks-family"
                                        :title="'同家上游的插件条目归一族共享调度状态：' + (lock.members || []).join('、')"
                                    >＋族</span>
                                </td>
                                <td class="mono locks-subject" :title="subjectOf(lock)">{{ subjectOf(lock) }}</td>
                                <td class="locks-cause">
                                    {{ lock.reason }}
                                    <span v-if="lock.inferred" class="locks-inferred">（推断）</span>
                                    <span v-if="lock.type === 'rateLimitStrikes'" class="locks-strikes">{{ lock.strikes }}/{{ lock.threshold }}</span>
                                </td>
                                <td class="locks-remain">
                                    <template v-if="remainingRatio(lock) !== null">
                                        <div class="locks-bar"><div class="locks-bar-fill" :style="{ width: `${Math.round(remainingRatio(lock) * 100)}%` }"></div></div>
                                        <span>{{ countdownText(lock) }}</span>
                                    </template>
                                    <template v-else>
                                        <span>{{ countdownText(lock) }}</span>
                                    </template>
                                </td>
                                <td class="mono">{{ lock.until ? fmtFullTime(lock.until) : '—' }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </section>
        </section>

        <!-- 上锁规则弹窗：惩罚型锁（有期限）+ 资格门（号不能用）两组，现行值读运行配置 -->
        <div v-if="rulesOpen" class="acct-modal-mask" @click.self="closeRules">
            <div class="acct-modal locks-rules-modal" role="dialog" aria-label="上锁规则">
                <div class="acct-modal-head">
                    <div>
                        <div class="acct-modal-title">上锁规则</div>
                        <div class="acct-modal-sub">
                            惩罚型锁 = 有期限、到期自动解冻；资格门 = 缺条件用不了。现行值读运行配置，改「运行参数」后重开本弹窗即刷新
                        </div>
                    </div>
                    <div class="locks-rules-head-right">
                        <span v-if="rulesAt" class="refresh-note">配置快照 · {{ fmtClock(rulesAt) }}</span>
                        <button class="btn small" @click="closeRules">关闭</button>
                    </div>
                </div>

                <div class="locks-filter locks-rules-tabs">
                    <button
                        v-for="group in rulesGroups"
                        :key="group.key"
                        class="locks-chip"
                        :class="{ active: rulesGroupKey === group.key }"
                        @click="rulesGroupKey = group.key"
                    >{{ group.label }} {{ group.rules.length }}</button>
                </div>

                <div v-if="familyNote" class="plan-notice info">{{ familyNote }}</div>

                <div v-if="rulesLoading" class="locks-empty">读取规则…</div>
                <div v-else-if="rulesError" class="plan-notice danger">
                    规则接口不可用：{{ rulesError }}（后端可能是旧版本，重启 Router 后再试）
                </div>
                <template v-else-if="shownRulesGroup">
                    <div class="locks-rules-note">{{ shownRulesGroup.note }}</div>
                    <table class="plan-table locks-rules-table">
                        <colgroup>
                            <col class="r-label" />
                            <col class="r-scope" />
                            <col class="r-trigger" />
                            <col class="r-action" />
                            <col class="r-current" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>规则</th>
                                <th>作用对象</th>
                                <th>什么时候触发</th>
                                <th>会怎么处置</th>
                                <th>现行配置</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="rule in shownRulesGroup.rules" :key="rule.key">
                                <td class="locks-rules-label">
                                    {{ rule.label }}
                                    <div class="locks-rules-source">{{ rule.source }}</div>
                                </td>
                                <td class="mono">{{ rule.scope }}</td>
                                <td>{{ rule.trigger }}</td>
                                <td>{{ rule.action }}</td>
                                <td>
                                    <div>{{ rule.current }}</div>
                                    <div v-if="rule.params.length > 0" class="locks-rules-params">
                                        <span
                                            v-for="param in rule.params"
                                            :key="param"
                                            class="locks-rules-param"
                                            title="可在「运行参数」页修改"
                                        >{{ param }}</span>
                                    </div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </template>
            </div>
        </div>
    </div>
</template>
