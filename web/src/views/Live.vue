<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Icon from '../components/Icon.vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import AccessChip from '../components/AccessChip.vue';
import { ensureIcons } from '../icons.js';
import { fetchStatus } from '../api.js';
import { fmtClock, fmtFullTime, fmtDuration, fmtInt, accountShort } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { accessIdOfRow, accessLabelOf, ensureChannelMeta, providerLabel, providerRank } from '../composables/useChannelMeta.js';
import TierChip from '../components/TierChip.vue';

/**
 * 实时状态页（大白话）：谁在干活 · 哪些号在歇着。
 * 5 秒自动刷新；数据来自后台运行时状态，只读。请求明细在「全局请求流水」页。
 * 渠道显示名 / 顺位与账号短 id 走公共帮手（useChannelMeta / format），本页不再各抄一份。
 * 换号锁倒计时按秒自走（nowTick），不用等 5 秒轮询才跳一格。
 */
const REFRESH_MS = 5000;

const channels = ref([]);
const routing = ref(null);
/** 会话锁绑定明细（02-17）：每条 { sessionIdMasked, provider, model, familyKey, until, lastUsedAt } */
const sessionBindings = ref([]);
const updatedAt = ref(0);
const loading = ref(false);
/** 最近一次拉取失败的原话：首轮读不到时别再摆「没有进行中的请求」误导人 */
const error = ref('');
/** 接入筛选：'all' = 不筛；其余是接入 id（agent2api / zcode2api / 以后新加的） */
const accessFilter = ref('all');
/** 每秒跳一次的时钟：锁倒计时的心跳，只驱动显示，不碰数据 */
const nowTick = ref(Date.now());
let timer = null;
let tickTimer = null;

let pullInFlight = false;

async function pull() {
    // 轮询去重：上一轮还没回来就跳过本轮（后端慢时 5 秒轮询会堆请求）
    if (pullInFlight) {
        return;
    }
    pullInFlight = true;
    loading.value = true;
    try {
        const status = await fetchStatus();
        channels.value = Array.isArray(status.channels) ? status.channels : [];
        if (Array.isArray(status.sessionBindings)) {
            sessionBindings.value = status.sessionBindings;
        } else {
            sessionBindings.value = [];
        }
        // 并发上限 / 换号锁时长都跟运行参数走：status 里现成带着 routing，不用另发请求
        if (status.routing) {
            routing.value = status.routing;
        }
        error.value = '';
        updatedAt.value = Date.now();
    } catch (e) {
        // 失败保留上次数据，但要让页面知道「这次没读到」，不能装作一切正常
        error.value = e?.message || String(e);
    } finally {
        loading.value = false;
        // 无论成败都放行下一轮
        pullInFlight = false;
    }
}


