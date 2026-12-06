<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fetchStatus } from '../api.js';
import { fmtClock, fmtFullTime, fmtDuration, accountShort } from '../format.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { ensureChannelMeta, providerLabel, providerRank } from '../composables/useChannelMeta.js';

/**
 * 实时状态页（大白话）：谁在干活 · 哪些号在歇着。
 * 5 秒自动刷新；数据来自后台运行时状态，只读。请求明细在「请求流水」页。
 * 渠道显示名 / 顺位与账号短 id 走公共帮手（useChannelMeta / format），本页不再各抄一份。
 * 换号锁倒计时按秒自走（nowTick），不用等 5 秒轮询才跳一格。
 */
const REFRESH_MS = 5000;

const channels = ref([]);
const routing = ref(null);
const updatedAt = ref(0);
const loading = ref(false);
/** 每秒跳一次的时钟：锁倒计时的心跳，只驱动显示，不碰数据 */
const nowTick = ref(Date.now());
let timer = null;
let tickTimer = null;

let pullInFlight = false;

async function pull() {
    // 在飞去重：上一轮还没回来就跳过本轮（后端慢时 5 秒轮询会堆请求）
    if (pullInFlight) {
        return;
    }
    pullInFlight = true;
    loading.value = true;
    try {
        const status = await fetchStatus();
        channels.value = Array.isArray(status.channels) ? status.channels : [];
        // 换号锁时长跟运行参数走：status 里现成带着 routing，不用另发请求
        if (status.routing && Number(status.routing.switchLockSec) > 0) {
            routing.value = status.routing;
        }
        updatedAt.value = Date.now();
    } catch {
        // 失败保留上次数据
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

/** 只显示「三列里有内容」的渠道：有在飞请求 / 换号锁 / 暂停号；先后跟渠道顺位（排序表口径）。 */
const busyChannels = computed(() => (
    (channels.value || [])
        .filter(channel => (
            channel.inFlight > 0 || channel.switchLocked || (channel.cooldowns?.length > 0)
        ))
        .sort((left, right) => providerRank(left.provider) - providerRank(right.provider))
));

/** 顶部读数：活跃渠道数、进行中请求数、换号锁、暂停中的号。 */
const stats = computed(() => {
    let inFlight = 0;
    let locked = 0;
    let cooling = 0;
    for (const channel of busyChannels.value) {
        inFlight += Number(channel.inFlight) || 0;
        if (channel.switchLocked) {
            locked += 1;
        }
        cooling += channel.cooldowns?.length ?? 0;
    }
    return { channels: busyChannels.value.length, inFlight, locked, cooling };
});

/** 换号锁时长（运行参数 switchLockSec，秒）：读不到显示「一段时间」兜底。 */
const switchLockSec = computed(() => {
    const value = Number(routing.value?.switchLockSec);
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
        return '换到新号后一段时间内不再换号';
    }
    return `换到新号后 ${fmtDuration(switchLockSec.value * 1000)}内不再换号`;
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

/** 当前账号下行短号：只有拿到真实名才显示，避免名字本身就是短号时重复一遍。 */
function activeAccountShort(channel) {
    if (!channel.activeAccountName) {
        return '';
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
            if (name) {
                return `${maskAccountName(name)} 歇到 ${fmtFullTime(item.until)}`;
            }
            return `${maskAccount(accountShort(item.accountId))} 歇到 ${fmtFullTime(item.until)}`;
        })
        .join('，');
}
</script>

<template>
    <div class="account-page fit-page">
        <section class="acct-panel">
            <div class="acct-toolbar">
                <span class="muted-text acct-toolbar-note">
                    每个渠道同时只用一个账号、最多处理 2 个请求；账号出错会暂停一会儿再恢复
                </span>
                <div class="acct-toolbar-actions">
                    <span class="refresh-note">每 5 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                    <button class="btn small" :disabled="loading" @click="pull">刷新</button>
                </div>
            </div>

            <div class="stat-grid stat-grid-4">
                <div class="stat-card">
                    <div class="stat-label">活跃渠道</div>
                    <div class="stat-value">{{ stats.channels }}</div>
                    <div class="stat-hint">有在飞请求 / 换号锁 / 暂停号</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">进行中的请求</div>
                    <div class="stat-value">{{ stats.inFlight }}</div>
                    <div class="stat-hint">全部渠道合计</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">换号稳定锁</div>
                    <div class="stat-value">{{ stats.locked }}</div>
                    <div class="stat-hint">{{ switchLockHint }}</div>
                </div>
                <div class="stat-card">
                    <div class="stat-label">暂停中的账号</div>
                    <div class="stat-value">{{ stats.cooling }}</div>
                    <div class="stat-hint">被限流或拒绝后暂停</div>
                </div>
            </div>

            <div v-if="busyChannels.length === 0" class="empty acct-empty fit-empty">
                现在没有在飞的请求、换号锁或暂停中的号。等 DSH / ZCode 开始用这个入口，这里就会显示谁在干活。
            </div>

            <div v-else class="acct-scroll">
                <section class="channel-section">
                    <div class="channel-section-head">
                        <div class="channel-head-left">
                            <div class="plan-pool-badge">干</div>
                            <div>
                                <div class="channel-name">活跃渠道</div>
                                <div class="channel-id">一个渠道一个账号 · 一个渠道最多同时处理 2 个请求 · 换号锁只挡换号，不挡请求</div>
                            </div>
                        </div>
                        <div class="channel-counts">
                            <span class="chip status info"><i class="chip-dot"></i>{{ busyChannels.length }} 个渠道</span>
                        </div>
                    </div>
                    <div class="fit-scroll">
                        <table class="plan-table plan-live-table">
                        <colgroup>
                            <col class="c-ch" />
                            <col class="c-acc" />
                            <col class="c-doing" />
                            <col class="c-lock" />
                            <col class="c-rest" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th>渠道</th>
                                <th>当前账号</th>
                                <th>进行中</th>
                                <th>换号稳定锁</th>
                                <th>暂停中的账号</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="channel in busyChannels" :key="channel.provider">
                                <td>
                                    <div class="plan-ch">
                                        <ProviderLogo :provider="channel.provider" :label="providerLabel(channel.provider)" :size="20" :radius="5" />
                                        <span class="account-name">{{ providerLabel(channel.provider) }}</span>
                                        <span
                                            v-if="(channel.members?.length ?? 1) > 1"
                                            class="live-family"
                                            :title="'同家上游的插件条目归一族共享调度状态：' + (channel.members || []).join('、')"
                                        >＋族</span>
                                    </div>
                                </td>
                                <td :title="activeAccountTitle(channel)">
                                    <div class="live-acct-name">{{ activeAccountLabel(channel) }}</div>
                                    <div v-if="activeAccountShort(channel)" class="live-acct-sub">{{ activeAccountShort(channel) }}</div>
                                </td>
                                <td>
                                    <span v-if="channel.inFlight > 0" class="chip status ok">
                                        <i class="chip-dot"></i>{{ channel.inFlight }} 个
                                    </span>
                                </td>
                                <td>
                                    <span
                                        v-if="channel.switchLocked"
                                        class="chip status warn"
                                        :title="`解冻于 ${fmtFullTime(channel.switchLockUntil)}，锁 ${switchLockSec === null ? '一段时间' : fmtDuration(switchLockSec * 1000)}，只挡换号不挡请求`"
                                    >
                                        <i class="chip-dot"></i>{{ lockCountdown(channel.switchLockUntil) }}
                                    </span>
                                </td>
                                <td>
                                    <span v-if="coolingText(channel)" class="chip status danger" :title="coolingTitle(channel)">
                                        <i class="chip-dot"></i>{{ coolingText(channel) }}
                                    </span>
                                </td>
                            </tr>
                        </tbody>
                        </table>
                    </div>
                </section>
            </div>

            <div class="acct-footer">
                <span class="footer-note">只读 · 每 5 秒自动刷新</span>
                <span class="footer-note">请求明细去「请求流水」页看</span>
            </div>
        </section>
    </div>
</template>
