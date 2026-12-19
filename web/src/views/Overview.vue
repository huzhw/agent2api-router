<script setup>
import { accessIdOfRow } from '../composables/useChannelMeta.js';
import AccessChip from '../components/AccessChip.vue';
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue';
import ProviderLogo from '../components/ProviderLogo.vue';
import LedgerCard from '../components/LedgerCard.vue';
import ReportListCard from '../components/ReportListCard.vue';
import CacheRateCard from '../components/CacheRateCard.vue';
import { ensureIcons } from '../icons.js';
import { emptyState, fetchCheckinCenter, fetchMakeupStatus, fetchOverviewBrief, fetchState, fetchStatus, forceRefresh, fetchAccessBrief, refreshAccess } from '../api.js';
import { fmtAmount, fmtClock, fmtDateTime, fmtInt, toMillis } from '../format.js';
import { balanceAggregateView } from '../usageReadings.js';
import { maskAccount, maskAccountName } from '../mask.js';
import { providerLabel, ensureChannelMeta, isCandidateProvider } from '../composables/useChannelMeta.js';

/**
 * 总览页（一屏版）：第一排三卡 = 健康度（含四类细分数字）/ 今日签到 / 消耗小账，
 * 第二排四卡 = Top 提供商 / Top 账号 / 模型用量（各前 4 名）+ 缓存命中率（四窗），渠道卡铺满剩余高度。
 * 整页锁视口高度（App.vue 的 main-fit + 本页 overview-fit），内容按 1fr 分配，不出页面滚动条。
 * 本页独立刷新：每 30 秒自动拉一次状态与今日读数，也可手动点刷新。
 *
 * 传了 accessId（如 magpie）= 某家接入复用同款版式，数据来自 /api/router/access/brief。
 */
const props = defineProps({
    accessId: { type: String, default: '' }
});
const isAccess = computed(() => Boolean(props.accessId));
const accessLabel = computed(() => (props.accessId === 'magpie' ? 'Magpie' : (props.accessId || 'Agent2API 网关')));
const REFRESH_MS = 30000;

/**
 * 网关原签到窗口（北京时间）：只作参考展示。
 * Router 已停掉网关的定时签到，这个窗口现在只剩一个用途 —— 推导复检起点（窗口结束 + 30 分钟）。
 * 读不到后端下发的值时不编默认窗口，直接说「等待网关时间」。
 */
const mainRoundText = computed(() => {
    const start = makeup.value?.mainRoundStart;
    const end = makeup.value?.mainRoundEnd;
    return start && end ? `${start}–${end}` : '等待网关时间';
});

const state = ref(emptyState());
/** 今日读数：{ checkin, usage, ledger }；没读到为 null，页面写「—」 */
const brief = ref(null);
const briefError = ref('');
/** 签到中心每渠道进度：{ ok, stale, data:{providers:[{provider,done,total}]} }；没读到为 null */
const center = ref(null);
const centerError = ref('');
/** 补签状态：{ config:{enabled,time}, nextRunAt, today:{…} }；没读到为 null */
const makeup = ref(null);
/** 实时使用状态：/api/router/status 的 channels + queueDepth；没读到为 null */
const live = ref(null);
const errorText = ref('');
const loading = ref(false);
const updatedAt = ref(0);
let timer = null;
/**
 * 轮询去重 + 响应序号（2026-12-07 审查 P2-18）：
 * - 30 秒轮询 + 手动「同步」+ visibilitychange 补拉会叠起来，后端可能被堆多个
 *   /api/router/overview-brief（每个都要现查网关库三处），形成正反馈；
 * - 没有序号时，慢的旧响应会覆盖新的（比如手动同步先回、轮询后回）。
 * 用 pullInFlight 挡住并发、requestSeq 保证只接受最新一轮的结果。
 */
let pullInFlight = false;
let requestSeq = 0;

async function load(force = false) {
    // 已在拉 → 直接跳过（手动同步也跳过：让它等这一轮跑完，用户再点一次即可）
    if (pullInFlight) {
        return;
    }
    pullInFlight = true;
    const seq = requestSeq + 1;
    requestSeq = seq;
    loading.value = true;
    // 手动「同步」失败的原因独立保存：后面 state 拉取成功会把 errorText 清掉，
    // 不清这条，否则用户点「同步」失败后提示一闪就没
    let syncError = '';
    try {
        if (force) {
            // 手动「同步」按钮：让网关把账号 / 模型 / 目录全量重拉一遍再读数。
            // 失败不中止整次刷新 —— 后面五个数据接口照常拉，错误只在按钮旁提示，
            // 原来的写法（await 无 catch）抛错会把整次刷新中止、界面无任何反馈。
            try {
                if (isAccess.value) {
                    await refreshAccess(props.accessId);
                } else {
                    await forceRefresh();
                }
            } catch (e) {
                syncError = `${isAccess.value ? '接入同步' : '网关同步'}失败：${e.message || String(e)}`;
            }
        }
        if (isAccess.value) {
            // 某家接入复用同款总览：一次取回 state / brief / center / makeup / live
            const data = await fetchAccessBrief(props.accessId);
            if (seq !== requestSeq) {
                return;
            }
            state.value = data.state ?? emptyState();
            brief.value = data.brief ?? null;
            center.value = data.center ?? null;
            makeup.value = data.makeup ?? null;
            live.value = data.live ?? null;
            briefError.value = '';
            centerError.value = '';
            updatedAt.value = Date.now();
            if (syncError) {
                errorText.value = syncError;
            } else if (data.state?.gateway?.ok) {
                errorText.value = '';
            } else {
                errorText.value = `${accessLabel.value} 不可达：${data.state?.gateway?.lastError || '未知错误'}`;
            }
            return;
        }
        // 状态、今日读数、签到进度、补签状态、实时使用各拉各的：一个失败不拖垮另一个
        const [stateResult, briefResult, centerResult, makeupResult, liveResult] = await Promise.allSettled([
            fetchState(),
            fetchOverviewBrief(force),
            fetchCheckinCenter(force),
            fetchMakeupStatus(),
            fetchStatus()
        ]);
        // 序号不对 = 已经有更新的一轮在跑（或本轮已被更新的一轮取代）→ 丢弃本轮结果
        if (seq !== requestSeq) {
            return;
        }
        if (stateResult.status === 'fulfilled') {
            const data = stateResult.value;
            state.value = data;
            updatedAt.value = Date.now();
            if (syncError) {
                // 同步失败优先于「网关可达」：两件事都得让人看见
                errorText.value = syncError;
            } else if (data.gateway.ok) {
                errorText.value = '';
            } else {
                errorText.value = `网关不可达：${data.gateway.lastError || '未知错误'}`;
            }
        } else if (syncError) {
            errorText.value = `${syncError}；状态接口也失败了：${stateResult.reason?.message ?? stateResult.reason}`;
        } else {
            errorText.value = `接口请求失败：${stateResult.reason?.message ?? stateResult.reason}`;
        }
        if (briefResult.status === 'fulfilled') {
            brief.value = briefResult.value;
            briefError.value = '';
        } else {
            briefError.value = `今日读数没读到：${briefResult.reason?.message ?? briefResult.reason}`;
        }
        if (centerResult.status === 'fulfilled') {
            center.value = centerResult.value;
            centerError.value = '';
        } else {
            centerError.value = `签到中心没读到：${centerResult.reason?.message ?? centerResult.reason}`;
        }
        // 补签状态只用来写时刻，读不到就显示「—」，不单独报错占版面
        makeup.value = makeupResult.status === 'fulfilled' ? makeupResult.value : null;
        // 实时使用读不到就整块写「—」，不拿旧数冒充
        live.value = liveResult.status === 'fulfilled' ? liveResult.value : null;
    } finally {
        loading.value = false;
        pullInFlight = false;
    }
}

/** 开始 30 秒轮询（只在页签可见时跑）。 */
function startPolling() {
    if (timer) {
        return;
    }
    timer = setInterval(() => load(false), REFRESH_MS);
}

/** 停止轮询：页签隐藏时不再定时打接口。 */
function stopPolling() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

/** 页签切走就停，切回先补一次再继续：后台不空转，回来不落后。 */
function onVisibilityChange() {
    if (document.hidden) {
        stopPolling();
        return;
    }
    startPolling();
    load(false);
}

onMounted(() => {
    load();
    // 渠道 logo 与账号页共用同一份缓存，只拉一次
    ensureIcons();
    // 渠道显示名（实时块里的渠道标签用）：跨页共享同一份缓存，进页刷一次
    ensureChannelMeta().catch(() => {
        // 渠道名读不到就先显示 id
    });
    startPolling();
    document.addEventListener('visibilitychange', onVisibilityChange);
});

onBeforeUnmount(() => {
    stopPolling();
    document.removeEventListener('visibilitychange', onVisibilityChange);
});

const summary = computed(() => state.value.summary);

/**
 * 版本读数：由 App.vue 通过 provide('shellVersions') 下发（与顶栏同一次轮询）。
 * 单独挂载本页（没有外壳）时拿不到，退成空值，胶囊按「版本未知」显示。
 */
const shellVersions = inject('shellVersions', null);

/** 路由版本胶囊：点一下跳「更新日志」页（走地址栏 hash，外壳的 hashchange 会切页） */
const routeVersionChip = computed(() => {
    const version = String(shellVersions?.iterVersion?.value ?? '').trim();
    if (!version) {
        return { text: '路由版本未知', tone: 'muted', title: '还没读到路由版本，稍后自动重试' };
    }
    return {
        text: `路由 ${version}`,
        tone: 'plain',
        title: `当前路由版本 ${version} · 点击打开更新日志`
    };
});