onMounted(() => {
    pull();
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    ensureIcons();
    timer = setInterval(pull, REFRESH_MS);
    // 倒计时心跳：每秒跳一格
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

/** 只显示「有内容」的渠道：有进行中的请求 / 换号锁 / 会话锁 / 暂停号；先后跟渠道顺位（排序表口径）。 */
const allBusyChannels = computed(() => (
    (channels.value || [])
        .filter(channel => (
            channel.inFlight > 0 || channel.switchLocked || (channel.cooldowns?.length > 0)
            || (channel.sessionLock?.held > 0)
        ))
        .sort((left, right) => providerRank(left.provider) - providerRank(right.provider))
));

/** 接入筛选项：按忙渠道数算（跟表格显示的一致），Agent2API 排第一，其余按 id 排。 */
const accessOptions = computed(() => {
    const counts = new Map();
    for (const channel of allBusyChannels.value) {
        const id = accessIdOfRow(channel);
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const rows = [...counts.entries()].map(([id, count]) => ({ id, label: accessLabelOf(id), count }));
    rows.sort((left, right) => {
        if (left.id === 'agent2api') {
            return -1;
        }
        if (right.id === 'agent2api') {
            return 1;
        }
        return left.id.localeCompare(right.id);
    });
    return rows;
});

/** 表格实际显示的渠道：忙渠道再按接入筛一遍（'all' = 不筛）。 */
const busyChannels = computed(() => {
    if (accessFilter.value === 'all') {
        return allBusyChannels.value;
    }
    return allBusyChannels.value.filter(channel => accessIdOfRow(channel) === accessFilter.value);
});

/**
 * 筛选兜底：选了某一家接入，后来它一条忙渠道都不剩（选项卡按忙渠道生成、会消失），
 * 此时筛位不改就等于把页面锁在空态、还看不到切换按钮 —— 自动回到「全部」。
 */
watch(accessOptions, (options) => {
    if (accessFilter.value === 'all') {
        return;
    }
    if (options.some(option => option.id === accessFilter.value)) {
        return;
    }
    accessFilter.value = 'all';
});

/** 顶部读数：活跃渠道数、进行中请求数、换号锁、会话锁、暂停中的号。 */
const stats = computed(() => {
    let inFlight = 0;
    let locked = 0;
    let cooling = 0;
    // 会话锁按渠道族去重计数（同族多行展示时不能重复加）
    const boundFamilies = new Set();
    let sessions = 0;
    for (const channel of busyChannels.value) {
        inFlight += Number(channel.inFlight) || 0;
        if (channel.switchLocked) {
            locked += 1;
        }
        cooling += channel.cooldowns?.length ?? 0;
        const lock = channel.sessionLock;
        if (lock && lock.held > 0) {
            const key = lock.familyKey || channel.provider;
            if (!boundFamilies.has(key)) {
                boundFamilies.add(key);
                sessions += Number(lock.held) || 0;
            }
        }
    }
    return { channels: busyChannels.value.length, inFlight, locked, cooling, sessions };
});

/** 换号锁时长（运行参数 switchLockSec，秒）：读不到显示「一段时间」兜底。 */
const switchLockSec = computed(() => {
    const value = Number(routing.value?.switchLockSec);
    return Number.isFinite(value) && value > 0 ? value : null;
});

/** 单渠道并发上限（运行参数 maxInFlightPerChannel）：全局默认值，单渠道可在「限制器配置」页单独覆盖；页面文案跟配置走，不写死 2。 */
const maxInFlight = computed(() => {
    const value = Number(routing.value?.maxInFlightPerChannel);
    return Number.isFinite(value) && value > 0 ? value : null;
});

/** 锁还剩多久（毫秒）：负数按 0 算，避免刚解冻时闪一下负值。 */
function lockRemainingMs(until) {
    return Math.max(0, Number(until) - nowTick.value);
}

/** 锁倒计时文案：归零后等下一次轮询把行清掉，这期间显示「即将解锁」。 */
function lockCountdown(until) {
    const remaining = lockRemainingMs(until);
    if (remaining <= 0) {
        return '即将解锁';
    }
    return `剩 ${fmtDuration(remaining)}`;
}

/** 锁读数文案：带时长说清楚「锁多久」，读不到参数就笼统说。 */
const switchLockHint = computed(() => {
    if (switchLockSec.value === null) {
        return '换到新号后一段时间内不再换号；零额度 / 限制器换号至少 1 小时';
    }
    return `换到新号后 ${fmtDuration(switchLockSec.value * 1000)}内不再换号（零额度 / 限制器换号至少 1 小时）`;
});

function coolingText(channel) {
    const count = channel.cooldowns?.length ?? 0;
    if (!count) {
        return '';
    }
    const earliest = Math.min(...channel.cooldowns.map(item => item.until));
    return `${count} 个 · 歇到 ${fmtClock(earliest)}`;
}

/**
 * 当前账号上行：真实账号名优先；名字查不到（刚建组未同步 / 已删除）退回 8 位短号。
 * 名字只遮夹带的手机号（跟右上角脱敏开关走），短号按 ID 口径前 2 位 + •••。
 */
function activeAccountLabel(channel) {
    const name = channel.activeAccountName ?? '';
    if (name) {
        return maskAccountName(name);
    }
    return maskAccount(accountShort(channel.activeAccountId));
}

/** 悬停提示：完整账号 id，按 ID 口径遮。 */
function activeAccountTitle(channel) {
    return maskAccount(channel.activeAccountId ?? '');
}

function coolingTitle(channel) {
    return (channel.cooldowns ?? [])
        .map(item => {
            const name = item.accountName ?? '';
            const who = name
                ? maskAccountName(name)
                : maskAccount(accountShort(item.accountId));
            // 出口级锁：带上出口与「被谁连带」，一眼看出这条锁是锁到「渠道+出口」那一级
            const parts = [`${who} 歇到 ${fmtFullTime(item.until)}`];
            if (item.egress || item.egressLabel) {
                parts.push(`出口 ${item.egressLabel || item.egress}`);
            }
            if ((item.siblings ?? []).length > 0) {
                parts.push(`同出口连带（因 ${item.siblings.map(id => maskAccount(accountShort(id))).join('、')} 被拒）`);
            }
            return parts.join(' · ');
        })
        .join('，');
}

/** 某渠道族上的会话锁绑定（按最近使用倒序），给会话锁列的悬停明细用。 */
function sessionBindingsOf(channel) {
    const familyKey = channel.sessionLock?.familyKey || channel.provider;
    return sessionBindings.value.filter(item => item.familyKey === familyKey);
}

/** 会话锁剩余时长（毫秒）：10 分钟滑动续期，到点即释放。 */
function sessionRemainingMs(until) {
    return Math.max(0, Number(until) - nowTick.value);
}

/** 会话锁列主文案：已绑会话数 / 锁位上限；没有绑定返回空串（页面显示 —）。 */
function sessionLockText(channel) {
    const lock = channel.sessionLock;
    if (!lock || !(lock.held > 0)) {
        return '';
    }
    return `${lock.held}/${lock.slots} 个会话`;
}

/** 会话锁列悬停明细：每个绑定会话的打码 id、模型与剩余时长。 */
function sessionLockTitle(channel) {
    const lock = channel.sessionLock;
    const slotText = `已绑 ${lock?.held ?? 0} / 锁位 ${lock?.slots ?? 0}（锁位 = 渠道并发上限）`;
    const rows = sessionBindingsOf(channel).map(item => {
        const remain = sessionRemainingMs(item.until);
        let left = '即将过期';
        if (remain > 0) {
            left = `剩 ${fmtDuration(remain)}`;
        }
        return `${item.sessionIdMasked} · ${item.model || '未知模型'} · ${left}`;
    });
    const lines = [slotText, '同会话 10 分钟内固定走本渠道（每次请求滑动续期；失败换渠道 / 流内错误帧时释放改绑）'];
    for (const row of rows) {
        lines.push(row);
    }
    return lines.join('\n');
}
</script>

<template>
    <div class="account-page fit-page live-page">
        <section class="acct-panel">
            <div class="acct-toolbar live-toolbar">
                <span class="acct-toolbar-note">
                    每个渠道同时只用一个账号、默认最多处理 {{ maxInFlight === null ? '—' : maxInFlight }} 个请求（单渠道可在「限制器配置」页单独调）；账号出错会暂停一会儿再恢复
                </span>
                <!-- 接入筛选：两家以上接入都有忙渠道时才出现 -->
                <div v-if="accessOptions.length > 1" class="acct-field">
                    <span class="acct-field-label">接入</span>
                    <div class="seg">
                        <button class="seg-btn" :class="{ active: accessFilter === 'all' }" @click="accessFilter = 'all'">
                            全部 <span class="seg-count">{{ allBusyChannels.length }}</span>
                        </button>
                        <button
                            v-for="option in accessOptions"
                            :key="option.id"
                            class="seg-btn"
                            :class="{ active: accessFilter === option.id }"
                            @click="accessFilter = option.id"
                        >
                            {{ option.label }} <span class="seg-count">{{ option.count }}</span>
                        </button>
                    </div>
                </div>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 5 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div v-if="error" class="live-alert danger">
                读取失败：{{ error }}{{ updatedAt ? '（下面是上次读到的数据）' : '' }}
            </div>

            <!-- 顶部统计条：四个读数并排，数字用等宽数字 -->
            <div class="live-stats">
                <div class="live-stat">
                    <div class="live-stat-label">活跃渠道</div>
                    <div class="live-stat-value">{{ fmtInt(stats.channels) }}</div>
                    <div class="live-stat-hint">有进行中的请求 / 会话锁 / 换号锁 / 暂停号</div>
                </div>
                <div class="live-stat">
                    <div class="live-stat-label">进行中的请求</div>
                    <div class="live-stat-value">{{ fmtInt(stats.inFlight) }}</div>
                    <div class="live-stat-hint">全部渠道合计</div>
                </div>
                <div class="live-stat">
                    <div class="live-stat-label">换号稳定锁</div>
                    <div class="live-stat-value">{{ fmtInt(stats.locked) }}</div>
                    <div class="live-stat-hint">{{ switchLockHint }}</div>
                </div>
                <div class="live-stat">
                    <div class="live-stat-label">暂停中的账号</div>
                    <div class="live-stat-value">{{ fmtInt(stats.cooling) }}</div>
                    <div class="live-stat-hint">被限流或拒绝后暂停</div>
                </div>
                <div class="live-stat">
                    <div class="live-stat-label">会话锁</div>
                    <div class="live-stat-value">{{ fmtInt(stats.sessions) }}</div>
                    <div class="live-stat-hint">同会话 10 分钟内固定走同渠道（每次请求续期；失败换渠道 / 流内错误帧时释放改绑）</div>
                </div>
            </div>

            <!-- 首轮加载：骨架块，不铺满屏 spinner -->
            <div v-if="!updatedAt && loading" class="live-skeleton" aria-hidden="true">
                <div v-for="row in 5" :key="row" class="live-skeleton-row">
                    <span class="sk sk-icon"></span>
                    <span class="sk sk-name"></span>
                    <span class="sk sk-account"></span>
                    <span class="sk sk-num"></span>
                    <span class="sk sk-num"></span>
                </div>
            </div>

            <!-- 首轮就读不到：说清是没读到，不把「读失败」画成「没有请求」 -->
            <div v-else-if="!updatedAt && error" class="live-empty">
                <span class="live-empty-icon"><Icon name="pulse" /></span>
                <p>实时状态这次没读到。</p>
                <span>看上方错误提示，点「刷新」重试。</span>
            </div>

            <!-- 空态：图标 + 一句说明 -->
            <div v-else-if="busyChannels.length === 0" class="live-empty">
                <span class="live-empty-icon"><Icon name="pulse" /></span>
                <p>现在没有进行中的请求、会话锁、换号锁或暂停中的号。</p>
                <span>等 DSH / ZCode 开始用这个入口，这里就会显示谁在干活。</span>
            </div>

            <div v-else class="acct-scroll">
                <div class="live-table-wrap">
                    <div class="live-section-head">
                        <div class="live-section-title-wrap">
                            <span class="live-section-title">活跃渠道</span>
                            <span class="live-section-sub">一个渠道一个账号 · 默认最多同时处理 {{ maxInFlight === null ? '—' : maxInFlight }} 个请求（单渠道可单独调） · 会话锁按并发上限分锁位（同会话 10 分钟固定走同渠道，失败换渠道 / 流内错误帧时释放改绑） · 换号锁只挡换号，不挡请求</span>
                        </div>
                        <span class="live-count">{{ busyChannels.length }} 个渠道</span>
                    </div>
                    <div class="fit-scroll live-scroll">
                        <table class="plan-table live-table">
                            <colgroup>
                                <col class="c-ch" />
                                <col class="c-acc" />
                                <col class="c-doing" />
                                <col class="c-session" />
                                <col class="c-lock" />
                                <col class="c-rest" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th>渠道</th>
                                    <th>当前账号</th>
                                    <th>进行中</th>
                                    <th>会话锁</th>
                                    <th>换号稳定锁</th>
                                    <th>暂停中的账号</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="channel in busyChannels" :key="channel.provider">
                                    <td>
                                        <div class="live-channel">
                                            <ProviderLogo :provider="channel.provider" :label="providerLabel(channel.provider)" :size="20" :radius="5" />
                                            <span class="live-channel-name" :title="providerLabel(channel.provider)">{{ providerLabel(channel.provider, { withAccess: false }) }}</span>
                                            <TierChip :provider="channel.provider" />
                                            <!-- 非 Agent2API 的行标接入徽标；默认那家不标 -->
                                            <AccessChip :access-id="accessIdOfRow(channel)" />
                                            <span
                                                v-if="(channel.members?.length ?? 1) > 1"
                                                class="live-family"
                                                :title="'同家上游的插件条目归一族共享调度状态：' + (channel.members || []).join('、')"
                                            >＋族</span>
                                        </div>
                                    </td>
                                    <td :title="activeAccountTitle(channel)">
                                        <div class="live-acct-name">{{ activeAccountLabel(channel) }}</div>
                                        <div v-if="channel.egress" class="live-acct-egress" :title="`出口：${channel.egressLabel || channel.egress}（${channel.egress}）`">
                                            出口 {{ channel.egressLabel || channel.egress }}
                                        </div>
                                    </td>
                                    <td class="num">
                                        <span v-if="channel.inFlight > 0" class="live-state is-ok">
                                            <i class="live-dot"></i>{{ channel.inFlight }} 个
                                        </span>
                                        <span v-else class="live-idle">—</span>
                                    </td>
                                    <td class="num">
                                        <span
                                            v-if="sessionLockText(channel)"
                                            class="live-state is-session"
                                            :title="sessionLockTitle(channel)"
                                        >
                                            <i class="live-dot"></i>{{ sessionLockText(channel) }}
                                        </span>
                                        <span v-else class="live-idle">—</span>
                                    </td>
                                    <td class="num">
                                        <span
                                            v-if="channel.switchLocked"
                                            class="live-state is-warn"
                                            :title="`解冻于 ${fmtFullTime(channel.switchLockUntil)}，剩余 ${fmtDuration(lockRemainingMs(channel.switchLockUntil))}（零额度 / 限制器拦下换号至少 1 小时），只挡换号不挡请求`"
                                        >
                                            <i class="live-dot"></i>{{ lockCountdown(channel.switchLockUntil) }}
                                        </span>
                                        <span v-else class="live-idle">—</span>
                                    </td>
                                    <td class="num">
                                        <span v-if="coolingText(channel)" class="live-state is-danger" :title="coolingTitle(channel)">
                                            <i class="live-dot"></i>{{ coolingText(channel) }}
                                        </span>
                                        <span v-else class="live-idle">—</span>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 5 秒自动刷新</span>
                <span class="footer-note">请求明细去「全局请求流水」页看</span>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 实时状态页：统计条 + 忙渠道表（只在本页生效）── */

/* 页面根：作为本页样式的作用域钩子，同时兜住窄屏收缩 */
.live-page {
    min-width: 0;
}

.live-toolbar {
    padding: 10px 16px;
    background: var(--vr-surface-head);
}

/* 读取失败提示条：与失败台账 / 任务页同一套（浅红底 + 细边） */
.live-alert {
    flex: none;
    margin: 8px 16px 0;
    padding: 7px 10px;
    border: 1px solid #fecaca;
    border-radius: var(--radius-sm);
    background: var(--danger-soft);
    color: var(--danger);
    font-size: 12px;
}

/* 页脚说明：单行省略，长文案不把卡片撑出横向滚动 */
.footer-note {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.live-toolbar .btn.small {
    height: 28px;
    padding: 0 12px;
    display: inline-flex;
    align-items: center;
}

/* 统计条：五张卡并排（会话锁卡用紫色条） */
.live-stats {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 10px;
    padding: 12px 16px 0;
    flex-shrink: 0;
}

.live-stat {
    position: relative;
    overflow: hidden;
    min-width: 0;
    padding: 9px 12px 9px 15px;
    background: var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    box-shadow: var(--vr-card-shadow);
}

/* 左侧 3px 语义色条：活跃渠道靛蓝 / 处理中状态蓝 / 换号锁琥珀 / 暂停红 */
.live-stat::before {
    content: '';
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 3px;
    background: linear-gradient(180deg, #818cf8 0%, #4f46e5 100%);
}

.live-stat:nth-child(2)::before {
    background: linear-gradient(180deg, #38bdf8 0%, #0284c7 100%);
}

.live-stat:nth-child(3)::before {
    background: linear-gradient(180deg, #fbbf24 0%, #d97706 100%);
}

.live-stat:nth-child(4)::before {
    background: linear-gradient(180deg, #fb7185 0%, #dc2626 100%);
}

.live-stat:nth-child(5)::before {
    background: linear-gradient(180deg, #a78bfa 0%, #7c3aed 100%);
}

.live-stat-label {
    font-size: 11.5px;
    letter-spacing: 0.02em;
    color: var(--muted);
}

.live-stat-value {
    margin-top: 3px;
    font-size: 22px;
    font-weight: 650;
    line-height: 1.1;
    letter-spacing: -0.4px;
    color: var(--text);
    font-variant-numeric: tabular-nums;
}

.live-stat-hint {
    margin-top: 3px;
    font-size: 10.5px;
    color: var(--faint);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.live-table-wrap {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    margin: 12px 16px 8px;
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    background: var(--vr-surface-grad);
    box-shadow: var(--vr-card-shadow);
    overflow: hidden;
}

.live-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--line);
    background: var(--vr-surface-head);
    flex-shrink: 0;
}

.live-section-title-wrap {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
}

.live-section-title {
    flex: none;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

.live-section-sub {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--muted);
}

.live-count {
    flex: none;
    padding: 1px 9px;
    border: 1px solid #dfe4f6;
    border-radius: 999px;
    background: linear-gradient(180deg, #f7f9ff 0%, #eef2fe 100%);
    color: #4338ca;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
}

.live-scroll {
    flex: 1;
    min-height: 0;
}

/* 表格：列宽按百分比（宽屏不拉长空白带，窄屏各列一起收，不出横条） */
.live-table {
    width: 100%;
    table-layout: fixed;
}

.live-table col.c-ch {
    width: 22%;
}

.live-table col.c-acc {
    width: 20%;
}

.live-table col.c-doing {
    width: 10%;
}

.live-table col.c-session {
    width: 15%;
}

.live-table col.c-lock {
    width: 15%;
}

.live-table col.c-rest {
    width: 18%;
}

.live-table th {
    height: 34px;
    padding: 0 14px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--muted);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    border-top: 0;
    border-bottom: 1px solid var(--line);
}

.live-table td {
    height: 40px;
    padding: 6px 14px;
    font-size: 12.5px;
    color: var(--text-soft);
    border-bottom: 1px solid var(--line);
    vertical-align: middle;
}

/* 数字列右对齐（进行中） */
.live-table th:nth-child(3),
.live-table td:nth-child(3) {
    text-align: right;
}

.live-table tbody tr:hover td {
    background: #f3f7ff;
}

.live-table tbody tr:last-child td {
    border-bottom: 0;
}

.live-channel {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.live-channel-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
    font-weight: 500;
    color: var(--text);
}

.live-family {
    flex: none;
    padding: 0 5px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 9.5px;
    line-height: 15px;
    white-space: nowrap;
}

.live-acct-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12.5px;
    color: var(--text-soft);
}

/* 出口小字：这个号走哪个代理出口（锁号作用域=渠道+出口时按它分桶） */
.live-acct-egress {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 11px;
    color: var(--faint);
}

/* 状态：软底胶囊 + 圆点 + 文案；文字本身带语义，颜色只做辅助 */
.live-state {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.live-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
    box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.7);
}

.live-state.is-ok {
    color: #047857;
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f4fdf8 0%, #eafaf1 100%);
}

.live-state.is-warn {
    color: #b45309;
    border-color: #f5ddb0;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
}

.live-state.is-danger {
    color: #b91c1c;
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff6f6 0%, #ffeded 100%);
}

/* 会话锁 chip：靛紫系，与换号锁琥珀 / 暂停红区分开 */
.live-state.is-session {
    color: #5b21b6;
    border-color: #ddd0f8;
    background: linear-gradient(180deg, #faf7ff 0%, #f1ebff 100%);
}

.live-idle {
    color: var(--faint);
    font-size: 12px;
}

/* 空态 */
.live-empty {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 24px;
    text-align: center;
    color: var(--muted);
}

/* 空态图标：品牌软底 + 光晕（与全站空态同一语言，不摆一枚灰圆） */
.live-empty-icon {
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

.live-empty-icon :deep(.nav-icon) {
    width: 18px;
    height: 18px;
    opacity: 1;
}

.live-empty p {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-soft);
}

.live-empty span {
    font-size: 12px;
    color: var(--muted);
}

/* 首轮骨架 */
.live-skeleton {
    flex: 1;
    min-height: 0;
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.live-skeleton-row {
    display: flex;
    align-items: center;
    gap: 14px;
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
    animation: live-sk-sheen 1.6s linear infinite;
}

.sk-icon {
    width: 20px;
    height: 20px;
    border-radius: 6px;
}

.sk-name {
    width: 120px;
}

.sk-account {
    width: 150px;
}

.sk-num {
    width: 64px;
    margin-left: auto;
}

@keyframes live-sk-sheen {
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

@media (max-width: 1080px) {
    .live-stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}
</style>
