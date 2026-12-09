<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from '../components/Icon.vue';
import { fetchAccessChannels, fetchLocks, fetchLockRules } from '../api.js';
import { fmtClock, fmtFullTime, fmtDuration, accountShort } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { accessIdOfRow, ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import AccessChip from '../components/AccessChip.vue';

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
 *
 * 目录按接入出（后端缺省只出 Agent2API 的专属规则 + 通用规则），
 * 这里把每个已登记接入的目录各拉一份再按规则 key 合并：
 * 通用规则各份里都有（去重），zcode2api 这类专属规则才不会在页面上缺席。
 * 接入清单读 GET /api/router/access/channels（接入层快照，不触发网关探测），
 * 不用 /api/router/access —— 那个会顺带探 zcode2api 的 healthz（每次最多 3 秒超时）。
 */
async function openRules() {
    rulesOpen.value = true;
    rulesLoading.value = true;
    rulesError.value = '';
    try {
        const channels = await fetchAccessChannels().catch(() => null);
        const accessIds = [...new Set((channels?.channels ?? [])
            .map(row => String(row?.accessId ?? '').trim())
            .filter(Boolean))];
        // 接入清单读不到时至少拉缺省那份（Agent2API 专属 + 通用）；
        // 清单里没有 agent2api 时也补一份缺省目录，否则「锁与冷却」里残留的
        // Agent2API 锁在规则弹窗里没有对应说明
        let wanted = accessIds;
        if (accessIds.length === 0 || !accessIds.includes('agent2api')) {
            wanted = ['', ...accessIds];
        }
        const payloads = await Promise.all(wanted.map(id => fetchLockRules(id).catch(error => ({ error }))));
        const failed = payloads.find(item => item?.error);
        if (failed && payloads.every(item => item?.error)) {
            throw failed.error;
        }
        const merged = new Map();
        let at = 0;
        let note = '';
        for (const payload of payloads) {
            if (!payload || payload.error) {
                continue;
            }
            at = Math.max(at, Number(payload.at) || 0);
            if (!note) {
                note = String(payload.familyNote ?? '');
            }
            for (const group of payload.groups ?? []) {
                if (!merged.has(group.key)) {
                    merged.set(group.key, { key: group.key, label: group.label, note: group.note, rules: [], seen: new Set() });
                }
                const target = merged.get(group.key);
                for (const rule of group.rules ?? []) {
                    // 同一规则会在多份目录里重复（通用规则每个接入的目录都带一份），
                    // 按「接入 + key」去重：不同接入即便 key 相同也是两条规则，不能互相吞掉
                    const dedupeKey = `${String(rule.access ?? '*')}\u0000${rule.key}`;
                    if (target.seen.has(dedupeKey)) {
                        continue;
                    }
                    target.seen.add(dedupeKey);
                    target.rules.push(rule);
                }
            }
        }
        rulesGroups.value = [...merged.values()].map(group => ({
            key: group.key,
            label: group.label,
            note: group.note,
            rules: group.rules
        }));
        familyNote.value = note;
        rulesAt.value = at || Date.now();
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

/**
 * 当前分组里的规则再按接入分块（2026-12-08）：
 * 规则可能带 access 字段（'agent2api' / 'zcode2api' / '*'），没带的是所有接入通用的规则。
 * 分组顺序按规则在目录里的先后（后端目录本来就把同接入的规则排在一起），
 * 「通用」一块永远排最后 —— 它是兜底口径，先看专属的。
 */
const shownRulesByAccess = computed(() => {
    const rules = shownRulesGroup.value?.rules ?? [];
    const byAccess = new Map();
    for (const rule of rules) {
        // 规则没写 access（或写空）= 通用；写 '*' 也按通用展示
        const raw = String(rule.access ?? '').trim();
        const key = raw === '' || raw === '*' ? '*' : raw;
        if (!byAccess.has(key)) {
            byAccess.set(key, []);
        }
        byAccess.get(key).push(rule);
    }
    const blocks = [];
    for (const [key, items] of byAccess) {
        if (key === '*') {
            continue;
        }
        // 块名由 AccessChip 显示，title 留空不重复
        blocks.push({ key, accessId: key, title: '', rules: items });
    }
    const universal = byAccess.get('*');
    if (universal) {
        blocks.push({ key: '*', accessId: '', title: '所有接入都吃这些规则', rules: universal });
    }
    return blocks;
});

/**
 * 是否显示接入块标题：
 * 只有一块且是「通用」（后端旧版本、规则不带 access）时不显示 —— 满屏只有一个标题纯属噪音；
 * 其余情况都显示，好让人知道这一块属于哪家。
 */
const showRuleBlockHead = computed(() => {
    const blocks = shownRulesByAccess.value;
    if (blocks.length > 1) {
        return true;
    }
    return blocks.length === 1 && blocks[0].accessId !== '';
});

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
            <div class="acct-toolbar locks-toolbar">
                <span class="acct-toolbar-note">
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
            <div class="locks-filter main-filter">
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

            <div class="locks-section-head">
                <div class="locks-title-wrap">
                    <span class="locks-title">当前生效的锁与冷却</span>
                    <span class="locks-sub">解锁倒计时按秒自走；刷新数据每 30 秒一次</span>
                </div>
                <span class="locks-count">{{ shownLocks.length }} 条</span>
            </div>

            <!-- 首轮加载：骨架块 -->
            <div v-if="!at && loading" class="locks-skeleton" aria-hidden="true">
                <div v-for="row in 6" :key="row" class="locks-skeleton-row">
                    <span class="sk sk-type"></span>
                    <span class="sk sk-channel"></span>
                    <span class="sk sk-subject"></span>
                    <span class="sk sk-cause"></span>
                    <span class="sk sk-remain"></span>
                </div>
            </div>

            <!-- 空态：图标 + 一句说明 -->
            <div v-else-if="shownLocks.length === 0" class="locks-empty locks-empty-main">
                <span class="locks-empty-icon"><Icon name="clock" /></span>
                <p>当前没有任何锁，所有渠道全量在岗。</p>
            </div>

            <div v-else class="fit-scroll locks-scroll">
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
                            <td class="mono locks-channel" :title="providerLabel(lock.provider, { withAccess: false }) || lock.provider">
                                <div class="locks-channel-inner">
                                    <span class="locks-channel-text">{{ providerLabel(lock.provider, { withAccess: false }) || lock.provider }}</span>
                                    <AccessChip :access-id="accessIdOfRow(lock)" />
                                    <span
                                        v-if="(lock.members?.length ?? 1) > 1"
                                        class="locks-family"
                                        :title="'同家上游的插件条目归一族共享调度状态：' + (lock.members || []).join('、')"
                                    >＋族</span>
                                </div>
                            </td>
                            <td class="mono locks-subject" :title="subjectOf(lock)">{{ subjectOf(lock) }}</td>
                            <td
                                class="locks-cause"
                                :title="lock.reason + (lock.inferred ? '（推断）' : '') + (lock.type === 'rateLimitStrikes' ? ` ${lock.strikes}/${lock.threshold}` : '')"
                            >
                                <div class="locks-cause-inner">
                                    <span class="locks-cause-text">{{ lock.reason }}</span>
                                    <span v-if="lock.inferred" class="locks-inferred">（推断）</span>
                                    <span v-if="lock.type === 'rateLimitStrikes'" class="locks-strikes">{{ lock.strikes }}/{{ lock.threshold }}</span>
                                </div>
                            </td>
                            <td class="locks-remain">
                                <template v-if="remainingRatio(lock) !== null">
                                    <div class="locks-bar"><div class="locks-bar-fill" :style="{ width: `${Math.round(remainingRatio(lock) * 100)}%` }"></div></div>
                                    <span class="locks-countdown">{{ countdownText(lock) }}</span>
                                </template>
                                <template v-else>
                                    <span class="locks-countdown">{{ countdownText(lock) }}</span>
                                </template>
                            </td>
                            <td class="mono locks-until" :title="lock.until ? fmtFullTime(lock.until) : '没有固定解锁时刻'">{{ lock.until ? fmtFullTime(lock.until) : '—' }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>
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
                            <!-- 按接入分块：每块一条标题带，块内逐条规则（只有一块时不插标题） -->
                            <template v-for="block in shownRulesByAccess" :key="block.key">
                                <tr v-if="showRuleBlockHead" class="locks-rule-group-row">
                                    <td colspan="5">
                                        <div class="locks-rule-group-head">
                                            <AccessChip v-if="block.accessId" :access-id="block.accessId" />
                                            <span v-else class="locks-rule-group-tag">通用</span>
                                            <span v-if="block.title" class="locks-rule-group-name">{{ block.title }}</span>
                                            <span class="locks-rule-group-count">{{ block.rules.length }} 条规则</span>
                                        </div>
                                    </td>
                                </tr>
                                <tr v-for="rule in block.rules" :key="rule.key">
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
                            </template>
                        </tbody>
                    </table>
                </template>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* ── 锁与冷却页：统一表 + 细胶囊 + 等宽倒计时（只在本页生效）── */

.locks-toolbar {
    padding: 10px 16px;
    background: var(--vr-surface-head);
}

.locks-toolbar .btn.small {
    height: 28px;
    padding: 0 12px;
    display: inline-flex;
    align-items: center;
}

.locks-filter.main-filter {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 10px 16px 0;
    padding: 0;
    border: 0;
    background: transparent;
}

/* 分类胶囊：软底细边 + 语义色点，形似一排状态卡；数字跟着标签一起读 */
.locks-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 27px;
    padding: 0 11px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: linear-gradient(180deg, #ffffff 0%, #fafcff 100%);
    color: var(--text-soft);
    font-family: inherit;
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    line-height: 25px;
    cursor: pointer;
    box-shadow: 0 1px 2px rgba(16, 24, 40, 0.03);
    transition: background 0.15s var(--vr-ease), border-color 0.15s var(--vr-ease), color 0.15s var(--vr-ease), box-shadow 0.15s var(--vr-ease), transform 0.15s var(--vr-ease);
}

/* 语义色点：只挂在页头筛选胶囊上（规则弹窗里的分组 tab 不加点） */
.locks-filter.main-filter .locks-chip::before {
    content: '';
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #cbd5e1;
    flex: none;
}

.locks-filter.main-filter .locks-chip.tone-danger::before {
    background: #ef4444;
    box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.12);
}

.locks-filter.main-filter .locks-chip.tone-warn::before {
    background: #f59e0b;
    box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.14);
}

.locks-filter.main-filter .locks-chip.tone-info::before {
    background: #0ea5e9;
    box-shadow: 0 0 0 2px rgba(14, 165, 233, 0.12);
}

.locks-filter.main-filter .locks-chip.tone-muted::before {
    background: #94a3b8;
}

@media (hover: hover) {
    .locks-chip:hover {
        background: linear-gradient(180deg, #ffffff 0%, #f5f8ff 100%);
        border-color: #cbd5e6;
        box-shadow:
            0 1px 2px rgba(16, 24, 40, 0.05),
            0 8px 16px -12px rgba(30, 41, 89, 0.30);
        transform: translateY(-1px);
    }
}

.locks-chip.active {
    background: var(--vr-brand-grad-soft);
    border-color: rgba(79, 70, 229, 0.30);
    color: #4338ca;
    font-weight: 600;
    box-shadow:
        inset 0 0 0 1px rgba(79, 70, 229, 0.06),
        0 1px 2px rgba(16, 24, 40, 0.04);
}

@media (prefers-reduced-motion: reduce) {
    .locks-chip,
    .locks-chip:hover {
        transition: none;
        transform: none;
    }
}

.locks-section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    padding: 12px 16px 8px;
    flex-shrink: 0;
}

.locks-title-wrap {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
}

.locks-title {
    flex: none;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.locks-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--muted);
}

.locks-count {
    flex: none;
    padding: 1px 9px;
    border: 1px solid #dfe4f6;
    border-radius: 999px;
    background: linear-gradient(180deg, #f7f9ff 0%, #eef2fe 100%);
    color: #4338ca;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
}

/* 表格容器：横条只可能落在表内，页面本身不出横向滚动 */
.locks-scroll {
    flex: 1;
    min-height: 0;
    margin: 0 16px 12px;
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    background: var(--vr-surface-grad);
    box-shadow: var(--vr-card-shadow);
    overflow: auto;
}

.locks-table {
    width: 100%;
    table-layout: fixed;
}

.locks-scroll .locks-table col.l-type {
    width: 11%;
}

.locks-scroll .locks-table col.l-channel {
    width: 15%;
}

.locks-scroll .locks-table col.l-subject {
    width: 17%;
}

/* 原因列是主文本：给足宽度，剩余 / 解锁时刻两列只放时间，不必那么宽 */
.locks-scroll .locks-table col.l-cause {
    width: 27%;
}

.locks-scroll .locks-table col.l-remain {
    width: 14%;
}

.locks-scroll .locks-table col.l-until {
    width: 16%;
}

.locks-table th {
    height: 34px;
    padding: 0 12px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--muted);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    border-top: 0;
    border-bottom: 1px solid var(--line);
}

.locks-table td {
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

.locks-table tbody tr:hover td {
    background: #f3f7ff;
}

.locks-table tbody tr:last-child td {
    border-bottom: 0;
}

/* 剩余 / 解锁时刻两列是数字读数，右对齐 */
.locks-table th:nth-child(5),
.locks-table td:nth-child(5),
.locks-table th:nth-child(6),
.locks-table td:nth-child(6) {
    text-align: right;
}

/* 锁类型：软底细边胶囊，颜色只表语义（胶囊里本身带类型名） */
.locks-badge {
    display: inline-flex;
    align-items: center;
    height: 20px;
    padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.locks-badge.tone-danger {
    background: linear-gradient(180deg, #fff5f5 0%, #ffeded 100%);
    border-color: #f6c9c9;
    color: #b91c1c;
}

.locks-badge.tone-warn {
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
    border-color: #f5ddb0;
    color: #b45309;
}

.locks-badge.tone-info {
    background: linear-gradient(180deg, #f2faff 0%, #e8f5ff 100%);
    border-color: #c4e5f8;
    color: #0369a1;
}

.locks-badge.tone-muted {
    background: linear-gradient(180deg, #f8fafc 0%, #f1f4f9 100%);
    border-color: var(--line);
    color: var(--muted);
}

.locks-channel {
    font-family: var(--font-ui);
}

.locks-channel-inner {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
}

.locks-channel-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.locks-family {
    margin-left: 5px;
    padding: 0 5px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 9.5px;
    line-height: 15px;
    white-space: nowrap;
}

.locks-subject {
    font-family: var(--font-mono);
    font-size: 11.5px;
}

/* 原因列：长文本省略 + title，尾部小标（推断 / 429 计数）不参与截断 */
.locks-cause {
    color: var(--text-soft);
}

.locks-cause-inner {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
}

.locks-cause-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.locks-inferred {
    flex: none;
    color: var(--faint);
    font-size: 10.5px;
}

.locks-strikes {
    flex: none;
    padding: 0 5px;
    border: 1px solid #fed7aa;
    border-radius: 999px;
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 10px;
    font-weight: 600;
}

.locks-remain {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.locks-bar {
    display: inline-block;
    vertical-align: middle;
    width: 40px;
    height: 4px;
    margin-right: 6px;
    border-radius: 999px;
    background: #eaeef7;
    box-shadow: inset 0 1px 1px rgba(16, 24, 40, 0.06);
    overflow: hidden;
}

.locks-bar-fill {
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #818cf8 0%, #4f46e5 100%);
}

.locks-countdown {
    display: inline-block;
    vertical-align: middle;
    font-family: var(--font-mono);
    font-size: 12px;
    letter-spacing: -0.2px;
    color: var(--text-soft);
    font-variant-numeric: tabular-nums;
}

.locks-until {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--muted);
}

/* 空态 */
.locks-empty-main {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    margin: 0;
    padding: 24px;
    text-align: center;
    color: var(--muted);
}

/* 空态图标：品牌软底 + 光晕（与全站空态同一语言） */
.locks-empty-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    border: 1px solid #e2e7ff;
    border-radius: 50%;
    background: linear-gradient(135deg, #eef1ff 0%, #e8f6ff 100%);
    color: var(--brand);
    box-shadow:
        0 0 0 6px rgba(79, 70, 229, 0.055),
        0 10px 22px -14px rgba(79, 70, 229, 0.45);
}

.locks-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.locks-empty-main p {
    margin: 0;
    font-size: 13px;
    color: var(--text-soft);
}

/* 首轮骨架 */
.locks-skeleton {
    flex: 1;
    min-height: 0;
    padding: 0 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.locks-skeleton-row {
    display: flex;
    align-items: center;
    gap: 18px;
    height: 40px;
    padding: 0 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: var(--panel);
}

.sk {
    display: block;
    height: 10px;
    border-radius: 999px;
    background-image: linear-gradient(90deg, #eef2f8 0%, #f8fafe 50%, #eef2f8 100%);
    background-size: 220% 100%;
    animation: locks-sk-sheen 1.6s linear infinite;
}

.sk-type {
    width: 72px;
}

.sk-channel {
    width: 110px;
}

.sk-subject {
    width: 150px;
}

.sk-cause {
    flex: 1;
}

.sk-remain {
    width: 90px;
}

@keyframes locks-sk-sheen {
    0% {
        background-position: 130% 0;
    }

    100% {
        background-position: -30% 0;
    }
}

@media (prefers-reduced-motion: reduce) {
    .sk {
        animation: none;
        background-image: none;
        background-color: #eef2f8;
    }
}

/* 上锁规则弹窗：沿用页面同样的表头 / 行高语言 */
.locks-rules-modal .btn.small {
    height: 28px;
    padding: 0 12px;
    display: inline-flex;
    align-items: center;
}

.locks-rules-tabs {
    margin: 12px 0 0;
    padding: 0;
    border: 0;
    background: transparent;
}

.locks-rules-table th {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--muted);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
}

.locks-rules-table td {
    font-size: 12px;
    color: var(--text-soft);
    line-height: 1.55;
}

/* ── 规则弹窗的接入分块标题行 ─────────────────────────── */
.locks-rules-table tbody tr.locks-rule-group-row td {
    height: 30px;
    padding: 0 12px;
    background: var(--surface-2);
    border-bottom: 1px solid var(--line);
}

.locks-rules-table tbody tr.locks-rule-group-row:hover td {
    background: var(--surface-2);
}

.locks-rule-group-head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

/* 通用块没有具体接入，用中性小胶囊占位 */
.locks-rule-group-tag {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--panel);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.locks-rule-group-name {
    flex: none;
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
}

.locks-rule-group-count {
    flex: none;
    color: var(--faint);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
}
</style>