/**
 * 网关版本胶囊：读网关自己的软件更新缓存结果（后端每 30 分钟读一次）。
 * 三态：有新版本（warn，可点去下载页）/ 已是最新（ok）/ 读不到（muted）。
 */
const gatewayVersionChip = computed(() => {
    const info = shellVersions?.gatewayUpdate?.value ?? null;
    if (!info) {
        return { text: '网关版本未知', tone: 'muted', title: '尚未读到网关版本', href: '' };
    }
    if (!info.ok) {
        return {
            text: '网关版本未知',
            tone: 'muted',
            title: `读取网关版本失败：${info.lastError || '未知原因'}（网关离线或 Key 失效时不影响转发）`,
            href: ''
        };
    }
    if (info.hasUpdate) {
        return {
            text: `网关 ${info.currentVersion} → ${info.latestVersion} · 去升级`,
            tone: 'warn',
            title: `网关有新版本 ${info.latestVersion}（当前 ${info.currentVersion}）· 点击打开发布页`,
            href: info.pageUrl || ''
        };
    }
    return {
        text: `网关 ${info.currentVersion} · 已是最新`,
        tone: 'ok',
        title: `网关当前 ${info.currentVersion}，已是最新版本`,
        href: ''
    };
});

/** 点路由版本胶囊：切到「更新日志」页（地址栏 hash 由外壳的 watch 接管） */
function openIterLog() {
    window.location.hash = '#iterlog';
}

/** 今日签到：{ today:{accounts,ok,pending,failed}, providers:[…] }；网关库读不到为 null */
const checkin = computed(() => brief.value?.checkin ?? null);

/** 今日用量：{ today:{requests,costCny,…}, providers:[…] }；网关库读不到为 null */
const usage = computed(() => brief.value?.usage ?? null);

/** 渠道 id → 显示名（签到 chip 与渠道卡用同一份名字） */
const providerLabels = computed(() => {
    const map = new Map();
    for (const channel of state.value.channels) {
        const label = channel.label || channel.channelId || channel.id;
        map.set(channel.id, label);
        // 接入层状态行带裸 channelId（provider 读数按裸 id 索引）
        if (channel.channelId) {
            map.set(channel.channelId, label);
        }
        // status / locks 下发的行键是复合键，这里同步登记一份，实时块才不会显示原始键
        if (!channel.accessId || channel.accessId === 'agent2api') {
            map.set(`agent2api::${channel.id}`, label);
        }
    }
    return map;
});

/**
 * 实时使用状态（健康度卡右侧那块）：
 * - inFlight：所有渠道正在处理的请求合计；
 * - active：有在用号的渠道数 / 渠道总数；
 * - cooling：整条渠道暂停中的数量（单个号暂停不算，已经在健康度里体现）；
 * - queue：排队等待的请求数；
 * - busy：正在出力的渠道（inFlight > 0），按处理数降序，卡面只挂前 4 个。
 * 读不到时 ready=false，整块写「—」，不拿旧数冒充。
 */
const liveSummary = computed(() => {
    const data = live.value;
    const channels = Array.isArray(data?.channels) ? data.channels : [];
    let inFlight = 0;
    let active = 0;
    let cooling = 0;
    const busy = [];
    for (const channel of channels) {
        const count = Number(channel.inFlight) || 0;
        inFlight += count;
        if (channel.activeAccountId) {
            active += 1;
        }
        if (channel.channelCooling) {
            cooling += 1;
        }
        if (count > 0) {
            busy.push({
                provider: channel.provider,
                // 状态行是复合键（接入id::渠道id）：providerLabels 只登记了 Agent2API 那份，
                // 别的接入走 providerLabel 的通用回落，别把原始复合键贴到页面
                label: providerLabels.value.get(channel.provider) || providerLabel(channel.provider),
                count
            });
        }
    }
    busy.sort((left, right) => right.count - left.count);
    return {
        ready: data !== null,
        inFlight,
        active,
        total: channels.length,
        cooling,
        queue: Number(data?.queueDepth) || 0,
        busy: busy.slice(0, 4),
        busyMore: Math.max(0, busy.length - 4)
    };
});

/**
 * 待处理账号：只留真需要人动手的两类——要重登 / 已过期。
 * 余额不足、限流暂停由网关自动跳过或等待恢复，不算待办；自己停用的号也不算。
 * 卡面最多 3 条，其余写 +N。
 */
const attention = computed(() => {
    const now = Date.now();
    const rows = [];
    for (const channel of state.value.channels) {
        const label = providerLabels.value.get(channel.id) || channel.id;
        for (const account of channel.accounts ?? []) {
            if (!account.enabled) {
                continue;
            }
            let reason = '';
            let detail = '';
            if (account.needsRelogin) {
                reason = '要重登';
                detail = account.needsReloginReason || '';
            } else if (Number(account.expiresAt) > 0 && toMillis(account.expiresAt) <= now) {
                // 到期值统一归一到毫秒再比：个别渠道给 10 位秒（Trae），直接跟毫秒 now 比会把
                // 2027 年到期判成「已过期」。与账号页同一口径（都走 toMillis）。
                reason = '已过期';
            }
            if (!reason) {
                continue;
            }
            const name = account.name
                ? maskAccountName(account.name)
                : maskAccount(account.shortId || account.id);
            rows.push({
                key: account.id,
                provider: label,
                name,
                reason,
                tone: 'danger',
                tip: `${label} · ${name}：${reason}${detail ? `（${detail}）` : ''}`
            });
        }
    }
    // 要重登的排前面（还在转发里试），已过期其次
    rows.sort((left, right) => (left.reason === '要重登' ? 0 : 1) - (right.reason === '要重登' ? 0 : 1));
    return {
        rows: rows.slice(0, 3),
        rest: Math.max(0, rows.length - 3),
        total: rows.length
    };
});

/** 待办列悬停：口径与来源写清楚 */
const attentionTip = computed(() => {
    const data = attention.value;
    if (data.total === 0) {
        return '没有要重登或已过期的号。余额不足、限流暂停由网关自动跳过或等待恢复，不算待办。';
    }
    return `共 ${data.total} 个号需要你处理（要重登 / 已过期），网关不会自动修好。`
        + '\n余额不足、限流暂停由网关自动跳过或等待恢复，不在这里；卡面最多列 3 条，其余看「账号与余额」页。';
});

/** 实时块悬停：把四个读数的口径写清楚，并说明刷新节奏 */
const liveTip = computed(() => {
    const data = liveSummary.value;
    if (!data.ready) {
        return '实时状态没读到（/api/router/status），显示「—」不是 0。';
    }
    return `正在处理 ${data.inFlight} 个请求 · 在用渠道 ${data.active}/${data.total} · 整条渠道暂停 ${data.cooling} 条 · 排队 ${data.queue} 个。\n`
        + '每 30 秒随总览刷新；要看逐秒跳动去「实时状态」页。';
});

/** 签到中心读数：{ todayDone, todayEligible, providers }；没读到为 null */
const checkinCenter = computed(() => center.value?.data ?? null);

/** 签到中心按渠道索引：provider → { provider, done, total } */
const checkinCenterByProvider = computed(() => {
    const map = new Map();
    for (const item of checkinCenter.value?.providers ?? []) {
        map.set(item.provider, item);
    }
    return map;
});

/**
 * 渠道卡右下角签到标记：
 * - 该渠道被设为不参与签到：灰字「不参与」（如 ZCode 没有每日福利可领）；
 * - 有应签号：已签 done / total（全签绿、部分琥珀、一个没签灰）；
 * - 渠道没有签到链路：灰字「无签到」；
 * - 签到中心没读到：灰字「签到 —」，并带上失败原因。
 */
function checkinOf(provider) {
    const data = checkinCenter.value;
    if (!data) {
        const reason = centerError.value ? `（${centerError.value}）` : '';
        return {
            text: '签到 —',
            tone: 'muted',
            title: `签到中心这次没读到${reason}，不是没签。`
        };
    }
    const item = checkinCenterByProvider.value.get(provider);
    if (item?.skipped) {
        return {
            text: '不参与',
            tone: 'muted',
            title: '该渠道已设为不参与每日签到（上游没有可领的福利），Router 不会去点它；'
                + '去「每日签到」页点渠道胶囊可恢复。'
        };
    }
    if (!item || item.total <= 0) {
        return {
            text: '无签到',
            tone: 'muted',
            title: '该渠道没有签到链路，不参与每日签到。'
        };
    }
    let tone = 'warn';
    if (item.done >= item.total) {
        tone = 'ok';
    } else if (item.done === 0) {
        tone = 'muted';
    }
    const stale = center.value?.ok === true ? '' : '；网关暂时不通，这是上次读到的旧数';
    return {
        text: `已签 ${item.done}/${item.total}`,
        tone,
        title: `今日签到 ${item.done} / ${item.total} 个号（签到中心口径，含接口签到与网关自动签到${stale}）`
    };
}

/**
 * 渠道卡「续期方式」标记：回答这个渠道里有没有「到期必须人工重登」的号。
 * - 有启用号「不能自动续期 + 有到期时间」→ 「手动续期」（琥珀），悬停给明细；
 * - 网关没下发 canRefresh → 「续期未知」（灰），不猜；
 * - 自动续期 / 长期凭据（无到期，纯 API key）/ 没有启用号 → 返回 null，卡面不打标。
 * 停用号不参与判断（由「停用」chip 表达）。
 */
function refreshOf(channel) {
    const counts = channel.counts ?? {};
    const auto = Number(counts.autoRefresh) || 0;
    const manual = Number(counts.manualRefresh) || 0;
    const longLived = Number(counts.staticRefresh) || 0;
    const unknown = Number(counts.unknownRefresh) || 0;
    const total = auto + manual + longLived + unknown;
    if (manual > 0) {
        const soonest = Number(channel.manualSoonestAt) || 0;
        const when = soonest > 0 ? `；最早 ${fmtDateTime(soonest)} 到期` : '';
        return {
            text: '手动续期',
            tone: 'warn',
            title: `该渠道 ${total} 个启用号：${auto} 个自动续期、${longLived} 个长期凭据（无到期）、${manual} 个没有续期通道、到期要人工重登${when}。`
        };
    }
    if (unknown > 0) {
        return {
            text: '续期未知',
            tone: 'muted',
            title: `该渠道 ${total} 个启用号里，${unknown} 个网关没下发续期方式，判断不了。`
        };
    }
    return null;
}

/** 今日用量按渠道索引：provider → { requests, costCny, … } */
const usageByProvider = computed(() => {
    const map = new Map();
    for (const item of usage.value?.providers ?? []) {
        map.set(item.provider, item);
    }
    return map;
});

/**
 * 渠道卡「今日调用」读数：与消耗小账今日段同源（网关 requests 今日聚合）。
 * 今天没有调用就是 0 次；整份用量没读到时写「—」，不拿 0 冒充。
 * 末尾并上今日 token：同一行数据里的 totalTokens，不新增查询，文案与下面累计行
 * 「累计 N 次 · M tok」对齐，方便同日 / 累计两行直接对照。
 */
function callsOf(provider) {
    if (!usage.value) {
        return {
            text: '今日 — 次 · — tok',
            title: '今日用量这次没读到，显示「—」不是 0 次。'
        };
    }
    const item = usageByProvider.value.get(provider);
    const requests = Number(item?.requests) || 0;
    let title = `今日调用 ${fmtInt(requests)} 次`;
    const cost = Number(item?.costCny);
    if (Number.isFinite(cost) && cost > 0) {
        title += ` · ≈¥${fmtCny(cost)}`;
    }
    const tokens = Number(item?.totalTokens);
    // 0 token 一律写「—」：有调用的多半是上游没回 usage（豆包工作这类），没调用的就是今天还没量。
    // 不写「0 tok」，免得跟「真 0」混淆。
    if (!Number.isFinite(tokens) || tokens <= 0) {
        const why = requests > 0
            ? `该渠道今日 ${fmtInt(requests)} 次调用，但 token 合计为 0 —— 上游没回 usage，不是漏算。`
            : '该渠道今天还没有调用，没有 token 读数（显示「—」不是 0）。';
        return {
            text: `今日 ${fmtInt(requests)} 次 · — tok`,
            title: `${title}（网关 requests 今日聚合，与消耗小账同源）；${why}`
        };
    }
    title += ` · ${fmtInt(tokens)} token`;
    return {
        text: `今日 ${fmtInt(requests)} 次 · ${fmtAmount(tokens)} tok`,
        title: `${title}（网关 requests 今日聚合，与消耗小账同源）`
    };
}

/**
 * 渠道卡「累计调用」读数：消耗账本按渠道累计（已折叠的日/月账 + 今天活水，永久保留），
 * 与消耗小账同一份数 —— 总览 30 秒缓存里一起下发，不新增查询。
 * 账本没读到写「—」，不拿 0 冒充。
 */
function totalCallsOf(provider) {
    const ledger = brief.value?.ledger;
    const list = Array.isArray(ledger?.data?.providers) ? ledger.data.providers : null;
    if (!list) {
        const why = ledger?.ok === false ? `（${ledger.error || '账本这次没读到'}）` : '';
        return {
            text: '累计 — 次',
            title: `累计调用这次没读到${why}，显示「—」不是 0 次。`
        };
    }
    const hit = list.find(item => String(item.provider) === String(provider));
    const requests = Number(hit?.requests) || 0;
    return {
        text: `累计 ${fmtInt(requests)} 次`,
        title: `累计调用 ${fmtInt(requests)} 次（消耗账本：已折叠的日/月账 + 今天活水，永久累计；同上游历史渠道 id 已归并）`
    };
}

/**
 * 渠道卡「累计 token」读数：与累计调用同一份账本读数（providers 里多带一个 tokens 字段），
 * 不新增查询。文案只回 token 本身，由模板和累计次数拼成一行「累计 N 次 · M tok」。
 * 账本没读到、或账本读数没带 tokens 字段，都写「—」，不拿 0 冒充。
 */
function totalTokensOf(provider) {
    const ledger = brief.value?.ledger;
    const list = Array.isArray(ledger?.data?.providers) ? ledger.data.providers : null;
    if (!list) {
        const why = ledger?.ok === false ? `（${ledger.error || '账本这次没读到'}）` : '';
        return {
            text: '— tok',
            title: `累计 token 这次没读到${why}，显示「—」不是 0。`
        };
    }
    const hit = list.find(item => String(item.provider) === String(provider));
    const tokens = Number(hit?.tokens);
    if (!Number.isFinite(tokens)) {
        return {
            text: '— tok',
            title: '账本这次没带 token 字段 —— 显示「—」不是 0。'
        };
    }
    // 0 token 一律写「—」：有调用的多半是上游没回 usage（豆包工作这类），没调用的就是还没有用量。
    // 不写「0 tok」，免得跟「真 0」混淆。
    if (tokens <= 0) {
        const requests = Number(hit?.requests) || 0;
        return {
            text: '— tok',
            title: requests > 0
                ? `该渠道累计 ${fmtInt(requests)} 次调用，但账本 token 合计为 0 —— 上游没回 usage，不是漏算。`
                : '该渠道还没有调用，没有 token 读数（显示「—」不是 0）。'
        };
    }
    return {
        text: `${fmtAmount(tokens)} tok`,
        title: `累计 token ${fmtInt(tokens)}（消耗账本：已折叠的日/月账 + 今天活水；同上游历史渠道 id 已归并）`
    };
}

/** 签到额度数字：整数原样，小数留一位 */
function fmtClaimNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return '—';
    }
    return Number.isInteger(number) ? String(number) : number.toFixed(1);
}

/** 今日签到 chip：只列回执里带额度的渠道（最多 4 个），其余靠悬浮看明细 */
const claimChips = computed(() => {
    const list = checkin.value?.providers ?? [];
    return list
        .filter(item => Array.isArray(item.amounts) && item.amounts.length > 0)
        .slice(0, 4)
        .map(item => {
            const label = providerLabels.value.get(item.provider) || item.provider;
            const amounts = item.amounts.map(amount => `${fmtClaimNumber(amount.amount)} ${amount.unit}`).join(' / ');
            return {
                provider: item.provider,
                label,
                text: amounts,
                title: `${label}：今日签到成功 ${item.ok} / ${item.accounts} 号 · 回执额度 ${amounts}`
            };
        });
});

/** 今日签到整卡悬停：逐渠道明细 + 口径说明（额度不跨渠道相加） */
const claimTip = computed(() => {
    const data = checkin.value;
    if (!data) {
        return '签到记录这次没读到（网关库不可用），显示「—」不是 0。';
    }
    const lines = (data.providers ?? []).map(item => {
        const label = providerLabels.value.get(item.provider) || item.provider;
        const amounts = item.amounts.length
            ? item.amounts.map(amount => `${fmtClaimNumber(amount.amount)} ${amount.unit}`).join('、')
            : '回执未带额度，只计号数';
        return `${label}：成功 ${item.ok} / ${item.accounts} 号（${amounts}）`;
    });
    // 主数字带分母（应签）时补一句口径：分母与分子来源不同，不做数值钳制
    const eligible = checkinCenter.value ? Number(checkinCenter.value.todayEligible) || 0 : null;
    const heroNote = eligible !== null && eligible > 0
        ? `\n主数字「${data.today.ok} / ${eligible}」：分母是网关签到中心判定的今日应签号数（已扣除不参与签到的渠道，与渠道卡「已签 x / y」同源），分子按签到记录去重，两处口径不同、极端情况可能对不齐。`
        : '';
    return `今日有记录 ${data.today.accounts} 号，成功 ${data.today.ok} 号（${checkinSplit.value.text}；同号重试只按最后一条计）。\n`
        + (lines.length ? lines.join('\n') : '今天还没有签到记录。')
        + heroNote
        + '\n额度取自签到回执原文，各渠道单位不同（积分 / 魔粒 / 额度），不相加、不换算。';
});

/**
 * 签到时刻行：写 Router 自己的两轮时刻 —— 签到的执行者只有 Router。
 * 网关原窗口已停用，只降级进悬浮提示一句，不再占主行位置（否则看起来像网关还在排班）。
 * 主轮 / 复检时刻都以后端下发为准；读不到写「—」，自动签到关着写「已关」。
 */
const checkinSchedule = computed(() => {
    if (isAccess.value) {
        return {
            text: `${accessLabel.value} 插件签到（只读）`,
            tip: '签到由 Magpie 插件自己执行（plugin-checkin.json）；Router 只读展示，不排程、不补签、不改 Magpie 配置。'
        };
    }
    const config = makeup.value?.config ?? null;
    if (!config) {
        return {
            text: 'Router 签到 —',
            tip: '签到状态这次没读到；签到的执行者只有 Router（主轮 + 复检）。'
        };
    }
    if (config.enabled !== true) {
        return {
            text: 'Router 自动签到已关',
            tip: 'Router 的自动签到（主轮 + 复检）关着，只剩手动「立即签到」；去「每日签到」页可开。'
        };
    }
    const bootStart = makeup.value?.boot?.startTime || '—';
    const makeupStart = makeup.value?.startTime || '—';
    const bootEnd = makeup.value?.boot?.endTime || '23:30';
    return {
        text: `主轮 ${bootStart} 起 · 复检 ${makeupStart} 起`,
        tip: `签到的执行者只有 Router：\n`
            + `主轮每天 ${bootStart} 起排期，最晚排到 ${bootEnd}；复检在网关原窗口结束后 30 分钟起（${makeupStart} 起）捡漏。\n`
            + `网关原窗口 ${mainRoundText.value} 已停用，只作参考。`
    };
});

/**
 * 今日已签拆分：Router 签到 / 网关自动签到。
 *
 * 分账按签到记录自带的 source 字段真数，不再用「总数 − 另一轮进度」反推：
 * 反推在一轮进度跨天（进度文件只剩今天、昨天的活还在总数里）时会把 Router 干的活全记到网关头上。
 * - gatewayAuto：source = schedule / makeup，网关自己的定时主轮与补签轮（已由 Router 停用）；
 * - manualApi：走单号签到接口签上的，含 Router 主轮 / 复检 / 手动，也含人在网关界面手点
 *   （网关对这两者都写「手动签到」，库里分不开，所以不写成「Router 签到」而是「接口签到」）。
 *
 * 网关自动签为 0 时只写一个数，不显示「网关自动 0」这种废话。
 */
const checkinSplit = computed(() => {
    const data = checkin.value;
    if (!data) {
        return { text: '', tip: '' };
    }
    if (isAccess.value) {
        return {
            text: `插件签到 ${Number(data.today.ok) || 0}`,
            tip: '签到由 Magpie 插件按 provider 执行（plugin-checkin.json）；这里按 provider 计条数，不按账号数放大。'
        };
    }
    const totalOk = Number(data.today.ok) || 0;
    const gatewayAuto = Number(data.today.gatewayAuto) || 0;
    const manualApi = Math.max(0, Number(data.today.manualApi) || 0);
    const baseTip = `今日成功 ${totalOk} 号（同号只按最后一次计）。\n`
        + '接口签到 = 走网关单号签到接口签上的：Router 主轮 / 复检 / 手动，也含人在网关界面手点（网关对两者都记「手动签到」，库里分不开）。';
    if (gatewayAuto === 0) {
        return {
            text: `接口签到 ${manualApi}`,
            tip: baseTip + '\n今天网关的自动签到一条都没跑（已被 Router 停用）。'
        };
    }
    return {
        text: `接口签到 ${manualApi} · 网关自动 ${gatewayAuto}`,
        tip: baseTip
            + `\n网关自动 ${gatewayAuto} 号是网关自己定时签的（source = schedule / makeup），`
            + '只可能发生在 Router 停用它之前。'
    };
});

/**
 * 主数字：已签 N；网关签到中心读到应签数时带分母「N/M」，没读到（或为 0）只写 N。
 * 分母 = todayEligible（网关实时判定的今日应签号数），分子按签到记录去重 —— 口径不同源，不钳制。
 */
const heroSigned = computed(() => {
    if (!checkin.value) {
        return '—';
    }
    const ok = Number(checkin.value.today.ok) || 0;
    const eligible = checkinCenter.value ? Number(checkinCenter.value.todayEligible) || 0 : null;
    if (eligible === null || eligible <= 0) {
        // 签到中心没读到 / 还没加载出应签数：退回只写已签数，不显示「N/—」
        return String(ok);
    }
    return `${ok}/${eligible}`;
});

/** 能力位未声明的模型：网关遇到带工具的请求会直接跳过它们 */
const capabilityWarnings = computed(() => state.value.capabilityWarnings ?? []);

/** 提示文案里的前几条（最多 3 条，其余归入「等」） */
const capabilityWarningPreview = computed(() => {
    const items = capabilityWarnings.value;
    const head = items.slice(0, 3).map(item => `${item.provider}/${item.model}`).join('、');
    if (items.length > 3) {
        return `${head} 等`;
    }
    return head;
});

/** 自动补挂失败：缺口本会自动补齐，只有写网关失败才在这里亮出来 */
const rebindFailures = computed(() => state.value.rebindFailures ?? []);

/** 死成员：已从渠道模型清单消失或已被停用、正在倒计时的池成员 */
const poolDeadMembers = computed(() => state.value.poolDeadMembers ?? []);

/** 死因文案：目录里查无此模型 / 目录里有但已停用 */
function deadReasonText(item) {
    return item.reason === 'disabled' ? '已停用' : '目录无此模型';
}

/** 倒计时预览：渠道/模型 缺 1/2 次，最多 3 条其余归「等」 */
const poolDeadMembersPreview = computed(() => {
    const items = poolDeadMembers.value;
    const head = items.slice(0, 3).map(item => `${item.provider}/${item.model} ${deadReasonText(item)} ${item.count}/${item.threshold} 次`).join('、');
    if (items.length > 3) {
        return `${head} 等`;
    }
    return head;
});

const RING_RADIUS = 52;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * 环形图分段：可用（绿）/ 受限（琥珀）/ 异常（红）/ 停用（灰）。
 * 口径与渠道卡进度条一致：停用是自己关掉的号，不算异常。
 */
const donutSegments = computed(() => {
    const s = summary.value;
    const total = Math.max(s.accounts, 1);
    const raw = [
        { key: 'ok', value: s.ok, color: '#22c55e' },
        { key: 'limited', value: s.limited, color: '#f59e0b' },
        { key: 'risk', value: s.relogin + s.expired, color: '#ef4444' },
        { key: 'disabled', value: s.disabled, color: '#cbd5e1' }
    ];
    let offset = 0;
    return raw.map(segment => {
        const length = (segment.value / total) * RING_CIRCUMFERENCE;
        const item = {
            ...segment,
            dashArray: `${length} ${RING_CIRCUMFERENCE - length}`,
            dashOffset: -offset
        };
        offset += length;
        return item;
    });
});

/** 可用率：一个号都没有时返回 null（页面写「—」），不拿 0% 冒充 */
const availableRate = computed(() => {
    const s = summary.value;
    if (!s.accounts) {
        return null;
    }
    return Math.round((s.ok / s.accounts) * 100);
});

function barSegments(counts) {
    const total = Math.max(counts.total, 1);
    const raw = [
        { key: 'ok', value: counts.ok, color: '#22c55e' },
        { key: 'limited', value: counts.limited, color: '#f59e0b' },
        { key: 'risk', value: counts.relogin + counts.expired, color: '#ef4444' },
        { key: 'disabled', value: counts.disabled, color: '#cbd5e1' }
    ];
    return raw
        .filter(segment => segment.value > 0)
        .map(segment => ({
            ...segment,
            width: `${(segment.value / total) * 100}%`
        }));
}

/**
 * 榜单前 4 名合计占比：回答「榜外还剩多少」。
 * 没读到（为空）时不写，卡头留空，不拿 0% 冒充。
 */
function topShareOf(list) {
    const rows = Array.isArray(list) ? list.slice(0, 4) : [];
    if (rows.length === 0) {
        return '';
    }
    const share = rows.reduce((total, item) => total + (Number(item.share) || 0), 0);
    return `前 ${rows.length} 占 ${share.toFixed(1)}%`;
}

/**
 * 实时处理中数按渠道索引：真渠道 id → /api/router/status 里的渠道状态。
 * status 的行键是族键（同族共享一把状态），每行带 members：把族键行摊回成员渠道，
 * 插件条目卡片（raccoon-plugin）才能查到同族主渠道的活跃号与处理中；读不到时是空表。
 */
const liveByChannel = computed(() => {
    const map = new Map();
    for (const channel of live.value?.channels ?? []) {
        const members = Array.isArray(channel.members) && channel.members.length > 0
            ? channel.members
            : [channel.provider];
        for (const id of members) {
            map.set(id, channel);
            // 总览渠道卡用的是 state.channels（Agent2API 账号清单）的裸渠道 id；
            // 只有 agent2api:: 开头的成员才补一份裸键索引 —— 其它接入（zcode2api:: / workbuddy:: 等）
            // 也有同名渠道，剥前缀会互相覆盖，把别家的处理中数与活跃号贴到 Agent2API 渠道卡上
            const key = String(id);
            if (key.startsWith('agent2api::')) {
                map.set(key.slice('agent2api::'.length), channel);
            }
        }
    }
    return map;
});

/**
 * 渠道卡处理中数标记：count = 该渠道此刻正在处理的请求数（0 表示没在出力）。
 * 口径取 /api/router/status 的 channels[].inFlight，按总览 30 秒节奏采样 ——
 * 短请求可能没赶上，请求结束后最多再亮一轮；悬停里把这一点写明，不让人当成逐秒准。
 */
function busyOf(provider) {
    const item = liveByChannel.value.get(provider);
    const count = Number(item?.inFlight) || 0;
    if (count <= 0) {
        return { on: false, count: 0, title: '' };
    }
    const account = item.activeAccountName ? maskAccountName(item.activeAccountName) : '';
    const accountText = account ? `当前活跃号 ${account}` : '当前没有活跃号';
    return {
        on: true,
        count,
        title: `正在处理 ${count} 个请求 · ${accountText}。`
            + '进行中的数量按总览 30 秒刷新采样，短请求可能没赶上；请求结束后最多再亮一轮。'
    };
}

/**
 * 渠道卡片数据：渠道本体 + 右上角余额读数。
 * - 绝对值型：按多数单位合计写数值（单位不一时其余单位记 skippedUnits，收进悬停）；
 * - 百分比型：N 个号的剩余比例加起来 ÷ N，写平均值；
 * - 没有读数：写「—」。
 * 口径与账号与余额分组带共用（usageReadings.balanceAggregateView）。
 */
const channelCards = computed(() => state.value.channels.map(channel => {
    const balance = channel.balance;
    const view = balanceAggregateView(balance);
    // 用量 / 签到中心按裸渠道 id 索引；接入层状态行带 channelId，Agent2API 状态行没有
    const providerKey = channel.channelId || channel.id;
    if (balance && balance.mode === 'additive') {
        return {
            ...channel,
            calls: callsOf(providerKey),
            total: totalCallsOf(providerKey),
            totalTokens: totalTokensOf(providerKey),
            checkin: checkinOf(providerKey),
            refresh: refreshOf(channel),
            busy: busyOf(channel.id),
            balanceTotal: {
                text: view.value,
                muted: view.muted,
                // 卡片上不写单位，单位放进悬停说明
                title: view.unit ? `${view.title} · 单位 ${view.unit}` : view.title
            }
        };
    }
    if (balance && balance.mode === 'ratio') {
        const average = balance.percentAvg;
        const hasAverage = typeof average === 'number' && Number.isFinite(average);
        return {
            ...channel,
            calls: callsOf(providerKey),
            total: totalCallsOf(providerKey),
            totalTokens: totalTokensOf(providerKey),
            checkin: checkinOf(providerKey),
            refresh: refreshOf(channel),
            busy: busyOf(channel.id),
            balanceTotal: {
                text: hasAverage ? `${fmtAmount(average)}%` : '—',
                muted: !hasAverage,
                title: hasAverage
                    ? `剩余比例平均 ${fmtAmount(average)}%（${balance.percentCount} 个账号的百分比加起来 ÷ ${balance.percentCount}）`
                    : '没有可用的百分比读数'
            }
        };
    }
    return {
        ...channel,
        calls: callsOf(providerKey),
        total: totalCallsOf(providerKey),
        totalTokens: totalTokensOf(providerKey),
        checkin: checkinOf(providerKey),
        // 续期标记与余额读数无关：没有余额读数的渠道同样可能有「到期要人工重登」的号
        refresh: refreshOf(channel),
        busy: busyOf(channel.id),
        balanceTotal: { text: '—', muted: true, title: view.title }
    };
}));

/** 报表卡：网关 request_daily 的累计（提供商 / 账号 / 模型，照客户端「报表」页口径） */
const report = computed(() => brief.value?.report ?? null);

/** 账期副题：全部有账以来 + 起始日 + 有账天数 */
const reportSub = computed(() => {
    const data = report.value;
    if (!data || !data.since) {
        return '全部有账以来';
    }
    return `全部 · ${data.since.slice(5)} 起 · ${data.days} 天`;
});

/** 账期合计：提供商卡头右侧一行（三张榜单同账期，总量只写一次） */
const reportTotalText = computed(() => {
    const data = report.value;
    if (!data) {
        return '';
    }
    return `合计 ${fmtAmount(data.totalTokens)} tok · ${fmtInt(data.totalRequests)} 次`;
});

/** Top 账号卡头：前 4 名覆盖的 token 占比 */
const accountTopShare = computed(() => topShareOf(report.value?.accounts));

/** 模型用量卡头：前 4 名覆盖的 token 占比 */
const modelTopShare = computed(() => topShareOf(report.value?.models));

/** 元 → 两位小数 + 千分位；没读到写「—」 */
function fmtCny(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return '—';
    }
    return number.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 占比条宽度：以卡面第一名为满格，其余线性折算 */
function shareBar(share, max) {
    const value = Number(share) || 0;
    const base = Number(max) || 0;
    if (base <= 0 || value <= 0) {
        return '0%';
    }
    return `${((value / base) * 100).toFixed(2)}%`;
}

/** Top 提供商：前 4 行，名称用渠道显示名，meta 是调用次数 */
const providerRows = computed(() => {
    const list = report.value?.providers ?? [];
    const max = Math.max(0, ...list.map(item => Number(item.share) || 0));
    return list.slice(0, 4).map(item => {
        const label = providerLabels.value.get(item.provider) || item.provider;
        return {
            key: item.provider,
            label,
            meta: `${fmtInt(item.requests)} 次`,
            value: `${fmtAmount(item.tokens)} tok`,
            pct: `${item.share}%`,
            bar: shareBar(item.share, max),
            tip: `${label}：token ${fmtInt(item.tokens)} · 调用 ${fmtInt(item.requests)} 次 · ≈¥${fmtCny(item.costCny)}`
        };
    });
});

/** Top 账号：前 4 行，副题是所属渠道（账号名与悬停文案都走脱敏） */
const accountRows = computed(() => {
    const list = report.value?.accounts ?? [];
    const max = Math.max(0, ...list.map(item => Number(item.share) || 0));
    return list.slice(0, 4).map(item => {
        // 老账行可能没带 provider，这时只显示账号名，不硬编渠道
        const provider = item.provider
            ? (providerLabels.value.get(item.provider) || item.provider)
            : '';
        const label = maskAccountName(item.accountName || '未命名账号');
        return {
            key: item.accountId,
            label,
            meta: provider,
            value: `${fmtAmount(item.tokens)} tok`,
            pct: `${item.share}%`,
            bar: shareBar(item.share, max),
            tip: `${label}${provider ? `（${provider}）` : ''}：token ${fmtInt(item.tokens)} · 调用 ${fmtInt(item.requests)} 次 · ≈¥${fmtCny(item.costCny)}`
        };
    });
});

/** 模型用量：前 4 行，按家族归并后的官方名（名字长，卡面不挂次数，悬停看） */
const modelRows = computed(() => {
    const list = report.value?.models ?? [];
    const max = Math.max(0, ...list.map(item => Number(item.share) || 0));
    return list.slice(0, 4).map(item => ({
        key: item.model,
        label: item.model,
        value: `${fmtAmount(item.tokens)} tok`,
        pct: `${item.share}%`,
        bar: shareBar(item.share, max),
        tip: `${item.model}：token ${fmtInt(item.tokens)} · 调用 ${fmtInt(item.requests)} 次 · ≈¥${fmtCny(item.costCny)}`
            + (Array.isArray(item.aliases) && item.aliases.length ? `\n并入上游名：${item.aliases.join('、')}` : '')
    }));
});

/** 报表整卡悬停：总量 + 前 5 名逐条（卡面 4 行，悬停补第 5 名、合计与口径） */
function reportTipOf(kind) {
    const data = report.value;
    if (!data) {
        return '报表没读到（网关 request_daily 不可用），显示「—」不是 0。';
    }
    const lines = (data[kind] ?? []).map((item, index) => {
        let name = '';
        if (kind === 'providers') {
            name = providerLabels.value.get(item.provider) || item.provider;
        } else if (kind === 'accounts') {
            const provider = item.provider
                ? (providerLabels.value.get(item.provider) || item.provider)
                : '';
            const account = maskAccountName(item.accountName || '未命名账号');
            name = provider ? `${account}（${provider}）` : account;
        } else {
            name = item.model;
        }
        return `${index + 1}. ${name} · ${fmtInt(item.tokens)} tok · ≈¥${fmtCny(item.costCny)}（${item.share}%）`;
    });
    return `全部有账以来（${data.since} 起 · ${data.days} 天）：token ${fmtInt(data.totalTokens)} · 调用 ${fmtInt(data.totalRequests)} 次 · ≈¥${fmtCny(data.totalCostCny)}\n`
        + lines.join('\n')
        + (kind === 'providers' ? '\n同上游历史渠道 id 已归并（主条目删了只剩插件条目时，旧账并到当前渠道）' : '');
}

const providerTip = computed(() => reportTipOf('providers'));
const accountTip = computed(() => reportTipOf('accounts'));
const modelUsageTip = computed(() => reportTipOf('models'));

/** 最近变化：一行横条最多挂 3 条，完整清单在悬停里 */
const changePreview = computed(() => (state.value.recentChanges ?? []).slice(0, 3));
const changeTitle = computed(() => (state.value.recentChanges ?? [])
    .map(item => `${fmtClock(item.ts)} ${item.text}`)
    .join('\n'));
</script>

<template>
    <div class="account-page overview-fit">
        <section class="acct-panel">
            <div class="acct-toolbar ov-toolbar">
                <span class="acct-toolbar-note">{{ isAccess ? `${accessLabel} 账号健康度、今日签到与消耗、渠道分布（只读）` : '账号健康度、今日签到与消耗、渠道分布' }}</span>
                <span class="refresh-note">每 30 秒自动刷新 · 更新于 {{ fmtClock(updatedAt) }}</span>
                <div class="acct-toolbar-actions">
                    <button class="btn small" :disabled="loading" title="重读 router 本地快照，不访问网关" @click="load(false)">刷新</button>
                    <button class="btn small primary" :disabled="loading" :title="isAccess ? `立即让接入层同步一次 ${accessLabel} 账号 / 模型 / 额度，再重读页面` : '立即回 Agent2API 网关重拉账号 / 模型 / 渠道，再重读页面'" @click="load(true)">同步</button>
                </div>
            </div>
            <div v-if="errorText" class="banner error acct-banner">{{ errorText }}</div>
            <div v-if="briefError" class="banner error acct-banner">{{ briefError }}</div>
            <div v-if="capabilityWarnings.length > 0" class="plan-notice danger">
                有 {{ capabilityWarnings.length }} 个模型没声明工具调用能力（{{ capabilityWarningPreview }}），
                带工具的请求会被网关直接跳过。去「模型清单明细」对应渠道里补上工具调用能力就能恢复。
            </div>
            <div v-if="rebindFailures.length > 0" class="plan-notice danger">
                自动补挂失败（{{ rebindFailures.map(item => `${item.provider}/${item.model}：${item.error}`).join('；') }}），
                每轮账号同步会自动重试；持续失败去「能力档位」把该模型移出再重新添加。
            </div>
            <div v-if="poolDeadMembers.length > 0" class="plan-notice danger">
                有 {{ poolDeadMembers.length }} 个池成员已从渠道模型清单消失或已被停用（{{ poolDeadMembersPreview }}），
                连续缺席到阈值会自动移出并清掉它的单号通道；已停用的把模型重新启用、查无的在「能力档位」重新加回，即取消倒计时。
            </div>

            <div class="ov-body">
                <div class="hero-grid">
                    <div class="hero-card">
                        <div class="hero-top">
                            <div class="donut-wrap">
                                <svg class="donut" viewBox="0 0 120 120">
                                    <circle
                                        class="donut-track"
                                        cx="60"
                                        cy="60"
                                        :r="RING_RADIUS"
                                    />
                                    <circle
                                        v-for="segment in donutSegments"
                                        :key="segment.key"
                                        class="donut-seg"
                                        cx="60"
                                        cy="60"
                                        :r="RING_RADIUS"
                                        :stroke="segment.color"
                                        :stroke-dasharray="segment.dashArray"
                                        :stroke-dashoffset="segment.dashOffset"
                                    />
                                </svg>
                                <div class="donut-center">
                                    <div class="donut-value">{{ availableRate === null ? '—' : availableRate }}<span v-if="availableRate !== null">%</span></div>
                                    <div class="donut-label">可用率</div>
                                </div>
                            </div>
                            <div class="hero-info">
                                <div class="hero-title">账号健康度</div>
                                <div class="hero-sub">{{ summary.ok }} / {{ summary.accounts }} 个账号可用</div>
                                <div class="hero-facts">
                                    <span class="hero-fact" title="无暂停、无重登、未到期">
                                        <i class="fact-dot ok"></i>
                                        <em>可用</em>
                                        <b>{{ summary.ok }}</b>
                                    </span>
                                    <span class="hero-fact" title="余额不足或正在暂停">
                                        <i class="fact-dot warn"></i>
                                        <em>受限</em>
                                        <b>{{ summary.limited }}</b>
                                    </span>
                                    <span
                                        class="hero-fact"
                                        :title="`需要处理：重登 ${summary.relogin} · 凭证到期 ${summary.expired}`"
                                    >
                                        <i class="fact-dot danger"></i>
                                        <em>异常</em>
                                        <b>{{ summary.relogin + summary.expired }}</b>
                                    </span>
                                    <span
                                        class="hero-fact"
                                        :title="`你自己停用的号，不参与转发 · 共 ${summary.accounts} 号：启用 ${summary.enabledState} · 禁用 ${summary.disabledState}`"
                                    >
                                        <i class="fact-dot muted"></i>
                                        <em>停用</em>
                                        <b>{{ summary.disabled }}</b>
                                    </span>
                                </div>
                            </div>
                        </div>
                        <div class="hero-bottom">
                            <div class="hero-attn" :title="attentionTip">
                                <div class="hero-attn-title">待处理账号</div>
                                <div v-if="attention.rows.length > 0" class="hero-attn-list">
                                    <div v-for="row in attention.rows" :key="row.key" class="hero-attn-row" :class="`is-${row.tone}`" :title="row.tip">
                                        <span class="hero-attn-who">{{ row.provider }} {{ row.name }}</span>
                                        <span class="hero-attn-reason">{{ row.reason }}</span>
                                    </div>
                                    <div v-if="attention.rest > 0" class="hero-attn-more">还有 {{ attention.rest }} 个</div>
                                </div>
                                <div v-else class="hero-attn-ok">全部正常</div>
                            </div>
                            <div class="hero-live" :title="liveTip">
                                <div class="hero-live-title">实时使用</div>
                                <div class="hero-live-main">
                                    <b>{{ liveSummary.ready ? liveSummary.inFlight : '—' }}<i>处理中</i></b>
                                    <span class="hero-live-nums">
                                        <span>在用渠道 <b>{{ liveSummary.ready ? `${liveSummary.active}/${liveSummary.total}` : '—' }}</b></span>
                                        <span>暂停中 <b>{{ liveSummary.ready ? liveSummary.cooling : '—' }}</b></span>
                                        <span>排队 <b>{{ liveSummary.ready ? liveSummary.queue : '—' }}</b></span>
                                    </span>
                                </div>
                                <div class="hero-live-chips">
                                    <span v-for="item in liveSummary.busy" :key="item.provider" class="hero-live-chip">
                                        {{ item.label }}<b>{{ item.count }}</b>
                                    </span>
                                    <span v-if="liveSummary.ready && liveSummary.busyMore > 0" class="hero-live-muted">+{{ liveSummary.busyMore }}</span>
                                    <span v-if="liveSummary.ready && liveSummary.busy.length === 0" class="hero-live-muted">此刻没有正在处理的请求</span>
                                    <span v-if="!liveSummary.ready" class="hero-live-muted">实时状态没读到</span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div class="today-card" :title="claimTip">
                        <div class="today-head">
                            <span class="today-name">今日签到</span>
                            <span class="today-sub" :title="checkinSchedule.tip">{{ checkinSchedule.text }}</span>
                        </div>
                        <div class="today-hero">
                            <b v-if="checkin">{{ heroSigned }}<i>号已签</i></b>
                            <b v-else class="is-na">—</b>
                            <em v-if="checkin" :title="checkinSplit.tip">{{ checkinSplit.text }}</em>
                            <em v-else>网关库没读到</em>
                        </div>
                        <div class="today-chips">
                            <span
                                v-for="chip in claimChips"
                                :key="chip.provider"
                                class="today-chip"
                                :title="chip.title"
                            >
                                {{ chip.label }}<b>{{ chip.text }}</b>
                            </span>
                            <span v-if="checkin && claimChips.length === 0" class="today-muted">
                                回执未带额度，只计号数
                            </span>
                        </div>
                        <div class="today-foot">
                            <template v-if="checkin">
                                <span v-if="checkin.today.pending">待确认 {{ checkin.today.pending }}</span>
                                <span v-if="checkin.today.failed">失败 {{ checkin.today.failed }}</span>
                                <span v-if="!checkin.today.pending && !checkin.today.failed">今日无待处理</span>
                            </template>
                            <span class="today-note">额度取自回执原文 · 各单位不同</span>
                        </div>
                    </div>

                    <LedgerCard
                        :ledger="brief?.ledger?.data ?? null"
                        :fallback-today="usage?.today ?? null"
                        :stale="brief?.ledger?.stale === true"
                        :error="brief?.ledger?.ok === false ? brief.ledger.error : ''"
                    />
                </div>

                <div class="overview-stats">
                    <ReportListCard
                        title="Top 提供商"
                        :sub="reportSub"
                        :extra="reportTotalText"
                        tone="indigo"
                        :rows="providerRows"
                        :tip="providerTip"
                        empty-text="报表没读到"
                    />

                    <ReportListCard
                        title="Top 账号"
                        :sub="reportSub"
                        :extra="accountTopShare"
                        tone="teal"
                        :rows="accountRows"
                        :tip="accountTip"
                        empty-text="报表没读到"
                    />

                    <ReportListCard
                        title="模型用量"
                        :sub="reportSub"
                        :extra="modelTopShare"
                        tone="violet"
                        :rows="modelRows"
                        :tip="modelUsageTip"
                        empty-text="报表没读到"
                    />

                    <CacheRateCard :rates="brief?.cacheRates ?? null" />
                </div>

                <!-- 渠道概览标题行：右侧挂路由版本与网关版本两枚胶囊（数据来自外壳的同一次轮询） -->
                <div class="section-head">
                    <div class="section-title-wrap">
                        <span class="section-title">渠道概览</span>
                        <span class="section-sub">余额、今日与累计调用、账号状态</span>
                    </div>
                    <div class="section-versions">
                        <button
                            class="version-chip"
                            :class="`tone-${routeVersionChip.tone}`"
                            :title="routeVersionChip.title"
                            @click="openIterLog"
                        >
                            <i class="version-dot"></i>
                            <span>{{ routeVersionChip.text }}</span>
                        </button>
                        <a
                            v-if="gatewayVersionChip.href"
                            class="version-chip"
                            :class="`tone-${gatewayVersionChip.tone}`"
                            :href="gatewayVersionChip.href"
                            target="_blank"
                            rel="noopener noreferrer"
                            :title="gatewayVersionChip.title"
                        >
                            <i class="version-dot"></i>
                            <span>{{ gatewayVersionChip.text }}</span>
                        </a>
                        <span
                            v-else
                            class="version-chip"
                            :class="`tone-${gatewayVersionChip.tone}`"
                            :title="gatewayVersionChip.title"
                        >
                            <i class="version-dot"></i>
                            <span>{{ gatewayVersionChip.text }}</span>
                        </span>
                    </div>
                </div>
                <div class="channel-grid">
                    <div
                        v-for="channel in channelCards"
                        :key="channel.id"
                        class="channel-card"
                        :class="{ 'is-busy': channel.busy.on }"
                    >
                        <!-- 第一层：渠道名（处理中数贴在同一行） -->
                        <div class="channel-head">
                            <ProviderLogo :provider="channel.channelId || channel.id" :label="channel.label" :size="24" :radius="6" />
                            <div
                                class="channel-name"
                                :title="`${channel.channelId || channel.id} · ${channel.counts.total} 个账号`"
                            >{{ channel.label }}</div>
                            <span v-if="isCandidateProvider(channel.channelId || channel.id)" class="chip status warn" title="候选渠道：正常渠道繁忙时接第二梯队（正常能接时不参与）"><i class="chip-dot"></i>候选</span>
                            <span v-if="channel.busy.on" class="channel-busy" :title="channel.busy.title">进行中 {{ channel.busy.count }}</span>
                            <AccessChip :access-id="accessIdOfRow({ provider: channel.id })" />
                        </div>
                        <!-- 第二层：今日调用 -->
                        <div class="channel-calls" :title="channel.calls.title">{{ channel.calls.text }}</div>
                        <!-- 第三层：累计调用 + token -->
                        <div class="channel-calls is-total" :title="`${channel.total.title}；${channel.totalTokens.title}`">{{ channel.total.text }} · {{ channel.totalTokens.text }}</div>
                        <!-- 第四层：余额 + 账号状态（比例条只做状态分布的细线补充） -->
                        <div class="channel-foot">
                            <div class="channel-balance" :class="{ muted: channel.balanceTotal.muted }" :title="channel.balanceTotal.title">
                                <span>余额</span><b>{{ channel.balanceTotal.text }}</b>
                            </div>
                            <div class="channel-counts">
                                <span class="channel-stat is-ok" title="正常可路由的启用号">可用 {{ channel.counts.ok }}</span>
                                <span v-if="channel.counts.limited" class="channel-stat is-warn" title="冷却中 / 余额低于阈值 / 被网关标记受限的号">受限 {{ channel.counts.limited }}</span>
                                <span v-if="channel.counts.relogin" class="channel-stat is-warn" title="需要重新登录的号">重登 {{ channel.counts.relogin }}</span>
                                <span v-if="channel.counts.expired" class="channel-stat is-danger" title="凭证已过期、当前不可用的号">凭证到期 {{ channel.counts.expired }}</span>
                                <span v-if="channel.counts.disabled" class="channel-stat is-muted" title="已停用的号">停用 {{ channel.counts.disabled }}</span>
                                <span
                                    v-if="channel.refresh"
                                    class="channel-stat"
                                    :class="`is-${channel.refresh.tone}`"
                                    :title="channel.refresh.title"
                                >{{ channel.refresh.text }}</span>
                                <span
                                    class="checkin-badge"
                                    :class="`is-${channel.checkin.tone}`"
                                    :title="channel.checkin.title"
                                >{{ channel.checkin.text }}</span>
                            </div>
                            <!-- 账号状态分布细线：保留原比例条信息，只压成 3px 一条 -->
                            <div class="channel-bar">
                                <span
                                    v-for="segment in barSegments(channel.counts)"
                                    :key="segment.key"
                                    :style="{ width: segment.width, background: segment.color }"
                                ></span>
                            </div>
                        </div>
                    </div>
                </div>

                <div v-if="(state.recentChanges ?? []).length > 0" class="change-strip" :title="changeTitle">
                    <b>最近变化</b>
                    <span v-for="(item, index) in changePreview" :key="index" class="change-item">
                        <span class="change-time">{{ fmtClock(item.ts) }}</span>
                        {{ item.text }}
                    </span>
                </div>
            </div>
        </section>
    </div>
</template>

<style scoped>
/* ── 总览页视觉（只在本页生效）────────────────────────────
   层级：健康度 → 今日读数 → 榜单 → 渠道卡；统一白底卡片 + 细边框，
   不使用渐变与装饰性彩条，颜色只表达状态。 */

.ov-toolbar {
    padding: 10px 16px;
    background: var(--vr-surface-head);
}

/* 小按钮统一 28px 高（主操作沿用全局 .btn.primary 的品牌色实心） */
.ov-toolbar .btn.small {
    height: 28px;
    padding: 0 12px;
    display: inline-flex;
    align-items: center;
}

/* 内容区：自然流式排布，超高时在卡片内部滚动，不撑破外壳 */
.account-page.overview-fit .ov-body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px 16px 16px;
    overflow-x: hidden;
    overflow-y: auto;
}

/* ── 第一区：健康度 / 今日签到 / 消耗小账 ── */
.overview-fit .ov-body .hero-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.9fr) minmax(0, 1fr) minmax(0, 1fr);
    gap: 10px;
    align-items: stretch;
    flex-shrink: 0;
}

.overview-fit .ov-body .hero-card,
.overview-fit .ov-body .today-card {
    min-width: 0;
    /* 全局 .today-card 带 overflow:hidden，窄屏会把签到 chip 裁掉；这里放开 */
    overflow: visible;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
    padding: 12px 14px;
    /* 第一排是主卡：浅色渐变面 + 顶部内高光 + 两层阴影，比第二排更「浮」 */
    background:
        radial-gradient(520px 180px at 0% -30%, rgba(79, 70, 229, 0.055) 0%, rgba(79, 70, 229, 0) 70%),
        var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-radius: 14px;
    box-shadow: var(--vr-card-shadow);
}

.hero-top {
    display: flex;
    align-items: center;
    gap: 16px;
    min-width: 0;
}

.overview-fit .ov-body .donut-wrap,
.overview-fit .ov-body .donut {
    width: 88px;
    height: 88px;
    flex-basis: 88px;
}

.overview-fit .ov-body .donut-value {
    font-size: 21px;
    letter-spacing: -0.5px;
    font-variant-numeric: tabular-nums;
}

.overview-fit .ov-body .donut-label {
    margin-top: 2px;
    font-size: 10px;
    letter-spacing: 0.4px;
    color: var(--muted);
}

.overview-fit .ov-body .hero-title {
    font-size: 13px;
    font-weight: 600;
}

.overview-fit .ov-body .hero-sub {
    margin-top: 2px;
    font-size: 11.5px;
    color: var(--muted);
}

.overview-fit .ov-body .hero-facts {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px 6px;
    margin-top: 6px;
}

/* 四类细分读数改成软底小格：数字 − 语义点 − 标签一眼扫全，白卡上不再是一串散字 */
.overview-fit .ov-body .hero-fact {
    padding: 2px 8px;
    border: 1px solid #e8edf6;
    border-radius: 8px;
    background: linear-gradient(180deg, #fbfcff 0%, #f6f9fe 100%);
}

.overview-fit .ov-body .hero-fact em {
    font-size: 10.5px;
}

.overview-fit .ov-body .hero-fact b {
    font-size: 14px;
    letter-spacing: -0.2px;
}

/* 数字跟语义点同色：可用绿 / 受限琥珀 / 异常红 / 停用灰 */
.overview-fit .ov-body .hero-fact .fact-dot.ok ~ b {
    color: #047857;
}

.overview-fit .ov-body .hero-fact .fact-dot.warn ~ b {
    color: #b45309;
}

.overview-fit .ov-body .hero-fact .fact-dot.danger ~ b {
    color: #b91c1c;
}

.overview-fit .ov-body .hero-fact .fact-dot.muted ~ b {
    color: var(--faint);
}

.hero-bottom {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr);
    gap: 12px;
    padding-top: 8px;
    border-top: 1px solid var(--line);
    min-width: 0;
}

.overview-fit .ov-body .hero-attn {
    display: flex;
    width: auto;
    border-left: 0;
    padding-left: 0;
    align-self: auto;
    justify-content: flex-start;
    gap: 4px;
    min-width: 0;
}

.overview-fit .ov-body .hero-live {
    min-width: 0;
    border-left: 1px dashed var(--line);
    padding-left: 12px;
    justify-content: flex-start;
    gap: 4px;
}

.hero-attn-title,
.hero-live-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--text-soft);
}

.overview-fit .ov-body .hero-attn-row {
    font-size: 10.5px;
}

.overview-fit .ov-body .hero-live-main > b {
    font-size: 18px;
    letter-spacing: -0.3px;
}

.overview-fit .ov-body .hero-live-nums {
    font-size: 10px;
}

/* 忙碌渠道胶囊：品牌软底 + 细边，数量加粗；读不到时走中性灰（不冒充 0） */
.overview-fit .ov-body .hero-live-chip {
    background: linear-gradient(180deg, #f4f6ff 0%, #eaeefe 100%);
    border: 1px solid #dfe5fb;
    color: #4338ca;
    font-size: 10px;
    border-radius: 999px;
}

.overview-fit .ov-body .hero-live-chip b {
    color: #3730a3;
}

/* 今日签到卡 */
.overview-fit .ov-body .today-name {
    font-size: 13px;
}

.overview-fit .ov-body .today-sub {
    font-size: 11.5px;
}

.overview-fit .ov-body .today-hero b {
    font-size: 26px;
    letter-spacing: -0.6px;
    color: var(--text);
}

.overview-fit .ov-body .today-hero b.is-na {
    color: var(--faint);
}

.overview-fit .ov-body .today-hero em {
    font-size: 11px;
}

/* 领取额度 chip：软底细边，数量加粗；与实时块品牌胶囊同一套语言 */
.overview-fit .ov-body .today-chip {
    background: linear-gradient(180deg, #fbfcff 0%, #f4f7fd 100%);
    border: 1px solid var(--line);
    color: var(--text-soft);
    font-size: 10.5px;
    border-radius: 999px;
}

.overview-fit .ov-body .today-chip b {
    color: #15803d;
}

.overview-fit .ov-body .today-foot {
    font-size: 10.5px;
}

/* 消耗小账：与第一排同高的渐变面 + 品牌左侧色条（组件自带的 3px 强调边，不被压成 1px） */
.overview-fit .ov-body .hero-grid :deep(.ledger-card) {
    background: var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-left: 3px solid #c7cdf7;
    border-radius: 14px;
    box-shadow: var(--vr-card-shadow);
    padding: 12px 14px;
}

.overview-fit .ov-body .hero-grid :deep(.ledger-name) {
    font-size: 13px;
}

/* ── 第二区：三张榜单 + 缓存命中率 ── */
.overview-fit .ov-body .overview-stats {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    flex-shrink: 0;
}

/* 第二排榜单：白面渐变 + 12px 圆角 + 两层阴影，比第一排主卡更「贴地」 */
.overview-fit .ov-body .overview-stats :deep(.report-card),
.overview-fit .ov-body .overview-stats :deep(.cache-card) {
    background: var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-left: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    box-shadow: var(--vr-card-shadow);
}

.overview-fit .ov-body .overview-stats :deep(.report-name),
.overview-fit .ov-body .overview-stats :deep(.cache-name) {
    font-size: 13px;
    font-weight: 600;
}

@media (min-width: 1680px) {
    .overview-fit .ov-body .overview-stats {
        grid-template-columns: repeat(4, minmax(0, 1fr));
    }
}

/* ── 第三区：渠道概览 ── */
.section-title-wrap {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
}

.overview-fit .ov-body .section-title {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
}

/* 分区标题前一枚品牌渐变竖条：一眼分出「第一区 / 第二区 / 渠道区」的层级 */
.overview-fit .ov-body .section-title::before {
    content: '';
    display: inline-block;
    width: 3px;
    height: 12px;
    margin-right: 7px;
    border-radius: 2px;
    vertical-align: -1px;
    background: var(--vr-brand-grad);
}

.section-sub {
    font-size: 12px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.overview-fit .ov-body .version-chip {
    padding: 3px 8px;
    font-size: 10.5px;
}

/* 路由版本胶囊的 plain 态：中性灰蓝（tone-plain 只在本页出现，样式不收进全局） */
.overview-fit .ov-body .version-chip.tone-plain {
    background: #f8fafc;
    border-color: #e2e8f0;
    color: #64748b;
}

/* 渠道卡网格：auto-fill minmax(205px) —— 1366 宽内容区约 870px 落 4 列，1920 宽约 1426px 落 6 列 */
.overview-fit .ov-body .channel-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(205px, 1fr));
    grid-auto-rows: auto;
    align-content: start;
    gap: 10px;
    flex: none;
    min-height: 0;
    overflow: visible;
}

.overview-fit .ov-body .channel-card {
    min-width: 0;
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
    gap: 4px;
    padding: 10px 12px;
    /* 可交互卡：白面渐变 + 12px 圆角 + 两层阴影；hover 上浮 1px 呼应全局 */
    background: var(--vr-surface-grad);
    border: 1px solid var(--vr-card-border);
    border-radius: var(--radius);
    box-shadow: var(--vr-card-shadow);
    transition: border-color 0.18s var(--vr-ease), box-shadow 0.18s var(--vr-ease), transform 0.18s var(--vr-ease);
}

.overview-fit .ov-body .channel-card:hover {
    transform: translateY(-1px);
    border-color: #d3dbf0;
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 2px 4px rgba(16, 24, 40, 0.05),
        0 18px 34px -24px rgba(30, 41, 89, 0.30);
}

/* 处理中渠道：品牌侧条 + 软靛底，印章徽标与呼吸光晕全局已有（本页禁了动画，只留底色语言） */
.overview-fit .ov-body .channel-card.is-busy {
    border-color: #c7d2fe;
    background: linear-gradient(160deg, #f4f6ff 0%, #fdfdff 62%);
    animation: none;
    box-shadow:
        inset 3px 0 0 #818cf8,
        0 1px 2px rgba(16, 24, 40, 0.05),
        0 14px 30px -24px rgba(79, 70, 229, 0.45);
}

.overview-fit .ov-body .channel-head {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 6px;
    min-width: 0;
}

.overview-fit .ov-body .channel-name {
    flex: 1;
    min-width: 0;
    font-size: 13px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.channel-busy {
    flex: none;
    padding: 0 6px;
    border: 1px solid #c7d2fe;
    border-radius: 999px;
    background: linear-gradient(180deg, #eef2ff 0%, #e4e9ff 100%);
    color: #4338ca;
    font-size: 9.5px;
    font-weight: 600;
    line-height: 16px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.overview-fit .ov-body .channel-calls {
    margin-top: 0;
    font-size: 11.5px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.overview-fit .ov-body .channel-calls.is-total {
    margin-left: 0;
    font-size: 11px;
    color: var(--faint);
}

.channel-foot {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 2px;
    padding-top: 6px;
    border-top: 1px solid var(--line);
    min-width: 0;
}

.channel-balance {
    display: flex;
    align-items: baseline;
    gap: 4px;
    min-width: 0;
}

.channel-balance span {
    flex: none;
    font-size: 10.5px;
    color: var(--muted);
}

.channel-balance b {
    font-size: 15px;
    font-weight: 700;
    letter-spacing: -0.3px;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.channel-balance.muted b {
    color: var(--faint);
    font-weight: 500;
}

.overview-fit .ov-body .channel-counts {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    min-width: 0;
}

/* 账号状态：软底细边胶囊，颜色只表语义（文字本身也带状态词，不靠色） */
.overview-fit .ov-body .channel-stat {
    padding: 0 6px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: linear-gradient(180deg, #fafcff 0%, #f4f7fc 100%);
    font-size: 10px;
    line-height: 16px;
    white-space: nowrap;
    color: var(--muted);
}

/* 状态用文字 + 语义色，不再用中点分隔符堆一串 */
.overview-fit .ov-body .channel-stat + .channel-stat::before {
    content: none;
}

.overview-fit .ov-body .channel-stat.is-ok {
    color: #047857;
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f4fdf8 0%, #eafaf1 100%);
}

.overview-fit .ov-body .channel-stat.is-warn {
    color: #b45309;
    border-color: #f5ddb0;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
}

.overview-fit .ov-body .channel-stat.is-danger {
    color: #b91c1c;
    border-color: #f6c9c9;
    background: linear-gradient(180deg, #fff6f6 0%, #ffeded 100%);
}

.overview-fit .ov-body .channel-stat.is-muted {
    color: var(--faint);
    background: linear-gradient(180deg, #f8fafc 0%, #f1f4f9 100%);
}

.overview-fit .ov-body .checkin-badge {
    margin-left: auto;
    padding: 0 6px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: linear-gradient(180deg, #fafcff 0%, #f4f7fc 100%);
    font-size: 10px;
    line-height: 16px;
    color: var(--faint);
}

.overview-fit .ov-body .checkin-badge.is-ok {
    color: #047857;
    border-color: #c6ead8;
    background: linear-gradient(180deg, #f4fdf8 0%, #eafaf1 100%);
}

.overview-fit .ov-body .checkin-badge.is-warn {
    color: #b45309;
    border-color: #f5ddb0;
    background: linear-gradient(180deg, #fffcf0 0%, #fff6e0 100%);
}

/* 状态分布细线：3px，只作状态比例的细补充，不做装饰 */
.overview-fit .ov-body .channel-bar {
    display: flex;
    height: 3px;
    margin: 2px 0 0;
    border-radius: 999px;
    overflow: hidden;
    background: var(--surface-2);
}

.overview-fit .change-strip {
    flex-shrink: 0;
    color: var(--muted);
}

.overview-fit .change-strip b {
    color: var(--text-soft);
}

/* 系统「减少动态效果」：渠道卡不位移，只保留静态描边 */
@media (prefers-reduced-motion: reduce) {
    .overview-fit .ov-body .channel-card,
    .overview-fit .ov-body .channel-card:hover {
        transition: none;
        transform: none;
    }
}

/* 窄屏兜底：三卡换两行，渠道卡自然换列，不做横向滚动 */
@media (max-width: 1500px) {
    /* 全局样式在 ≤1500 会隐藏「待处理账号」列；这里保留（信息不丢），改成竖排 */
    .overview-fit .ov-body .hero-attn {
        display: flex;
    }

    /* 健康度卡内的「待处理 / 实时」两栏在窄卡里竖排，信息不丢、不互相挤压 */
    .hero-bottom {
        grid-template-columns: minmax(0, 1fr);
        gap: 8px;
    }

    .overview-fit .ov-body .hero-live {
        border-left: 0;
        padding-left: 0;
        padding-top: 6px;
        border-top: 1px dashed var(--line);
    }
}

@media (max-width: 1180px) {
    .overview-fit .ov-body .hero-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .overview-fit .ov-body .hero-card {
        grid-column: 1 / -1;
    }
}

@media (max-width: 1100px) {
    .overview-fit .ov-body .hero-grid {
        grid-template-columns: minmax(0, 1fr);
    }
}

@media (max-width: 860px) {
    .overview-fit .ov-body .hero-grid,
    .overview-fit .ov-body .overview-stats {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
