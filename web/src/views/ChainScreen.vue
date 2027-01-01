<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import {
    fetchAvailability,
    fetchConfig,
    fetchMonitor,
    fetchRequests,
    fetchSessionSwitches,
    fetchStatus
} from '../api.js';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fmtClock, fmtDuration, fmtFullTime, fmtInt, fmtTokensZh, accountShort } from '../format.js';
import { maskAccount } from '../mask.js';
import { bareProvider, fmtMs, isOkRow, shortSession, statusTextOf, statusToneOf } from '../components/ro/roFormat.js';
import { ensureChannelMeta, providerLabel, familyLabelOf } from '../composables/useChannelMeta.js';
import { describeReason } from '../../../shared/switchReasons.js';
import { resolveModelGroup } from '../../../shared/modelMeta.js';

/**
 * 链路大屏（`/chain-screen.html`）—— 只放两块的一屏：实时链路 + 可用渠道。
 *
 * 定位：与 `/screen.html` 并列的独立入口，不加载 App.vue、不进菜单；
 * 管理台顶栏「链路屏」按钮或直接访问地址打开。
 *
 * 版面：顶带（时钟 / 实时状态 / 更新于 / 今日换号 / 换号锁 / 会话锁）+ 左宽右窄两栏。
 * - 左栏「实时链路」：按会话（无 sessionId 按 requestId）聚合最近请求，第一列显示会话标题
 *   （ZCode 钩子经本机日报管家同步到 Router 内存的标题，没有标题回退 sessionId 短码，
 *   最多两行、超长才出省略号），展示请求数、Token、模型家族、渠道、最近档位（含档位名）
 *   与实际上下文 / 输出大小、今日换号次数与会话锁；点击任意链路在右侧抽屉展开该链路当日全部换号明细；
 * - 右栏「可用渠道」：与选路同一套门卫的实时探测结果（可用 / 候选 / 备选 / 不可用 + 原因），
 *   每行另挂换号锁 / 会话锁徽标（读 status 快照，按族键 join）；
 *   底部梯队简报常驻展示候选 / 备选 / 不可用计数与淘汰原因，不用滚动翻找。
 *
 * 取数节奏：实时链路与可用渠道 5 秒；今日换号次数与锁读数 15 秒（monitor 缓存 30 秒）；
 * 抽屉打开时随每轮刷新同步重拉该链路换号明细。接口失败保留上一次读数，顶带挂红条，不把失败画成 0。
 * 锁倒计时按每秒 clock 自走，不等轮询。
 *
 * 口径红线：
 * - 没有数据写「—」，不拿 0 冒充；
 * - 账号一律 maskAccount(accountShort(...)) 脱敏，模板禁止直接插原始账号；
 * - 可用渠道读不到时 available 为 null，不写 0。
 */

// ── 读数 ────────────────────────────────────────────────────

const requests = ref([]);
/** 会话 id → 会话标题：随 /api/router/requests 返回，只读 Router 内存缓存（没标题的会话不在表里） */
const sessionTitles = ref({});
/** 会话标题同步状态：Router 内存缓存最近一次收到标题的时刻 / 条数（大屏显示「已连接 / 未连接」） */
const sessionTitleStatus = ref(null);
const availability = ref(null);
const monitor = ref(null);
/** 档位 id → 中文名（如 t1 → 小请求）：读路由配置 tiers，读不到时卡片只显示档位 id */
const tierLabels = ref({});
const updatedAt = ref(0);
const error = ref('');
/** 大时钟：每秒一跳，与数据刷新无关 */
const clock = ref(Date.now());
/** status 接口的渠道运行时快照（换号锁 / 会话锁读数挂在这里）；读不到保留上次读数 */
const statusChannels = ref([]);
/** 会话锁绑定明细（status.sessionBindings，sessionId 已打码） */
const sessionBindings = ref([]);
/** status 至少成功读到过一次：没读到时不把锁汇总画成 0 */
const statusLoaded = ref(false);
/** 右栏渠道列表 DOM：用于锁定位滚动与底部渐隐判断 */
const availListEl = ref(null);
/** 当前聚光的锁类型（'' 不聚光 / 'switch' 换号锁 / 'session' 会话锁），5 秒自动消退 */
const spotlightKind = ref('');

const FAST_MS = 5000;
const SLOW_MS = 15000;

let fastTimer = null;
let slowTimer = null;
let clockTimer = null;
let fastInFlight = false;
let slowInFlight = false;

/** 数值读取：非有限值回 fallback，0 也是合法读数 */
function numOf(value, fallback = 0) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return fallback;
    }
    return number;
}

/** 字符串读取：null / undefined 归空串，不把 "null" 拼进文案 */
function textOf(value) {
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

// ── 顶带时钟 ────────────────────────────────────────────────

const clockText = computed(() => {
    const date = new Date(clock.value);
    const pad = (value) => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
});

const dateText = computed(() => {
    const date = new Date(clock.value);
    const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${week[date.getDay()]}`;
});

const updatedText = computed(() => {
    if (updatedAt.value <= 0) {
        return '—';
    }
    return fmtClock(updatedAt.value);
});

const todaySwitchCount = computed(() => {
    const data = monitor.value;
    if (!data) {
        return null;
    }
    const switches = data.switches;
    if (!switches) {
        return null;
    }
    const count = Number(switches.count);
    if (!Number.isFinite(count)) {
        return null;
    }
    return count;
});

// ── 渠道名称 ────────────────────────────────────────────────

/** 渠道显示名：统一走共享渠道名表（自定义渠道显示网关配置的具体名字），认不到再退回裸 id */
function channelLabelOf(provider) {
    const text = textOf(provider);
    if (!text) {
        return '—';
    }
    const label = providerLabel(text, { withAccess: false });
    if (label && label !== '—') {
        return label;
    }
    const bare = bareProvider(text);
    if (bare) {
        return bare;
    }
    return text;
}

function tokenTextOf(tokens) {
    if (tokens > 0) {
        return fmtTokensZh(tokens);
    }
    return '—';
}

function switchCountTextOf(value) {
    if (value === null || value === undefined) {
        return '—';
    }
    return fmtInt(value);
}

function shortRequestId(id) {
    const text = textOf(id);
    if (!text) {
        return '—';
    }
    if (text.length > 12) {
        return `…${text.slice(-8)}`;
    }
    return text;
}

/** 模型版本展示名：与左栏组合芯片同一套美化口径（知识库 meta.version 优先），右栏不再裸奔小写 id */
function modelVersionLabelOf(model) {
    const text = textOf(model);
    if (!text) {
        return '—';
    }
    const resolved = resolveModelGroup('', text);
    if (resolved && resolved.meta && resolved.meta.version) {
        return resolved.meta.version;
    }
    return text;
}

/** 账号脱敏展示：严格 maskAccount(accountShort(...)) 口径，空账号写「—」不编造 */
function accountMaskTextOf(account) {
    const text = textOf(account);
    if (!text) {
        return '—';
    }
    return maskAccount(accountShort(text));
}

/** 距今时长短文案（按每秒 clock 自走）：5 秒内「刚刚」，其余按秒 / 分 / 小时收敛 */
function agoTextOf(ts) {
    const stamp = numOf(ts, 0);
    if (stamp <= 0) {
        return '—';
    }
    const diff = clock.value - stamp;
    if (diff < 5000) {
        return '刚刚';
    }
    if (diff < 60000) {
        return `${Math.floor(diff / 1000)} 秒前`;
    }
    if (diff < 3600000) {
        return `${Math.floor(diff / 60000)} 分钟前`;
    }
    return `${Math.floor(diff / 3600000)} 小时前`;
}

// ── 锁读数（换号锁 / 会话锁） ────────────────────────────────

/**
 * status.channels 按渠道族键建索引：provider 就是族键，与可用渠道行的 family 同键。
 * 冷渠道（没流过量的族）不在这条快照里，join 不到就当作没有锁，不编造 0。
 */
const channelByFamily = computed(() => {
    const map = new Map();
    for (const channel of statusChannels.value) {
        if (!channel) {
            continue;
        }
        const family = textOf(channel.provider);
        if (!family) {
            continue;
        }
        map.set(family, channel);
    }
    return map;
});

/** sessionBindings 按打码会话 id 建索引（左栏链路按全量 sessionId 同公式打码后比对） */
const bindingByMasked = computed(() => {
    const map = new Map();
    for (const item of sessionBindings.value) {
        if (!item) {
            continue;
        }
        const masked = textOf(item.sessionIdMasked);
        if (!masked) {
            continue;
        }
        map.set(masked, item);
    }
    return map;
});

/** 会话 id 打码：与 status 接口下发 sessionIdMasked 同一公式（>12 位取前 6…后 4，否则原样） */
function maskedSessionOf(sessionId) {
    const text = textOf(sessionId);
    if (text.length > 12) {
        return `${text.slice(0, 6)}…${text.slice(-4)}`;
    }
    return text;
}

/** 锁剩余毫秒：按每秒 clock 自走，负数与非法值归 0 */
function lockRemainingMs(until) {
    const remaining = Number(until) - clock.value;
    if (!Number.isFinite(remaining)) {
        return 0;
    }
    if (remaining <= 0) {
        return 0;
    }
    return remaining;
}

/** 锁倒计时文案：到点后等下一次 status 轮询把行清掉，期间显示「即将解锁」 */
function lockCountdownText(until) {
    const remaining = lockRemainingMs(until);
    if (remaining <= 0) {
        return '即将解锁';
    }
    return `剩 ${fmtDuration(remaining)}`;
}

/** 渠道族 → 换号锁徽标（只剩锁期内的族；没锁返回 null） */
function switchLockChip(family) {
    const channel = channelByFamily.value.get(family);
    if (!channel) {
        return null;
    }
    const until = Number(channel.switchLockUntil);
    if (!Number.isFinite(until) || until <= clock.value) {
        return null;
    }
    const remaining = lockRemainingMs(until);
    return {
        key: 'switch',
        cls: 'is-switch',
        text: `换号锁 ${lockCountdownText(until)}`,
        tip: `换号锁：解冻于 ${fmtFullTime(until)}，剩余 ${fmtDuration(remaining)}`
            + '（零额度 / 限制器拦下换号至少 1 小时），只挡换号不挡请求'
    };
}

/** 渠道族 → 会话锁徽标（已绑会话数 / 锁位上限；没绑定返回 null） */
function sessionLockChip(family) {
    const channel = channelByFamily.value.get(family);
    if (!channel) {
        return null;
    }
    const lock = channel.sessionLock;
    if (!lock) {
        return null;
    }
    const held = numOf(lock.held, 0);
    const slots = numOf(lock.slots, 0);
    if (held <= 0) {
        return null;
    }
    const lines = [
        `已绑 ${held} / 锁位 ${slots}（锁位 = 渠道并发上限）`,
        '同会话 10 分钟内固定走本渠道（每次请求滑动续期）'
    ];
    for (const item of sessionBindings.value) {
        if (!item) {
            continue;
        }
        if (item.familyKey !== family) {
            continue;
        }
        let left = '即将过期';
        const remaining = lockRemainingMs(item.until);
        if (remaining > 0) {
            left = `剩 ${fmtDuration(remaining)}`;
        }
        let model = textOf(item.model);
        if (!model) {
            model = '未知模型';
        }
        lines.push(`${item.sessionIdMasked} · ${model} · ${left}`);
    }
    return {
        key: 'session',
        cls: 'is-session',
        text: `会话锁 ${held}/${slots}`,
        tip: lines.join('\n')
    };
}

/** 渠道族的两把锁徽标（换号锁在前、会话锁在后；都没有返回空数组） */
function lockChipsOf(family) {
    const chips = [];
    const switchChip = switchLockChip(family);
    if (switchChip) {
        chips.push(switchChip);
    }
    const sessionChip = sessionLockChip(family);
    if (sessionChip) {
        chips.push(sessionChip);
    }
    return chips;
}

/** 顶带锁汇总：换号锁中的渠道数 + 会话锁已绑会话数（status 没读到过返回 null，不写 0） */
const lockSummary = computed(() => {
    if (!statusLoaded.value) {
        return null;
    }
    const now = clock.value;
    let switchLocked = 0;
    let sessions = 0;
    for (const channel of statusChannels.value) {
        if (!channel) {
            continue;
        }
        const until = Number(channel.switchLockUntil);
        if (Number.isFinite(until) && until > now) {
            switchLocked += 1;
        }
        const lock = channel.sessionLock;
        if (lock) {
            sessions += numOf(lock.held, 0);
        }
    }
    return { switchLocked, sessions };
});

const lockSummaryTip = computed(() => {
    if (!lockSummary.value) {
        return '还没读到锁读数';
    }
    return '换号锁：锁定期内不换号（只挡换号不挡请求）；会话锁：同会话 10 分钟内固定走同渠道（每次请求滑动续期）';
});

const switchLockCountText = computed(() => {
    if (!lockSummary.value) {
        return '—';
    }
    return fmtInt(lockSummary.value.switchLocked);
});

const sessionLockCountText = computed(() => {
    if (!lockSummary.value) {
        return '—';
    }
    return fmtInt(lockSummary.value.sessions);
});

/** 顶带实时状态胶囊：报错 > 数据延迟（>12 秒未更新）> 未读到 > 正常，合并原先三个重复胶囊 */
const liveState = computed(() => {
    if (error.value) {
        return {
            tone: 'danger',
            text: '读取失败 · 显示上次数据',
            tip: `接口读取异常：${error.value}\n上次成功更新：${updatedText.value}（页面保留上一次读数，不会画成 0）`
        };
    }
    if (updatedAt.value <= 0) {
        return {
            tone: 'muted',
            text: '正在读取读数',
            tip: '页面刚打开，正在拉取第一轮实时链路、可用渠道与锁读数'
        };
    }
    const lagMs = clock.value - updatedAt.value;
    if (lagMs > 12000) {
        const seconds = Math.max(12, Math.round(lagMs / 1000));
        return {
            tone: 'warn',
            text: `数据延迟 · ${seconds} 秒未更新`,
            tip: `已超过 12 秒未成功刷新（正常每 5 秒一轮），当前展示 ${updatedText.value} 的读数`
        };
    }
    let ago = '刚刚更新';
    if (lagMs >= 2000) {
        ago = `${Math.round(lagMs / 1000)} 秒前更新`;
    }
    return {
        tone: 'ok',
        text: `实时 · ${ago}`,
        tip: `每 5 秒自动刷新（锁倒计时每秒自走），上次更新于 ${updatedText.value}`
    };
});

let spotlightTimer = null;

/** 锁聚光：点顶带「换号锁 / 会话锁」后高亮右栏对应渠道并滚到第一条，再点一次或 5 秒后恢复 */
function toggleLockSpotlight(kind) {
    if (spotlightTimer) {
        clearTimeout(spotlightTimer);
        spotlightTimer = null;
    }
    if (spotlightKind.value === kind) {
        spotlightKind.value = '';
        return;
    }
    spotlightKind.value = kind;
    spotlightTimer = setTimeout(() => {
        spotlightKind.value = '';
        spotlightTimer = null;
    }, 5000);
    nextTick(() => {
        scrollToFirstSpotlight();
    });
}

function isRowSpotlighted(row) {
    if (!spotlightKind.value) {
        return false;
    }
    const chips = row.lockChips;
    for (const chip of chips) {
        if (chip.key === spotlightKind.value) {
            return true;
        }
    }
    return false;
}

/** 只滚右栏列表自身（用 scrollBy 差值），不牵动左栏或整页滚动 */
function scrollToFirstSpotlight() {
    const listEl = availListEl.value;
    if (!listEl) {
        return;
    }
    const target = listEl.querySelector('.cs-avail-row.is-spotlight');
    if (!target) {
        return;
    }
    const delta = target.getBoundingClientRect().top - listEl.getBoundingClientRect().top;
    listEl.scrollBy({ top: delta - 44, behavior: 'smooth' });
}

/** 链路行会话锁徽标文案：绑定的锁没过期才显示「会话锁 剩 X」，没绑定或已过期返回空串 */
function chainSessionLockText(row) {
    if (!row.sessionLockFamily) {
        return '';
    }
    const remaining = lockRemainingMs(row.sessionLockUntil);
    if (remaining <= 0) {
        return '';
    }
    return `会话锁 剩 ${fmtDuration(remaining)}`;
}

/** 链路行会话锁徽标里的渠道名：直接写清锁在哪个渠道，避免与「当前组合」渠道混淆 */
function chainSessionLockFamilyText(row) {
    if (!row.sessionLockFamily) {
        return '已绑定';
    }
    return channelLabelOf(row.sessionLockFamily);
}

/** 链路行会话锁悬停：绑到哪条渠道族、哪个模型、到期时刻 */
function chainSessionLockTip(row) {
    let model = row.sessionLockModel;
    if (!model) {
        model = '未知模型';
    }
    return `会话锁：已绑 ${channelLabelOf(row.sessionLockFamily)} · ${model}，`
        + `到期 ${fmtFullTime(row.sessionLockUntil)}（同会话 10 分钟内固定走本渠道，每次请求滑动续期）`;
}

// ── 实时链路（会话分组） ────────────────────────────────────

/**
 * 链路固定顺序：会话首次出现时按出现先后分配序号（新会话置顶），后续刷新不再按最近活动重排，
 * 避免每 5 秒轮询卡片上下乱跳。会话从最近流水窗口滚出后清掉序号，下次再出现按新会话置顶。
 * 展示顺序在 chainRows 再按空闲分组：超过 CHAIN_IDLE_MS 没有新请求的会话排到活跃会话后面。
 */
const chainOrder = new Map();
let chainOrderSeq = 0;
/** 空闲阈值：超过 20 分钟没有新请求的会话在链路大屏排到活跃会话后面 */
const CHAIN_IDLE_MS = 20 * 60 * 1000;

/**
 * 最近请求流水的会话分组。
 *
 * 同一 sessionId 归一条链路；没有 sessionId 的请求按 requestId 各自算一条匿名链路。
 * 统计口径：请求数按 requestId 去重（重试多次只算一次），尝试数按流水行数；
 * Token 与「渠道 × 模型」组合只取每个请求最后一次尝试（重试中间行不重复计数），
 * 组合以「模型家族 + 渠道」为键累计次数并全部展示（放不下自动换行），
 * 最近一次请求落到的组合标为最新（页面高亮）。
 * 换号次数优先取 monitor.switches.bySession（后端按当天完整流水算），monitor 未到时写「—」。
 * 档位取最近一次请求的 tier（中文名读配置 tiers）；上下文 / 输出取最近一次带实际用量的请求
 * 的 prompt_tokens / completion_tokens，查不到写「—」，不拿 0 冒充。
 */
const chainList = computed(() => {
    const rows = Array.isArray(requests.value) ? requests.value : [];
    const groups = new Map();
    let rowIndex = 0;
    for (const row of rows) {
        if (!row) {
            rowIndex += 1;
            continue;
        }
        const sessionId = textOf(row.sessionId);
        const requestId = textOf(row.requestId);
        let key = '';
        if (sessionId) {
            key = `s:${sessionId}`;
        } else if (requestId) {
            key = `c:${requestId}`;
        } else {
            key = `c:ts:${textOf(row.ts)}:${rowIndex}`;
        }
        let group = groups.get(key);
        if (!group) {
            group = {
                key,
                sessionId,
                requestId,
                rowsByRequest: new Map(),
                attempts: 0,
                switchHints: 0
            };
            groups.set(key, group);
        }
        group.attempts += 1;
        if (row.switchCause !== null && row.switchCause !== undefined && String(row.switchCause) !== '') {
            group.switchHints += 1;
        }
        // 每个 requestId 只保留时间最新的一条（最后一次尝试），模型 / 渠道 / Token / 结果都看它
        let requestKey = `anon-${rowIndex}`;
        if (requestId) {
            requestKey = requestId;
        }
        const existing = group.rowsByRequest.get(requestKey);
        let keep = row;
        if (existing) {
            const existingTs = numOf(existing.ts);
            const rowTs = numOf(row.ts);
            if (rowTs < existingTs) {
                keep = existing;
            }
        }
        group.rowsByRequest.set(requestKey, keep);
        rowIndex += 1;
    }

    /** 会话 → 今日换号次数（monitor 按当天完整流水算，不受内存环形条数影响） */
    const switchBySession = new Map();
    let monitorReady = false;
    const monitorData = monitor.value;
    if (monitorData) {
        const switches = monitorData.switches;
        if (switches) {
            const bySession = switches.bySession;
            if (Array.isArray(bySession)) {
                for (const item of bySession) {
                    if (!item) {
                        continue;
                    }
                    const sid = textOf(item.sessionId);
                    if (sid) {
                        switchBySession.set(sid, numOf(item.count));
                    }
                }
            }
            monitorReady = true;
        }
    }

    const list = [];
    for (const group of groups.values()) {
        /**
         * 按请求最后一次尝试累计：
         * pairMap 键 = 模型家族 + 渠道，累计该组合的次数；latestPairKey 记最近一次请求落的组合。
         */
        const pairMap = new Map();
        let tokens = 0;
        let firstAt = 0;
        let lastAt = 0;
        let ok = true;
        let lastRow = null;
        let latestPairKey = '';
        /** 最近一次带实际用量的请求行（prompt_tokens > 0），上下文 / 输出大小取它 */
        let usageRow = null;
        let usageAt = 0;
        for (const finalRow of group.rowsByRequest.values()) {
            tokens += numOf(finalRow.totalTokens);
            const model = textOf(finalRow.upstreamModel);
            const provider = textOf(finalRow.provider);
            let familyKey = model;
            let modelLabel = model;
            if (model) {
                const resolved = resolveModelGroup('', model);
                if (resolved && resolved.key) {
                    familyKey = resolved.key;
                }
                if (resolved && resolved.meta && resolved.meta.version) {
                    modelLabel = resolved.meta.version;
                }
            }
            if (!modelLabel) {
                modelLabel = '—';
            }
            const pairKey = `${familyKey}\u0000${provider}`;
            let pair = pairMap.get(pairKey);
            if (!pair) {
                pair = {
                    key: pairKey,
                    provider,
                    providerLabel: channelLabelOf(provider),
                    modelLabel,
                    members: [],
                    count: 0
                };
                pairMap.set(pairKey, pair);
            }
            pair.count += 1;
            if (model && pair.members.indexOf(model) < 0) {
                pair.members.push(model);
            }
            const ts = numOf(finalRow.ts);
            if (ts > 0) {
                if (firstAt === 0 || ts < firstAt) {
                    firstAt = ts;
                }
            }
            if (ts >= lastAt) {
                lastAt = ts;
                ok = isOkRow(finalRow);
                lastRow = finalRow;
                latestPairKey = pairKey;
            }
            const promptTokens = Number(finalRow.promptTokens);
            if (Number.isFinite(promptTokens) && promptTokens > 0) {
                if (usageRow === null || ts >= usageAt) {
                    usageRow = finalRow;
                    usageAt = ts;
                }
            }
        }
        const pairList = [...pairMap.values()].sort((left, right) => {
            // 最近在用的组合排最前，其余按次数从多到少
            if (left.key === latestPairKey && right.key !== latestPairKey) {
                return -1;
            }
            if (right.key === latestPairKey && left.key !== latestPairKey) {
                return 1;
            }
            const diff = right.count - left.count;
            if (diff !== 0) {
                return diff;
            }
            return 0;
        });
        const pairs = [];
        for (const pair of pairList) {
            let tip = `${pair.providerLabel} · ${pair.modelLabel}`;
            if (pair.members.length > 1) {
                tip = `${tip}（${pair.members.join(' / ')}）`;
            }
            let isLatest = false;
            if (pair.key === latestPairKey) {
                isLatest = true;
            }
            pairs.push({
                key: pair.key,
                provider: pair.provider,
                providerLabel: pair.providerLabel,
                modelLabel: pair.modelLabel,
                count: pair.count,
                isLatest,
                tip
            });
        }

        // 第一列标题：优先用同步来的会话标题，没有就退回 sessionId 短码
        let title = '匿名';
        let hasTitle = false;
        if (group.sessionId) {
            const named = textOf(sessionTitles.value[group.sessionId]).trim();
            if (named) {
                title = named;
                hasTitle = true;
            } else {
                title = shortSession(group.sessionId);
            }
        } else if (group.requestId) {
            title = `匿名 · ${shortRequestId(group.requestId)}`;
        }
        // 悬停提示：有标题时显示「标题 · 完整 id」，没标题时就是完整 id
        let fullId = '';
        if (group.sessionId) {
            fullId = group.sessionId;
        } else {
            fullId = group.requestId;
        }
        let tip = fullId;
        if (hasTitle) {
            tip = `${title} · ${fullId}`;
        } else if (group.sessionId) {
            tip = `未收到会话标题 · ${fullId}`;
        }

        let switches = null;
        if (group.sessionId) {
            if (monitorReady) {
                let count = switchBySession.get(group.sessionId);
                if (count === undefined) {
                    count = 0;
                }
                switches = count;
            }
        } else {
            switches = group.switchHints;
        }

        const requestCount = group.rowsByRequest.size;
        let tone = 'warn';
        let resultText = statusTextOf(lastRow);
        if (ok) {
            tone = 'ok';
            resultText = '成功';
        } else {
            const failureTone = statusToneOf(lastRow);
            if (failureTone === 'danger') {
                tone = 'danger';
            }
        }
        let lastAccountText = '—';
        let lastDurationText = '—';
        if (lastRow) {
            lastAccountText = accountMaskTextOf(lastRow.account);
            lastDurationText = fmtMs(numOf(lastRow.durationMs, -1));
        }

        // 档位：取最近一次请求（含失败尝试）的 tier；中文名读配置 tiers，没配置时只显示 id
        let tierText = '—';
        let tierTip = '最近一次请求没有档位记录';
        if (lastRow) {
            const tierId = textOf(lastRow.tier);
            if (tierId) {
                const tierName = textOf(tierLabels.value[tierId]);
                if (tierName) {
                    tierText = `${tierId} ${tierName}`;
                } else {
                    tierText = tierId;
                }
                tierTip = `最近一次请求档位：${tierText}`;
            }
        }

        // 实际上下文 / 输出：取最近一次带实际用量的请求，查不到写「—」，不拿 0 冒充
        let contextText = '—';
        let contextTip = '还没有带实际用量的请求记录';
        let outputText = '—';
        let outputTip = '还没有带实际用量的请求记录';
        if (usageRow) {
            const promptTokens = Number(usageRow.promptTokens);
            if (Number.isFinite(promptTokens) && promptTokens > 0) {
                contextText = fmtTokensZh(promptTokens);
                contextTip = `实际上下文 ${fmtInt(promptTokens)} tokens（最近一次带实际用量的请求 prompt_tokens）`;
            }
            outputTip = '该请求没有输出用量记录';
            const completionRaw = usageRow.completionTokens;
            if (completionRaw !== null && completionRaw !== undefined && completionRaw !== '') {
                const completionTokens = Number(completionRaw);
                if (Number.isFinite(completionTokens) && completionTokens >= 0) {
                    outputText = fmtTokensZh(completionTokens);
                    outputTip = `实际输出 ${fmtInt(completionTokens)} tokens（最近一次带实际用量的请求 completion_tokens）`;
                }
            }
        }

        // 会话锁（02-17）：全量 sessionId 按 status 同公式打码后，与绑定明细的 sessionIdMasked 比对
        let sessionLockUntil = 0;
        let sessionLockFamily = '';
        let sessionLockModel = '';
        if (group.sessionId) {
            const bound = bindingByMasked.value.get(maskedSessionOf(group.sessionId));
            if (bound) {
                sessionLockUntil = numOf(bound.until, 0);
                sessionLockFamily = textOf(bound.familyKey);
                sessionLockModel = textOf(bound.model);
            }
        }

        list.push({
            key: group.key,
            sessionId: group.sessionId,
            requestId: group.requestId,
            title,
            hasTitle,
            tip,
            full: group.sessionId ? group.sessionId : group.requestId,
            requests: requestCount,
            attempts: group.attempts,
            pairs,
            switchCount: switches,
            switchCountText: switchCountTextOf(switches),
            tokens,
            tokenText: tokenTextOf(tokens),
            firstAt,
            lastAt,
            time: fmtClock(lastAt),
            lastAccountText,
            lastDurationText,
            tierText,
            tierTip,
            contextText,
            contextTip,
            outputText,
            outputTip,
            tone,
            resultText,
            sessionLockUntil,
            sessionLockFamily,
            sessionLockModel
        });
    }
    // 固定顺序：先按最近活动排（首轮的新会话按活跃度从新到旧），再给首次出现的会话分配更大的序号；
    // 之后新会话拿更大的序号置顶，老卡片序号不变、位置不动。
    list.sort((left, right) => right.lastAt - left.lastAt);
    const activeKeys = new Set();
    for (let index = list.length - 1; index >= 0; index -= 1) {
        const item = list[index];
        activeKeys.add(item.key);
        let order = chainOrder.get(item.key);
        if (order === undefined) {
            chainOrderSeq += 1;
            order = chainOrderSeq;
            chainOrder.set(item.key, order);
        }
        item.order = order;
    }
    for (const key of [...chainOrder.keys()]) {
        if (!activeKeys.has(key)) {
            chainOrder.delete(key);
        }
    }
    list.sort((left, right) => right.order - left.order);
    return list;
});

/**
 * 链路展示顺序：超过 CHAIN_IDLE_MS 没有新请求的会话排到活跃会话后面，
 * 两段内部仍按固定序号倒序（新会话置顶、老会话位置不跳）。
 * 独立成轻量 computed 只依赖 clock 与 chainList，每秒只对已有行引用重排，不重算流水聚合；
 * 空闲是瞬时状态：跨过 20 分钟那一刻下沉一次，之后来新请求 lastAt 刷新就回到原固定序号的位置。
 * lastAt 读不到（<=0）不判空闲，留在活跃段，避免误动。
 */
const chainRows = computed(() => {
    const nowMs = clock.value;
    const list = chainList.value.slice();
    list.sort((left, right) => {
        let leftIdle = false;
        if (left.lastAt > 0 && nowMs - left.lastAt > CHAIN_IDLE_MS) {
            leftIdle = true;
        }
        let rightIdle = false;
        if (right.lastAt > 0 && nowMs - right.lastAt > CHAIN_IDLE_MS) {
            rightIdle = true;
        }
        if (leftIdle !== rightIdle) {
            if (leftIdle) {
                return 1;
            }
            return -1;
        }
        return right.order - left.order;
    });
    return list;
});

/**
 * 会话标题功能连接状态：给大屏一个一眼能看出的「在用没有」。
 * - 从没收到过标题同步 → 未连接（第一列显示 sessionId 短码）；
 * - 24 小时内收到过 → 已连接（显示缓存条数、当前链路命中数与最近同步时刻）；
 * - 超过 24 小时没收到 → 提示长时间未同步（钩子停了 / 最近没开会话都可能）。
 */
const titleSyncState = computed(() => {
    if (updatedAt.value <= 0) {
        return {
            tone: 'muted',
            text: '会话标题读取中',
            tip: '页面刚打开，正在读取会话标题同步状态（来自 /api/router/requests 的 sessionTitleStatus）'
        };
    }
    const status = sessionTitleStatus.value;
    let lastSyncAt = 0;
    let cached = 0;
    if (status && typeof status === 'object') {
        lastSyncAt = numOf(status.lastSyncAt, 0);
        cached = numOf(status.size, 0);
    }
    let named = 0;
    const rows = chainList.value;
    for (const row of rows) {
        if (row && row.hasTitle) {
            named += 1;
        }
    }
    const total = rows.length;
    if (lastSyncAt <= 0) {
        return {
            tone: 'muted',
            text: '会话标题未连接',
            tip: '还没收到 ZCode 钩子推送的会话标题：第一列暂时显示 sessionId 短码。'
                + '检查 ZCode 钩子（UserPromptSubmit / Stop）是否注册、日报管家与 Router 是否在运行'
        };
    }
    const stamp = fmtFullTime(lastSyncAt);
    const ago = agoTextOf(lastSyncAt);
    if (clock.value - lastSyncAt <= 24 * 60 * 60 * 1000) {
        return {
            tone: 'ok',
            text: '会话标题已连接',
            tip: `ZCode 钩子经日报管家转发正常：已缓存 ${cached} 条标题，当前 ${total} 条链路里 ${named} 条有标题；`
                + `最近一次同步 ${stamp}（${ago}）`
        };
    }
    return {
        tone: 'warn',
        text: '会话标题超 24 小时未同步',
        tip: `上次同步在 ${stamp}（${ago}），可能 ZCode 最近没开会话或钩子 / 转发中断；`
            + `已缓存的标题照常显示，没标题的链路照常显示 sessionId 短码`
    };
});

/** 链路汇总：N 条链路 · M 次请求（按 requestId 去重） */
const chainSummary = computed(() => {
    const rows = Array.isArray(requests.value) ? requests.value : [];
    const requestIds = new Set();
    for (const row of rows) {
        if (!row) {
            continue;
        }
        const id = textOf(row.requestId);
        if (id) {
            requestIds.add(id);
        }
    }
    let requestText = '';
    if (requestIds.size > 0) {
        requestText = `${fmtInt(requestIds.size)} 次请求`;
    } else {
        requestText = `${fmtInt(rows.length)} 条流水`;
    }
    return `${fmtInt(chainList.value.length)} 条链路 · ${requestText}`;
});

// ── 实时请求脉搏（纯前端聚合已有流水，零新增接口） ──────────────

/** 脉搏窗口条数：小柱数量与右侧成功率 / 失败 / 均耗时分母严格一致，方便对照 */
const PULSE_WINDOW = 48;

/** 耗时 → 小柱高度：慢请求更高，尾部慢点一眼可辨；读不到耗时用基准高度 14px */
function pulseBarHeight(durationMs) {
    const ms = Number(durationMs);
    if (!Number.isFinite(ms) || ms < 0) {
        return 14;
    }
    if (ms < 1000) {
        return 14;
    }
    if (ms < 3000) {
        return 18;
    }
    if (ms < 8000) {
        return 22;
    }
    if (ms < 20000) {
        return 26;
    }
    return 30;
}

const pulseView = computed(() => {
    let rows = [];
    if (Array.isArray(requests.value)) {
        rows = requests.value;
    }
    const windowRows = [];
    for (const item of rows) {
        if (!item) {
            continue;
        }
        windowRows.push(item);
        if (windowRows.length >= PULSE_WINDOW) {
            break;
        }
    }
    // 统一按时刻升序（旧在左、新在右），最新请求落在最右侧
    windowRows.sort((left, right) => numOf(left.ts) - numOf(right.ts));

    const bars = [];
    let okCount = 0;
    let durationSum = 0;
    let durationCount = 0;
    for (let index = 0; index < windowRows.length; index += 1) {
        const item = windowRows[index];
        const tone = statusToneOf(item);
        if (tone === 'ok') {
            okCount += 1;
        }
        const duration = Number(item.durationMs);
        if (Number.isFinite(duration) && duration >= 0) {
            durationSum += duration;
            durationCount += 1;
        }
        const ts = numOf(item.ts, 0);
        const sessionId = textOf(item.sessionId);
        const requestId = textOf(item.requestId);
        let chainKey = '';
        if (sessionId) {
            chainKey = `s:${sessionId}`;
        } else if (requestId) {
            chainKey = `c:${requestId}`;
        }
        let timeLabel = '—';
        if (ts > 0) {
            timeLabel = fmtClock(ts);
        }
        let resultLine = `结果：${statusTextOf(item)} · 耗时 ${fmtMs(duration)}`;
        if (numOf(item.totalTokens, 0) > 0) {
            resultLine += ` · Token ${fmtTokensZh(numOf(item.totalTokens, 0))}`;
        }
        const tipLines = [
            `${timeLabel} · ${channelLabelOf(item.provider)}`,
            `模型：${modelVersionLabelOf(item.upstreamModel)}`,
            resultLine
        ];
        if (chainKey) {
            tipLines.push('点击打开该会话的换号明细');
        }
        bars.push({
            key: `${ts}-${requestId}-${index}`,
            tone,
            height: `${pulseBarHeight(item.durationMs)}px`,
            tip: tipLines.join('\n'),
            chainKey,
            clickable: chainKey !== ''
        });
    }

    let okRateText = '—';
    let failText = '—';
    let failClass = 'is-muted';
    if (windowRows.length > 0) {
        const failCount = windowRows.length - okCount;
        okRateText = `${Math.round((okCount / windowRows.length) * 100)}%`;
        failText = fmtInt(failCount);
        if (failCount > 0) {
            failClass = 'is-danger';
        } else {
            failClass = 'is-ok';
        }
    }
    let avgDurationText = '—';
    if (durationCount > 0) {
        avgDurationText = fmtMs(durationSum / durationCount);
    }
    return {
        bars,
        countText: fmtInt(bars.length),
        okRateText,
        failText,
        failClass,
        avgDurationText
    };
});

/** 点击脉搏小柱 → 打开对应会话的换号抽屉（链路已滚出当前窗口时不强行打开） */
function onPulseClick(bar) {
    if (!bar || !bar.chainKey) {
        return;
    }
    for (const row of chainList.value) {
        if (row.key === bar.chainKey) {
            selectChain(row);
            return;
        }
    }
}

// ── 可用渠道 ────────────────────────────────────────────────

const availabilityOk = computed(() => {
    const payload = availability.value;
    if (!payload) {
        return false;
    }
    if (payload.ok !== true) {
        return false;
    }
    return true;
});

const availableChannels = computed(() => {
    if (!availabilityOk.value) {
        return null;
    }
    return numOf(availability.value.available);
});

const totalChannels = computed(() => {
    if (!availabilityOk.value) {
        return null;
    }
    return numOf(availability.value.total);
});

const candidateCounts = computed(() => {
    const payload = availability.value;
    if (!payload) {
        return null;
    }
    const block = payload.candidates;
    if (!block) {
        return null;
    }
    if (block.configured !== true) {
        return null;
    }
    return { available: numOf(block.available), total: numOf(block.total) };
});

const backupCounts = computed(() => {
    const payload = availability.value;
    if (!payload) {
        return null;
    }
    const block = payload.backups;
    if (!block) {
        return null;
    }
    if (block.configured !== true) {
        return null;
    }
    return { available: numOf(block.available), total: numOf(block.total) };
});

const availableText = computed(() => {
    if (availableChannels.value === null) {
        return '—';
    }
    return fmtInt(availableChannels.value);
});

const totalText = computed(() => {
    if (totalChannels.value === null) {
        return '—';
    }
    return fmtInt(totalChannels.value);
});

/** 可用渠道格的颜色档：0 条 danger / 不足三成 warn / 其余 ok */
const availabilityTone = computed(() => {
    if (!availabilityOk.value) {
        return 'muted';
    }
    const available = availableChannels.value;
    const total = totalChannels.value;
    if (available === null || total === null) {
        return 'muted';
    }
    if (available <= 0) {
        return 'danger';
    }
    if (total > 0 && available / total < 0.3) {
        return 'warn';
    }
    return 'ok';
});

/** 进度条宽度：不夹到最小 4%，0 就是 0 */
const availabilityBarWidth = computed(() => {
    const available = availableChannels.value;
    const total = totalChannels.value;
    if (available === null || total === null || total <= 0) {
        return '0%';
    }
    let percent = Math.round((available / total) * 100);
    if (percent < 0) {
        percent = 0;
    }
    if (percent > 100) {
        percent = 100;
    }
    return `${percent}%`;
});

/** 淘汰原因汇总 → 人话（复用 shared/switchReasons 字典，不另造文案） */
function reasonSummaryOf(rejected, dropped) {
    const parts = [];
    if (Array.isArray(rejected)) {
        const rows = rejected.slice(0, 2);
        if (rows.length > 0) {
            const items = [];
            for (const item of rows) {
                items.push(`${describeReason(item.reason)} ×${numOf(item.count)}`);
            }
            parts.push(`整条渠道：${items.join('、')}`);
        }
    }
    if (Array.isArray(dropped)) {
        const rows = dropped.slice(0, 2);
        if (rows.length > 0) {
            const items = [];
            for (const item of rows) {
                items.push(`${describeReason(item.reason)} ×${numOf(item.count)}`);
            }
            parts.push(`条目级：${items.join('、')}`);
        }
    }
    return parts.join('；');
}

const availabilityTip = computed(() => {
    const payload = availability.value;
    if (!availabilityOk.value || !payload) {
        return '还没读到可用渠道读数';
    }
    const parts = [];
    let basis = textOf(payload.basis);
    if (!basis) {
        basis = '纯文本小请求';
    }
    parts.push(`口径：${basis}（带图 / 带工具 / 大上下文会再少几条）`);
    parts.push('分母只数正常梯队（第一梯队）有账号的渠道；候选 / 备选各自单独计，三档不相加');
    const reasonText = reasonSummaryOf(payload.rejected, payload.dropped);
    if (reasonText) {
        parts.push(`不可用原因：${reasonText}`);
    }
    return parts.join('；');
});

/**
 * 可用渠道逐条表（一族一行）：状态 available / candidate / backup / blocked。
 * 排序：可用 → 候选 → 备选 → 不可用；同状态保持后端顺序（可用档即调度顺序）。
 */
const availabilityRows = computed(() => {
    if (!availabilityOk.value) {
        return [];
    }
    const payload = availability.value;
    const list = Array.isArray(payload.rows) ? payload.rows : [];
    const rows = [];
    let index = 0;
    for (const row of list) {
        if (!row) {
            continue;
        }
        const family = textOf(row.family);
        const stateRaw = textOf(row.state);
        let state = 'blocked';
        let tone = 'off';
        let stateLabel = '不可用';
        if (stateRaw === 'available') {
            state = 'available';
            tone = 'ok';
            stateLabel = '可用';
        } else if (stateRaw === 'candidate') {
            state = 'candidate';
            tone = 'warn';
            stateLabel = '候选';
        } else if (stateRaw === 'backup') {
            state = 'backup';
            tone = 'info';
            stateLabel = '备选';
        }
        let reason = '';
        if (row.reason) {
            reason = describeReason(row.reason);
        }
        let reasonText = reason;
        if (!reasonText) {
            reasonText = '未知原因';
        }
        const model = textOf(row.model);
        const modelText = modelVersionLabelOf(model);
        const accounts = numOf(row.accounts);
        let accountsText = '—';
        if (state !== 'blocked') {
            accountsText = fmtInt(accounts);
        }
        const detailText = textOf(row.detail);
        const members = Array.isArray(row.members) ? row.members : [];
        const tipParts = [family];
        if (model) {
            tipParts.push(`模型：${modelText}（${model}）`);
        }
        if (members.length > 1) {
            tipParts.push(`成员：${members.join(' / ')}`);
        }
        if (reason) {
            tipParts.push(`原因：${reason}`);
        }
        if (detailText && detailText !== reason) {
            tipParts.push(detailText);
        }
        rows.push({
            key: family,
            family,
            label: familyLabelOf(family),
            state,
            stateLabel,
            tone,
            model,
            modelText,
            reason,
            reasonText,
            detailText,
            accounts,
            accountsText,
            tip: tipParts.join(' · '),
            // 两把锁徽标（换号锁 / 会话锁）：按族键 join status 渠道快照，clock 每秒自走倒计时
            lockChips: lockChipsOf(family),
            order: index
        });
        index += 1;
    }
    const rank = { available: 0, candidate: 1, backup: 2, blocked: 3 };
    rows.sort((left, right) => {
        const leftRank = rank[left.state];
        const rightRank = rank[right.state];
        if (leftRank !== rightRank) {
            return leftRank - rightRank;
        }
        return left.order - right.order;
    });
    return rows;
});

/** 第一梯队可用率文案：分母为 0 或未读到写「—」，不拿 0% 冒充 */
const availabilityRateText = computed(() => {
    const available = availableChannels.value;
    const total = totalChannels.value;
    if (available === null || total === null || total <= 0) {
        return '—';
    }
    return `${Math.round((available / total) * 100)}%`;
});

/** 分组列表：可用 / 候选 / 备选 / 不可用四档各自带吸顶小标题，空档不占位 */
const availabilityGroups = computed(() => {
    const buckets = {
        available: [],
        candidate: [],
        backup: [],
        blocked: []
    };
    for (const row of availabilityRows.value) {
        const list = buckets[row.state];
        if (list) {
            list.push(row);
        }
    }
    const groups = [];
    if (buckets.available.length > 0) {
        groups.push({
            key: 'available',
            label: '第一梯队',
            countText: `${availableText.value} / ${totalText.value}`,
            tone: 'ok',
            items: buckets.available
        });
    }
    if (buckets.candidate.length > 0) {
        let countText = fmtInt(buckets.candidate.length);
        if (candidateCounts.value) {
            countText = `${fmtInt(candidateCounts.value.available)} / ${fmtInt(candidateCounts.value.total)}`;
        }
        groups.push({
            key: 'candidate',
            label: '第二梯队（候选）',
            countText,
            tone: 'warn',
            items: buckets.candidate
        });
    }
    if (buckets.backup.length > 0) {
        let countText = fmtInt(buckets.backup.length);
        if (backupCounts.value) {
            countText = `${fmtInt(backupCounts.value.available)} / ${fmtInt(backupCounts.value.total)}`;
        }
        groups.push({
            key: 'backup',
            label: '第三梯队（备选）',
            countText,
            tone: 'info',
            items: buckets.backup
        });
    }
    if (buckets.blocked.length > 0) {
        groups.push({
            key: 'blocked',
            label: '不可用',
            countText: fmtInt(buckets.blocked.length),
            tone: 'off',
            items: buckets.blocked
        });
    }
    return groups;
});

/**
 * 右栏底部梯队简报（候选 / 备选 / 不可用三段）：把三档「各自单独计」的读数固定摊在一块，
 * 渠道行滚出视口时也不用滚动翻找；每段没配置 / 没内容时不占位，全空整块隐藏。
 */
const availBriefGroups = computed(() => {
    const payload = availability.value;
    if (!availabilityOk.value || !payload) {
        return [];
    }
    const briefs = [];
    const blockedRows = availabilityRows.value.filter((row) => row.state === 'blocked');
    const reasonText = reasonSummaryOf(payload.rejected, payload.dropped);
    if (blockedRows.length > 0 && reasonText) {
        briefs.push({
            key: 'blocked',
            tone: 'off',
            title: '不可用渠道淘汰原因',
            countText: fmtInt(blockedRows.length),
            lines: [reasonText]
        });
    }
    if (candidateCounts.value) {
        briefs.push({
            key: 'candidate',
            tone: 'warn',
            title: '第二梯队（候选）',
            countText: `${fmtInt(candidateCounts.value.available)} / ${fmtInt(candidateCounts.value.total)}`,
            lines: ['正常渠道能接单时候选不参与，接不住才上场']
        });
    }
    if (backupCounts.value) {
        briefs.push({
            key: 'backup',
            tone: 'info',
            title: '第三梯队（备选）',
            countText: `${fmtInt(backupCounts.value.available)} / ${fmtInt(backupCounts.value.total)}`,
            lines: ['正常与候选渠道都接不住时才上场']
        });
    }
    return briefs;
});

/** 右栏底部渐隐：只在下方还有未露出的内容时出现，滚到底自动消失 */
const availHasMore = ref(false);

function updateAvailFade() {
    const el = availListEl.value;
    if (!el) {
        availHasMore.value = false;
        return;
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 6) {
        availHasMore.value = true;
    } else {
        availHasMore.value = false;
    }
}

// ── 链路换号抽屉 ────────────────────────────────────────────

const selectedKey = ref('');
/** 选中的链路快照：链路从最近流水滚出后抽屉仍保留，不突然消失 */
const selectedSnapshot = ref(null);

const detail = reactive({
    key: '',
    loading: false,
    loaded: false,
    error: '',
    switches: [],
    total: 0,
    partial: false,
    updatedAt: 0
});

let detailSeq = 0;
let detailInFlightKey = '';

/** 当前选中的链路：优先用最新一轮的实时行，滚出流水后退回选中时的快照 */
const selectedChain = computed(() => {
    if (!selectedKey.value) {
        return null;
    }
    for (const row of chainList.value) {
        if (row.key === selectedKey.value) {
            return row;
        }
    }
    return selectedSnapshot.value;
});

const detailCountText = computed(() => {
    if (!detail.loaded) {
        return '—';
    }
    return fmtInt(detail.total);
});

/** 这些换号事件涉及多少个请求（按 requestId 去重） */
const detailRequestCount = computed(() => {
    const list = Array.isArray(detail.switches) ? detail.switches : [];
    const ids = new Set();
    for (const event of list) {
        if (!event) {
            continue;
        }
        const id = textOf(event.requestId);
        if (id) {
            ids.add(id);
        }
    }
    return ids.size;
});

const detailRequestCountText = computed(() => {
    if (!detail.loaded) {
        return '—';
    }
    return fmtInt(detailRequestCount.value);
});

const detailFooterText = computed(() => {
    if (!detail.loaded) {
        return '正在读取当日换号明细';
    }
    return `共 ${fmtInt(detail.total)} 条换号事件 · ${fmtInt(detailRequestCount.value)} 个请求 · 当日全部`;
});

const detailUpdatedText = computed(() => {
    if (detail.updatedAt <= 0) {
        return '—';
    }
    return fmtClock(detail.updatedAt);
});

/** 抽屉头部活跃时段：首请求 ~ 末请求，未读到时间时留空不显示 */
const selectedSpanText = computed(() => {
    const chain = selectedChain.value;
    if (!chain) {
        return '';
    }
    if (numOf(chain.firstAt, 0) <= 0 || numOf(chain.lastAt, 0) <= 0) {
        return '';
    }
    return `${fmtClock(chain.firstAt)} ~ ${fmtClock(chain.lastAt)}`;
});

/** 当前抽屉选中链路的会话锁提示（与链路卡同一判定，滚出流水后快照仍可展示） */
const selectedSessionLockText = computed(() => {
    const chain = selectedChain.value;
    if (!chain) {
        return '';
    }
    return chainSessionLockText(chain);
});

/** 复制按钮状态：idle 默认 / ok 已复制 / fail 自动复制被拒（提示点下方完整 ID 一键全选） */
const copyState = ref('idle');
let copyResetTimer = null;

/** 非 HTTPS 内网访问降级复制（execCommand）：用完即移除临时节点，不留 DOM */
function legacyCopyText(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    let ok = false;
    try {
        ok = document.execCommand('copy');
    } catch (failure) {
        ok = false;
    }
    document.body.removeChild(area);
    return ok;
}

async function copySessionId() {
    const chain = selectedChain.value;
    if (!chain) {
        return;
    }
    const text = textOf(chain.full);
    if (!text) {
        return;
    }
    let ok = false;
    if (window.isSecureContext && navigator.clipboard) {
        try {
            await navigator.clipboard.writeText(text);
            ok = true;
        } catch (failure) {
            ok = false;
        }
    } else {
        ok = legacyCopyText(text);
    }
    if (ok) {
        copyState.value = 'ok';
    } else {
        copyState.value = 'fail';
    }
    if (copyResetTimer) {
        clearTimeout(copyResetTimer);
    }
    copyResetTimer = setTimeout(() => {
        copyState.value = 'idle';
        copyResetTimer = null;
    }, 2600);
}

const detailErrorText = computed(() => {
    const text = detail.error;
    if (!text) {
        return '';
    }
    if (detail.loaded) {
        return `刷新失败，显示上次数据：${text}`;
    }
    return `读取换号明细失败：${text}`;
});

/**
 * 错误原文 → 人话：
 * 上游错误常带一长串 JSON（甚至截断），这里优先取 `message` 字段，
 * 保留「上游 503」这种前缀；解析不了才退回压成一行的截断文本。
 */
function humanErrorOf(raw) {
    const text = textOf(raw).trim();
    if (!text) {
        return '';
    }
    let prefix = text;
    let payload = null;
    const brace = text.indexOf('{');
    if (brace >= 0) {
        prefix = text.slice(0, brace).trim();
        const jsonText = text.slice(brace).trim();
        try {
            payload = JSON.parse(jsonText);
        } catch {
            payload = null;
        }
    }
    let message = '';
    if (payload && typeof payload === 'object') {
        if (payload.error) {
            if (typeof payload.error === 'string') {
                message = payload.error;
            } else if (typeof payload.error.message === 'string') {
                message = payload.error.message;
            }
        }
        if (!message && typeof payload.message === 'string') {
            message = payload.message;
        }
    }
    if (!message) {
        // JSON 被截断时 parse 会失败，直接从原文里抠 message 文本
        const match = text.match(/"message"\s*:\s*"([\s\S]*?)(?:"|$)/);
        if (match && match[1]) {
            message = match[1];
        }
    }
    if (message) {
        const cleanMessage = message.replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim();
        if (cleanMessage) {
            let cleanPrefix = prefix.replace(/[:：]\s*$/, '').trim();
            if (!cleanPrefix) {
                return cleanMessage;
            }
            if (cleanMessage.indexOf(cleanPrefix) === 0 || cleanMessage.indexOf('上游') >= 0) {
                return cleanMessage;
            }
            return `${cleanPrefix}，${cleanMessage}`;
        }
    }
    let clean = text.replace(/\s+/g, ' ').trim();
    if (clean.length > 120) {
        clean = `${clean.slice(0, 120)}…`;
    }
    return clean;
}

/** 换号事件 → 页面行；去掉原始账号，统一脱敏成短号 */
const switchRows = computed(() => {
    const list = Array.isArray(detail.switches) ? detail.switches : [];
    const rows = [];
    let index = 0;
    for (const event of list) {
        if (!event) {
            continue;
        }
        const cause = textOf(event.cause);
        let causeLabel = '换号';
        let causeTone = 'warn';
        if (cause === 'failure') {
            causeLabel = '失败触发';
            causeTone = 'danger';
        } else if (cause === 'switch') {
            causeLabel = '主动换号';
            causeTone = 'warn';
        } else if (cause === 'activate' || cause === 'firstActivate') {
            causeLabel = '首次激活';
            causeTone = 'info';
        } else if (cause) {
            causeLabel = cause;
        }

        const fromProvider = textOf(event.fromProvider);
        const toProvider = textOf(event.provider);
        let fromProviderLabel = '';
        if (fromProvider) {
            fromProviderLabel = channelLabelOf(fromProvider);
        }
        const toProviderLabel = channelLabelOf(toProvider);

        const fromAccountRaw = textOf(event.fromAccount);
        const toAccountRaw = textOf(event.toAccount);
        let fromAccount = '';
        if (fromAccountRaw) {
            fromAccount = maskAccount(accountShort(fromAccountRaw));
        }
        let toAccount = '';
        if (toAccountRaw) {
            toAccount = maskAccount(accountShort(toAccountRaw));
        }
        let hasFrom = false;
        if (fromProvider || fromAccountRaw) {
            hasFrom = true;
        }

        let reason = textOf(event.reasonText);
        if (!reason) {
            reason = describeReason(event.reason);
        }

        let failStatusText = '';
        if (event.failStatus !== null && event.failStatus !== undefined && event.failStatus !== '') {
            const failStatus = Number(event.failStatus);
            if (Number.isFinite(failStatus)) {
                if (failStatus === 0) {
                    failStatusText = '连接失败';
                } else if (failStatus > 0) {
                    failStatusText = `上游 ${failStatus}`;
                }
            }
        }
        const failErrorFull = textOf(event.failError);
        const humanError = humanErrorOf(event.failError);
        let reasonLine = reason;
        if (humanError) {
            reasonLine = humanError;
        } else if (failStatusText && reason) {
            if (reason.indexOf('上游') >= 0 || reason.indexOf('连接') >= 0) {
                reasonLine = `${reason}（${failStatusText}）`;
            } else {
                reasonLine = `${failStatusText}，${reason}`;
            }
        } else if (!reasonLine) {
            reasonLine = failStatusText;
        }

        let modelText = textOf(event.toModel);
        const fromModel = textOf(event.fromModel);
        if (modelText && fromModel && fromModel !== modelText) {
            modelText = `${fromModel} → ${modelText}`;
        }
        if (!modelText) {
            modelText = textOf(event.poolModel);
        }

        let tierText = '';
        if (event.tier) {
            tierText = textOf(event.tier);
            const tierLabel = textOf(event.tierLabel);
            if (tierLabel) {
                tierText = `${tierText} ${tierLabel}`;
            }
        }

        const ts = numOf(event.ts);
        const attempt = numOf(event.attempt);
        const requestId = textOf(event.requestId);
        const tipParts = [fmtFullTime(ts)];
        if (requestId) {
            tipParts.push(`请求 ${requestId}`);
        }
        if (attempt > 0) {
            tipParts.push(`第 ${attempt} 次尝试`);
        }
        if (tierText) {
            tipParts.push(tierText);
        }
        if (failErrorFull) {
            tipParts.push(`错误原文：${failErrorFull}`);
        }
        rows.push({
            key: `${requestId}-${attempt}-${ts}-${index}`,
            ts,
            attempt,
            requestId,
            causeRaw: cause,
            reasonRaw: textOf(event.reason),
            failStatusRaw: textOf(event.failStatus),
            time: fmtClock(ts),
            fullTime: fmtFullTime(ts),
            causeLabel,
            causeTone,
            fromProvider,
            fromProviderLabel,
            toProvider,
            toProviderLabel,
            fromAccount,
            toAccount,
            hasFrom,
            reasonLine,
            modelText,
            tip: tipParts.join(' · ')
        });
        index += 1;
    }
    return rows;
});

/** 展开「同路线多次换号」明细的卡片 key 集合 */
const expandedSwitchKeys = ref(new Set());

function toggleSwitchGroup(key) {
    const next = new Set(expandedSwitchKeys.value);
    if (next.has(key)) {
        next.delete(key);
    } else {
        next.add(key);
    }
    expandedSwitchKeys.value = next;
}

/**
 * 换号卡片（合并视图）：
 * - 同一 requestId 的多条换号事件串成一条链（旧 → 新，如 Loomy → AMD → Genpilot）；
 * - 路线（起点渠道 → 终点渠道，串链则含中间渠道）+ 原因 + 模型相同的链合并成一张卡，
 *   显示 ×N 次与最近时间；卡片里点「展开明细」或悬停标题可看每次时间与请求号。
 */
const switchGroups = computed(() => {
    const rows = switchRows.value;
    if (rows.length === 0) {
        return [];
    }
    // 1) 按请求分组，同一请求的多次换号串成一条链
    const chainBuckets = [];
    const bucketByRequest = new Map();
    for (const row of rows) {
        if (!row.requestId) {
            chainBuckets.push({ rows: [row] });
            continue;
        }
        const bucket = bucketByRequest.get(row.requestId);
        if (bucket) {
            bucket.rows.push(row);
        } else {
            const created = { rows: [row] };
            bucketByRequest.set(row.requestId, created);
            chainBuckets.push(created);
        }
    }
    const chains = [];
    for (const bucket of chainBuckets) {
        const events = bucket.rows.slice().sort((left, right) => {
            if (left.ts !== right.ts) {
                return left.ts - right.ts;
            }
            return left.attempt - right.attempt;
        });
        const first = events[0];
        const last = events[events.length - 1];
        const steps = [];
        if (first.hasFrom) {
            steps.push({
                provider: first.fromProvider,
                label: first.fromProviderLabel,
                account: first.fromAccount
            });
        }
        for (const event of events) {
            steps.push({
                provider: event.toProvider,
                label: event.toProviderLabel,
                account: event.toAccount
            });
        }
        // 链路里只要有一跳是失败触发，就按「失败触发」标红
        let causeLabel = last.causeLabel;
        let causeTone = last.causeTone;
        for (const event of events) {
            if (event.causeRaw === 'failure') {
                causeLabel = '失败触发';
                causeTone = 'danger';
                break;
            }
        }
        const routeKey = steps.map(step => step.provider).join('>');
        const reasonKey = events.map(event => `${event.causeRaw}:${event.reasonRaw}:${event.failStatusRaw}`).join('|');
        const signature = `${routeKey}|${reasonKey}|${last.modelText}`;
        const tipText = events.map(event => event.tip).join(' ； ');
        chains.push({
            signature,
            ts: last.ts,
            time: last.time,
            fullTime: last.fullTime,
            causeLabel,
            causeTone,
            steps,
            reasonLine: last.reasonLine,
            modelText: last.modelText,
            requestId: last.requestId,
            attempt: last.attempt,
            eventCount: events.length,
            tip: tipText
        });
    }
    // 2) 同一路线（含原因、模型）的链合并成一张卡
    const groupByKey = new Map();
    const groups = [];
    for (const chain of chains) {
        let group = groupByKey.get(chain.signature);
        if (!group) {
            group = {
                key: chain.signature,
                ts: chain.ts,
                time: chain.time,
                fullTime: chain.fullTime,
                causeLabel: chain.causeLabel,
                causeTone: chain.causeTone,
                steps: chain.steps,
                reasonLine: chain.reasonLine,
                modelText: chain.modelText,
                count: 0,
                occurrences: [],
                tipLines: []
            };
            groupByKey.set(chain.signature, group);
            groups.push(group);
        }
        group.count += 1;
        group.tipLines.push(`${chain.time} 请求 ${shortRequestId(chain.requestId)}：${chain.reasonLine}`);
        let attemptLabel = '请求前换号';
        if (chain.attempt > 0) {
            attemptLabel = `第 ${chain.attempt} 次尝试`;
        }
        if (chain.eventCount > 1) {
            attemptLabel = `${attemptLabel} · 连换 ${chain.eventCount} 次`;
        }
        group.occurrences.push({
            key: `${chain.requestId}-${chain.ts}`,
            time: chain.time,
            fullTime: chain.fullTime,
            requestShort: shortRequestId(chain.requestId),
            attemptLabel,
            tip: chain.tip
        });
        if (chain.ts > group.ts) {
            group.ts = chain.ts;
            group.time = chain.time;
            group.fullTime = chain.fullTime;
            group.causeLabel = chain.causeLabel;
            group.causeTone = chain.causeTone;
            group.steps = chain.steps;
            group.reasonLine = chain.reasonLine;
            group.modelText = chain.modelText;
        }
    }
    for (const group of groups) {
        group.tip = group.tipLines.join('\n');
    }
    groups.sort((left, right) => right.ts - left.ts);
    return groups;
});

async function loadDetail(row) {
    if (!row) {
        return;
    }
    // 没有 sessionId 也没有 requestId 的旧流水无法定位换号，直接落空态，绝不请求无参接口拿全量流水冒充
    if (!row.sessionId && !row.requestId) {
        detailSeq += 1;
        detailInFlightKey = '';
        detail.key = row.key;
        detail.loading = false;
        detail.loaded = true;
        detail.error = '';
        detail.switches = [];
        detail.total = 0;
        detail.partial = false;
        detail.updatedAt = Date.now();
        return;
    }
    if (detailInFlightKey === row.key) {
        return;
    }
    detailSeq += 1;
    const seq = detailSeq;
    detailInFlightKey = row.key;
    detail.key = row.key;
    detail.loading = true;
    if (!detail.loaded || detail.key !== row.key) {
        detail.error = '';
    }
    const options = {};
    if (row.sessionId) {
        options.sessionId = row.sessionId;
    } else {
        options.requestId = row.requestId;
    }
    try {
        const payload = await fetchSessionSwitches(options);
        if (seq !== detailSeq) {
            return;
        }
        if (selectedKey.value !== row.key) {
            return;
        }
        const list = Array.isArray(payload?.switches) ? payload.switches : [];
        detail.switches = list;
        let total = numOf(payload?.total);
        if (total === 0 && list.length > 0) {
            total = list.length;
        }
        detail.total = total;
        detail.partial = payload?.partial === true;
        detail.loaded = true;
        detail.error = '';
        detail.updatedAt = Date.now();
    } catch (failure) {
        if (seq !== detailSeq) {
            return;
        }
        let message = '未知错误';
        if (failure && failure.message) {
            message = String(failure.message);
        }
        detail.error = message;
    } finally {
        if (seq === detailSeq) {
            detail.loading = false;
            detailInFlightKey = '';
        }
    }
}

function selectChain(row) {
    if (!row) {
        return;
    }
    if (selectedKey.value === row.key) {
        loadDetail(row);
        return;
    }
    selectedKey.value = row.key;
    selectedSnapshot.value = row;
    detail.key = row.key;
    detail.loading = true;
    detail.loaded = false;
    detail.error = '';
    detail.switches = [];
    detail.total = 0;
    detail.partial = false;
    detail.updatedAt = 0;
    loadDetail(row);
}

function closeDetail() {
    selectedKey.value = '';
    selectedSnapshot.value = null;
    copyState.value = 'idle';
    if (copyResetTimer) {
        clearTimeout(copyResetTimer);
        copyResetTimer = null;
    }
    detailSeq += 1;
    detailInFlightKey = '';
    detail.key = '';
    detail.loading = false;
    detail.loaded = false;
    detail.error = '';
    detail.switches = [];
    detail.total = 0;
    detail.partial = false;
    detail.updatedAt = 0;
}

function onKeydown(event) {
    if (event.key === 'Escape' && selectedKey.value) {
        closeDetail();
    }
}

// ── 取数 ────────────────────────────────────────────────────

/**
 * 档位 id → 中文名：链路卡片显示档位用（t1 小请求）。
 * 只读路由配置的 tiers；读不到保留现有映射，卡片只显示档位 id，不拦链路读数。
 */
async function loadTierLabels() {
    try {
        const payload = await fetchConfig();
        let tiers = null;
        if (payload && payload.routing) {
            tiers = payload.routing.tiers;
        }
        const map = {};
        if (Array.isArray(tiers)) {
            for (const tier of tiers) {
                if (!tier) {
                    continue;
                }
                const id = textOf(tier.id);
                const label = textOf(tier.label);
                if (id && label) {
                    map[id] = label;
                }
            }
        }
        tierLabels.value = map;
    } catch (failure) {
        // 配置接口失败不动现有映射：档位只显示 id
    }
}

/** 快节奏读数（5 秒）：请求流水 + 可用渠道；抽屉打开时顺带刷新该链路换号明细 */
async function pullFast() {
    if (fastInFlight) {
        return;
    }
    fastInFlight = true;
    try {
        const [requestData, availabilityData] = await Promise.all([
            fetchRequests(240),
            fetchAvailability().catch(() => null)
        ]);
        requests.value = Array.isArray(requestData?.requests) ? requestData.requests : [];
        // 会话标题映射：接口没给就按空表处理，大屏第一列回退 sessionId 短码
        let titleMap = {};
        if (requestData && requestData.sessionTitles && typeof requestData.sessionTitles === 'object') {
            titleMap = requestData.sessionTitles;
        }
        sessionTitles.value = titleMap;
        // 会话标题同步状态：接口没给（旧版 Router）按未连接处理，不编造
        let titleStatus = null;
        if (requestData && requestData.sessionTitleStatus && typeof requestData.sessionTitleStatus === 'object') {
            titleStatus = requestData.sessionTitleStatus;
        }
        sessionTitleStatus.value = titleStatus;
        if (availabilityData) {
            availability.value = availabilityData;
        }
        updatedAt.value = Date.now();
        error.value = '';
        nextTick(updateAvailFade);
        if (selectedKey.value) {
            const current = selectedChain.value;
            if (current) {
                loadDetail(current);
            }
        }
    } catch (failure) {
        let message = '读取失败';
        if (failure && failure.message) {
            message = String(failure.message);
        }
        error.value = message;
    } finally {
        fastInFlight = false;
    }
}

/** 慢节奏读数（15 秒）：今日换号次数按会话汇总 + 换号锁 / 会话锁读数（status） */
async function pullSlow() {
    if (slowInFlight) {
        return;
    }
    slowInFlight = true;
    try {
        const [monitorData, statusData] = await Promise.all([
            fetchMonitor().catch(() => null),
            fetchStatus().catch(() => null)
        ]);
        // 换号次数读不到保留上一次读数，不占顶带红条
        if (monitorData) {
            monitor.value = monitorData;
        }
        // 锁读数同样：读不到保留上一次读数，不占顶带红条（status 的锁字段没读到过时不画汇总，不写 0）
        if (statusData) {
            if (Array.isArray(statusData.channels)) {
                statusChannels.value = statusData.channels;
            }
            if (Array.isArray(statusData.sessionBindings)) {
                sessionBindings.value = statusData.sessionBindings;
            }
            statusLoaded.value = true;
        }
    } finally {
        slowInFlight = false;
    }
}

async function pullAll() {
    await Promise.all([pullFast(), pullSlow()]);
}

onMounted(() => {
    // 独立入口没有外壳帮忙预热渠道标签与图标：本页自己拉一次
    ensureChannelMeta();
    ensureIcons().catch(() => {
        // 图标拉不到只退回首字母色块，不影响读数
    });
    loadTierLabels();
    pullAll();
    fastTimer = setInterval(pullFast, FAST_MS);
    slowTimer = setInterval(pullSlow, SLOW_MS);
    clockTimer = setInterval(() => {
        clock.value = Date.now();
    }, 1000);
    window.addEventListener('keydown', onKeydown);
    window.addEventListener('resize', updateAvailFade);
    nextTick(updateAvailFade);
});

onBeforeUnmount(() => {
    clearInterval(fastTimer);
    clearInterval(slowTimer);
    clearInterval(clockTimer);
    if (spotlightTimer) {
        clearTimeout(spotlightTimer);
        spotlightTimer = null;
    }
    if (copyResetTimer) {
        clearTimeout(copyResetTimer);
        copyResetTimer = null;
    }
    window.removeEventListener('keydown', onKeydown);
    window.removeEventListener('resize', updateAvailFade);
});
</script>

<template>
    <div class="cs-page">
        <!-- 背景：柔和光晕 + 网格，静态不发散 -->
        <div class="cs-bg" aria-hidden="true">
            <span class="cs-blob is-a"></span>
            <span class="cs-blob is-b"></span>
            <span class="cs-blob is-c"></span>
            <span class="cs-grid"></span>
        </div>

        <!-- ══ 顶带 ══════════════════════════════════════════ -->
        <header class="cs-top">
            <div class="cs-brand">
                <span class="cs-brand-mark">A2</span>
                <div class="cs-brand-text">
                    <strong>链路大屏</strong>
                    <small>实时链路 · 可用渠道</small>
                </div>
            </div>

            <div class="cs-clock">
                <strong>{{ clockText }}</strong>
                <span>{{ dateText }}</span>
            </div>

            <div class="cs-top-facts">
                <span class="cs-fact cs-live-pill" :class="`is-${liveState.tone}`" :title="liveState.tip">
                    <i class="cs-pulse" :class="`is-${liveState.tone}`"></i>{{ liveState.text }}
                </span>
                <div class="cs-top-stats">
                    <div class="cs-stat">
                        <span>今日换号</span>
                        <b>{{ switchCountTextOf(todaySwitchCount) }}</b>
                    </div>
                    <button
                        type="button"
                        class="cs-stat is-clickable"
                        :class="{ 'is-lit-warn': spotlightKind === 'switch' }"
                        :title="`${lockSummaryTip}\n点击在右栏定位带换号锁的渠道（再点一次或 5 秒后取消高亮）`"
                        @click="toggleLockSpotlight('switch')"
                    >
                        <span>换号锁</span>
                        <b class="is-warn-text">{{ switchLockCountText }}</b>
                    </button>
                    <button
                        type="button"
                        class="cs-stat is-clickable"
                        :class="{ 'is-lit-purple': spotlightKind === 'session' }"
                        :title="`${lockSummaryTip}\n点击在右栏定位绑定会话锁的渠道（再点一次或 5 秒后取消高亮）`"
                        @click="toggleLockSpotlight('session')"
                    >
                        <span>会话锁</span>
                        <b class="is-purple-text">{{ sessionLockCountText }}</b>
                    </button>
                </div>
            </div>
        </header>

        <!-- ══ 主体：左实时链路 / 右可用渠道 ══════════════════ -->
        <main class="cs-main">
            <!-- 实时链路 -->
            <section class="cs-panel cs-chain-panel">
                <header class="cs-panel-head">
                    <div class="cs-panel-title">
                        <span class="cs-panel-icon">
                            <svg viewBox="0 0 24 24" aria-hidden="true">
                                <path d="M5 7h5v5H5zM14 5h5v5h-5zM14 14h5v5h-5z" />
                                <path class="is-line" d="M10 9.5h4M16.5 10v4M10 16.5h4" />
                            </svg>
                        </span>
                        <div>
                            <h2>实时链路</h2>
                            <p>会话标题 → 请求 → 渠道 · 点击查看该链路全部换号</p>
                        </div>
                    </div>
                    <div class="cs-panel-head-right">
                        <span class="cs-title-conn" :class="`is-${titleSyncState.tone}`" :title="titleSyncState.tip">
                            <i class="cs-title-conn-dot"></i>{{ titleSyncState.text }}
                        </span>
                        <div class="cs-panel-meta">{{ chainSummary }}</div>
                    </div>
                </header>

                <div class="cs-chain-list">
                    <button
                        v-for="row in chainRows"
                        :key="row.key"
                        class="cs-chain-card"
                        :class="[`is-${row.tone}`, { 'is-active': row.key === selectedKey }]"
                        :title="row.tip"
                        @click="selectChain(row)"
                    >
                        <span class="cs-chain-rail"></span>
                        <span class="cs-chain-id">
                            <span class="cs-chain-session">
                                <i class="cs-dot" :class="`is-${row.tone}`"></i>
                                <em :class="{ 'is-named': row.hasTitle }" :title="row.tip">{{ row.title }}</em>
                            </span>
                            <span class="cs-chain-time">{{ row.time }} · {{ agoTextOf(row.lastAt) }}</span>
                        </span>
                        <span class="cs-chain-metrics">
                            <span class="cs-metric">
                                <b>{{ fmtInt(row.requests) }}</b>
                                <small>请求</small>
                            </span>
                            <span class="cs-metric" :class="{ 'is-sub': row.attempts === row.requests }">
                                <b>{{ fmtInt(row.attempts) }}</b>
                                <small>尝试</small>
                            </span>
                            <span class="cs-metric is-token" :title="`Token 合计 ${fmtInt(row.tokens)}`">
                                <b>{{ row.tokenText }}</b>
                                <small>Token</small>
                            </span>
                        </span>
                        <span class="cs-chain-center">
                            <span class="cs-chain-pairs">
                                <span
                                    v-for="pair in row.pairs"
                                    :key="pair.key"
                                    class="cs-pair-chip"
                                    :class="{ 'is-latest': pair.isLatest }"
                                    :title="pair.tip"
                                >
                                    <span class="cs-pair-channel">
                                        <ProviderLogo :provider="pair.provider" :label="pair.providerLabel" :size="13" :radius="3" />
                                        <em>{{ pair.providerLabel }}</em>
                                    </span>
                                    <span class="cs-pair-sep">·</span>
                                    <span class="cs-pair-model">{{ pair.modelLabel }}</span>
                                    <b v-if="pair.count > 1" class="cs-pair-count">×{{ pair.count }}</b>
                                    <span v-if="pair.isLatest" class="cs-pair-latest"><i></i>当前</span>
                                </span>
                                <span v-if="row.pairs.length === 0" class="cs-more-chip">—</span>
                            </span>
                            <span class="cs-chain-subline">
                                <span class="cs-sub-account" :title="`当前账号（脱敏）：${row.lastAccountText}`">账号 {{ row.lastAccountText }}</span>
                                <span class="cs-sub-sep">·</span>
                                <span class="cs-sub-tier" :title="row.tierTip">档位 <b>{{ row.tierText }}</b></span>
                                <span class="cs-sub-sep">·</span>
                                <span class="cs-sub-usage" :title="row.contextTip">上下文 <b>{{ row.contextText }}</b></span>
                                <span class="cs-sub-sep">·</span>
                                <span class="cs-sub-usage" :title="row.outputTip">输出 <b>{{ row.outputText }}</b></span>
                                <span class="cs-sub-sep">·</span>
                                <span class="cs-sub-cost">最近耗时 <b>{{ row.lastDurationText }}</b></span>
                            </span>
                        </span>
                        <span class="cs-chain-side">
                            <span class="cs-side-top">
                                <span class="cs-switch-badge" :class="{ 'is-zero': row.switchCount === 0 }">
                                    换号 {{ row.switchCountText }}
                                </span>
                                <span class="cs-chain-result" :class="`is-${row.tone}`">{{ row.resultText }}</span>
                            </span>
                            <span class="cs-side-bottom">
                                <span
                                    v-if="chainSessionLockText(row)"
                                    class="cs-session-lock"
                                    :title="chainSessionLockTip(row)"
                                >{{ chainSessionLockFamilyText(row) }} · {{ chainSessionLockText(row) }}</span>
                                <span class="cs-chain-chevron" aria-hidden="true">›</span>
                            </span>
                        </span>
                    </button>
                    <div v-if="chainList.length === 0" class="cs-empty">
                        <strong>还没有会话流水</strong>
                        <span>等第一笔请求进来后这里会出现链路</span>
                    </div>
                </div>

                <div v-if="pulseView.bars.length > 0" class="cs-pulse-strip">
                    <div class="cs-pulse-main">
                        <div class="cs-pulse-head">
                            <span class="cs-pulse-title">实时请求脉搏</span>
                            <span class="cs-pulse-sub">近 {{ pulseView.countText }} 次尝试 · 柱高代表耗时 · 点柱看换号</span>
                        </div>
                        <div class="cs-pulse-track">
                            <button
                                v-for="bar in pulseView.bars"
                                :key="bar.key"
                                type="button"
                                class="cs-pulse-bar"
                                :class="[`is-${bar.tone}`, { 'is-clickable': bar.clickable }]"
                                :style="{ height: bar.height }"
                                :title="bar.tip"
                                @click="onPulseClick(bar)"
                            ></button>
                        </div>
                        <div class="cs-pulse-axis">
                            <span>较早</span>
                            <span>最新</span>
                        </div>
                    </div>
                    <div class="cs-pulse-stats">
                        <div class="cs-pstat">
                            <b class="is-ok">{{ pulseView.okRateText }}</b>
                            <span>成功率</span>
                        </div>
                        <div class="cs-pstat">
                            <b :class="pulseView.failClass">{{ pulseView.failText }}</b>
                            <span>未成功</span>
                        </div>
                        <div class="cs-pstat">
                            <b>{{ pulseView.avgDurationText }}</b>
                            <span>均耗时</span>
                        </div>
                    </div>
                </div>

                <footer class="cs-panel-foot">
                    <span>新会话置顶 · 老会话位置固定不跳 · 超过 20 分钟无新请求排到最后 · 点击卡片看当日换号</span>
                    <span class="cs-panel-foot-right">共 {{ fmtInt(chainList.length) }} 条链路</span>
                </footer>
            </section>

            <!-- 可用渠道 -->
            <aside class="cs-panel cs-avail-panel">
                <header class="cs-panel-head">
                    <div class="cs-panel-title">
                        <span class="cs-panel-icon is-avail">
                            <svg viewBox="0 0 24 24" aria-hidden="true">
                                <path d="M12 3l7 4v5c0 4.4-2.9 7.4-7 9-4.1-1.6-7-4.6-7-9V7l7-4z" />
                                <path class="is-line" d="M8.7 12.1l2.2 2.2 4.4-4.4" />
                            </svg>
                        </span>
                        <div>
                            <h2>可用渠道</h2>
                            <p>此刻能立刻接单的渠道 · 纯文本小请求口径</p>
                        </div>
                    </div>
                    <div
                        class="cs-avail-summary"
                        :class="`is-${availabilityTone}`"
                        :title="availabilityTip"
                    >
                        <span class="cs-avail-big">{{ availableText }}</span>
                        <span class="cs-avail-total">/ {{ totalText }}</span>
                    </div>
                </header>

                <div class="cs-avail-meter">
                    <div class="cs-avail-meter-track">
                        <span class="cs-avail-meter-fill" :class="`is-${availabilityTone}`" :style="{ width: availabilityBarWidth }"></span>
                    </div>
                    <div class="cs-avail-meter-scale">
                        <span>第一梯队可用率 <b>{{ availabilityRateText }}</b></span>
                        <span>候选 / 备选不计入分母</span>
                    </div>
                </div>

                <div class="cs-avail-scroll">
                    <ul ref="availListEl" class="cs-avail-list" @scroll.passive="updateAvailFade">
                        <template v-for="group in availabilityGroups" :key="group.key">
                            <li class="cs-avail-group-head" :class="`is-${group.tone}`">
                                <span class="cs-group-label">
                                    <i class="cs-dot" :class="`is-${group.tone}`"></i>{{ group.label }}
                                </span>
                                <span class="cs-group-count">{{ group.countText }}</span>
                            </li>
                            <li
                                v-for="row in group.items"
                                :key="row.key"
                                class="cs-avail-row"
                                :class="[`is-${row.state}`, { 'is-spotlight': isRowSpotlighted(row) }]"
                                :title="row.tip"
                            >
                                <span class="cs-avail-logo">
                                    <ProviderLogo :provider="row.family" :label="row.label" :size="16" :radius="5" />
                                </span>
                                <span class="cs-avail-main">
                                    <span class="cs-avail-name-line">
                                        <em>{{ row.label }}</em>
                                        <span class="cs-state" :class="`is-${row.tone}`">
                                            <i class="cs-dot" :class="`is-${row.tone}`"></i>{{ row.stateLabel }}
                                        </span>
                                    </span>
                                    <span class="cs-avail-sub" :class="{ 'is-reason': row.state === 'blocked' }">
                                        <template v-if="row.state !== 'blocked'">{{ row.modelText }}</template>
                                        <template v-else>{{ row.reasonText }}</template>
                                    </span>
                                    <span v-if="row.lockChips.length > 0" class="cs-avail-locks">
                                        <span
                                            v-for="chip in row.lockChips"
                                            :key="chip.key"
                                            class="cs-lock-chip"
                                            :class="chip.cls"
                                            :title="chip.tip"
                                        >{{ chip.text }}</span>
                                    </span>
                                </span>
                                <span class="cs-avail-count" title="当前通过全部门卫、能立刻接单的可用账号数（不可用时不写 0，画「—」）">
                                    <b>{{ row.accountsText }}</b>
                                    <small>可用号</small>
                                </span>
                            </li>
                        </template>
                        <li v-if="availabilityRows.length === 0" class="cs-empty">
                            <strong>还没读到可用渠道读数</strong>
                            <span>接口返回后这里会自动出现渠道表</span>
                        </li>
                    </ul>
                    <div v-if="availHasMore" class="cs-scroll-fade" aria-hidden="true"></div>
                </div>

                <!-- 梯队简报：候选 / 备选 / 不可用计数与原因固定摊在底部，不用滚动翻找 -->
                <div v-if="availBriefGroups.length > 0" class="cs-avail-brief">
                    <div
                        v-for="brief in availBriefGroups"
                        :key="brief.key"
                        class="cs-brief-item"
                        :class="`is-${brief.tone}`"
                    >
                        <div class="cs-brief-head">
                            <span class="cs-brief-title">{{ brief.title }}</span>
                            <b class="cs-brief-count">{{ brief.countText }}</b>
                        </div>
                        <p v-for="(line, lineIndex) in brief.lines" :key="lineIndex" class="cs-brief-line">{{ line }}</p>
                    </div>
                </div>

                <footer class="cs-panel-foot">
                    <span>与选路共用同一套门卫</span>
                    <span class="cs-panel-foot-right">候选 / 备选单独计</span>
                </footer>
            </aside>
        </main>

        <!-- ══ 链路换号抽屉 ════════════════════════════════════ -->
        <transition name="cs-fade">
            <div v-if="selectedChain" class="cs-drawer-mask" @click="closeDetail"></div>
        </transition>
        <transition name="cs-slide">
            <aside v-if="selectedChain" class="cs-drawer">
                <header class="cs-drawer-head">
                    <div class="cs-drawer-title">
                        <div class="cs-drawer-kicker-row">
                            <span class="cs-drawer-kicker">链路换号明细</span>
                            <span v-if="selectedSessionLockText" class="cs-session-lock">
                                {{ chainSessionLockFamilyText(selectedChain) }} · {{ selectedSessionLockText }}
                            </span>
                        </div>
                        <div class="cs-drawer-heading">
                            <h3 :title="selectedChain.tip">{{ selectedChain.title }}</h3>
                            <button
                                v-if="selectedChain.full"
                                type="button"
                                class="cs-copy-btn"
                                :class="{ 'is-copied': copyState === 'ok', 'is-failed': copyState === 'fail' }"
                                :title="`复制完整标识：${selectedChain.full}`"
                                @click="copySessionId"
                            >
                                <template v-if="copyState === 'ok'">已复制</template>
                                <template v-else-if="copyState === 'fail'">请点下方全选复制</template>
                                <template v-else>复制 ID</template>
                            </button>
                        </div>
                        <div class="cs-drawer-meta">
                            <span>请求 <b>{{ fmtInt(selectedChain.requests) }}</b></span>
                            <span v-if="selectedChain.attempts > selectedChain.requests">尝试 <b>{{ fmtInt(selectedChain.attempts) }}</b></span>
                            <span>换号 <b>{{ detailCountText }}</b></span>
                            <span>涉及请求 <b>{{ detailRequestCountText }}</b></span>
                            <span>Token <b>{{ selectedChain.tokenText }}</b></span>
                            <span v-if="selectedSpanText">时段 <b>{{ selectedSpanText }}</b></span>
                        </div>
                        <div v-if="selectedChain.full" class="cs-drawer-fullid" title="点击即可全选，按 Ctrl+C 复制">
                            {{ selectedChain.full }}
                        </div>
                    </div>
                    <button class="cs-drawer-close" type="button" aria-label="关闭换号明细" @click="closeDetail">
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M6 6l12 12M18 6L6 18" />
                        </svg>
                    </button>
                </header>

                <div class="cs-drawer-body">
                    <div v-if="detailErrorText" class="cs-drawer-alert">{{ detailErrorText }}</div>

                    <div v-if="!detail.loaded && detail.loading" class="cs-detail-skeleton">
                        <div v-for="row in 3" :key="row" class="cs-skeleton-card"></div>
                    </div>

                    <div v-else-if="detail.loaded && switchRows.length === 0" class="cs-empty is-large">
                        <strong>这条链路今天还没有换号</strong>
                        <span>请求都落在同一个号上，或者换号流水还没产生</span>
                    </div>

                    <ol v-else class="cs-timeline">
                        <li
                            v-for="item in switchGroups"
                            :key="item.key"
                            class="cs-event"
                            :class="`is-${item.causeTone}`"
                        >
                            <span class="cs-event-node"><i></i></span>
                            <article class="cs-event-card" :title="item.tip">
                                <header class="cs-event-head">
                                    <span class="cs-event-time" :title="item.fullTime">{{ item.time }}</span>
                                    <span class="cs-event-cause" :class="`is-${item.causeTone}`">{{ item.causeLabel }}</span>
                                    <span v-if="item.count > 1" class="cs-event-count">×{{ item.count }}</span>
                                    <span v-if="item.steps.length > 2" class="cs-event-chain">连换 {{ item.steps.length - 1 }} 次</span>
                                </header>

                                <div class="cs-event-route">
                                    <template v-for="(step, stepIndex) in item.steps" :key="`${step.provider}-${stepIndex}`">
                                        <span
                                            v-if="stepIndex > 0"
                                            class="cs-event-arrow"
                                            aria-hidden="true"
                                        >
                                            <svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
                                        </span>
                                        <span class="cs-event-endpoint" :class="{ 'is-to': stepIndex === item.steps.length - 1 }">
                                            <ProviderLogo
                                                :provider="step.provider"
                                                :label="step.label"
                                                :size="16"
                                                :radius="4"
                                            />
                                            <em>{{ step.label }}</em>
                                            <small v-if="step.account">({{ step.account }})</small>
                                        </span>
                                    </template>
                                </div>

                                <div class="cs-event-line">
                                    <span class="cs-event-line-label">原因</span>
                                    <span class="cs-event-line-text is-reason">{{ item.reasonLine }}</span>
                                </div>
                                <div v-if="item.modelText" class="cs-event-line">
                                    <span class="cs-event-line-label">模型</span>
                                    <span class="cs-event-line-text">{{ item.modelText }}</span>
                                </div>

                                <div v-if="item.count > 1" class="cs-event-occurrences">
                                    <button
                                        class="cs-event-toggle"
                                        type="button"
                                        @click="toggleSwitchGroup(item.key)"
                                    >
                                        <span v-if="expandedSwitchKeys.has(item.key)">收起明细</span>
                                        <span v-else>展开 {{ item.count }} 次明细</span>
                                    </button>
                                    <ul v-if="expandedSwitchKeys.has(item.key)" class="cs-occurrence-list">
                                        <li
                                            v-for="one in item.occurrences"
                                            :key="one.key"
                                            class="cs-occurrence"
                                            :title="one.tip"
                                        >
                                            <span class="cs-occurrence-time">{{ one.time }}</span>
                                            <span class="cs-occurrence-request">{{ one.requestShort }}</span>
                                            <span class="cs-occurrence-attempt">{{ one.attemptLabel }}</span>
                                        </li>
                                    </ul>
                                </div>
                            </article>
                        </li>
                    </ol>
                </div>

                <footer class="cs-drawer-foot">
                    <span>{{ detailFooterText }}</span>
                    <span v-if="detail.partial" class="cs-partial">流水文件过大，仅部分记录</span>
                    <span v-if="detail.updatedAt > 0">更新于 {{ detailUpdatedText }}</span>
                </footer>
            </aside>
        </transition>
    </div>
</template>

<style scoped>
/* ══ 链路大屏配色与基线 ═════════════════════════════════════
   独立入口只加载 screen.css（视口归零 / 禁滚动 / 浅底），本页变量与布局全在这里。 */

.cs-page {
    --cs-bg: #f2f5fb;
    --cs-panel: rgba(255, 255, 255, 0.88);
    --cs-panel-solid: #ffffff;
    --cs-line: rgba(15, 23, 42, 0.08);
    --cs-line-strong: rgba(15, 23, 42, 0.14);
    --cs-text: #0f172a;
    --cs-text-soft: #334155;
    --cs-muted: #64748b;
    --cs-faint: #94a3b8;
    --cs-brand: #4f46e5;
    --cs-brand-2: #0ea5e9;
    --cs-brand-soft: rgba(79, 70, 229, 0.1);
    --cs-ok: #059669;
    --cs-ok-soft: rgba(5, 150, 105, 0.1);
    --cs-warn: #b45309;
    --cs-warn-soft: rgba(180, 83, 9, 0.1);
    --cs-danger: #dc2626;
    --cs-danger-soft: rgba(220, 38, 38, 0.1);
    --cs-info: #0284c7;
    --cs-info-soft: rgba(2, 132, 199, 0.1);
    --font-mono: "JetBrains Mono", "Consolas", "SFMono-Regular", Menlo, monospace;

    position: relative;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    gap: clamp(10px, 1.2vh, 18px);
    height: 100vh;
    padding: clamp(12px, 1.4vh, 22px) clamp(14px, 1.6vw, 30px) clamp(14px, 1.8vh, 26px);
    overflow: hidden;
    background: var(--cs-bg);
    color: var(--cs-text);
    font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
    -webkit-font-smoothing: antialiased;
}

/* ── 背景装饰 ───────────────────────────────────────────── */
.cs-bg {
    position: absolute;
    inset: 0;
    overflow: hidden;
    pointer-events: none;
}

.cs-bg::before {
    position: absolute;
    inset: 0;
    background: linear-gradient(
        128deg,
        #eef2ff 0%,
        #f3f6fc 32%,
        #e8f5fe 58%,
        #f5f0ff 82%,
        #f3f6fc 100%
    );
    content: "";
}

.cs-blob {
    position: absolute;
    border-radius: 50%;
    filter: blur(76px);
    opacity: 0.32;
    animation: cs-blob-float 18s ease-in-out infinite alternate;
}

.cs-blob.is-a {
    top: -16%;
    left: -6%;
    width: 42vw;
    height: 42vw;
    background: radial-gradient(circle, rgba(99, 102, 241, 0.5), transparent 68%);
}

.cs-blob.is-b {
    top: -22%;
    right: -8%;
    width: 38vw;
    height: 38vw;
    background: radial-gradient(circle, rgba(14, 165, 233, 0.45), transparent 68%);
    animation-delay: -6s;
}

.cs-blob.is-c {
    bottom: -30%;
    left: 34%;
    width: 46vw;
    height: 46vw;
    background: radial-gradient(circle, rgba(168, 85, 247, 0.32), transparent 70%);
    animation-delay: -12s;
}

@keyframes cs-blob-float {
    from {
        transform: translate3d(0, 0, 0) scale(1);
    }
    to {
        transform: translate3d(2.5vw, 2vh, 0) scale(1.06);
    }
}

.cs-grid {
    position: absolute;
    inset: 0;
    background-image:
        linear-gradient(rgba(15, 23, 42, 0.026) 1px, transparent 1px),
        linear-gradient(90deg, rgba(15, 23, 42, 0.026) 1px, transparent 1px);
    background-size: 52px 52px;
    mask-image: radial-gradient(ellipse at 50% 0%, #000 18%, transparent 82%);
}

/* ── 顶带 ───────────────────────────────────────────────── */
.cs-top {
    position: relative;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: clamp(14px, 1.8vw, 32px);
    min-width: 0;
    padding-bottom: clamp(8px, 1vh, 14px);
    border-bottom: 1px solid var(--cs-line);
}

.cs-brand {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
}

.cs-brand-mark {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
    width: clamp(34px, 2.7vw, 46px);
    height: clamp(34px, 2.7vw, 46px);
    border-radius: 13px;
    background: linear-gradient(135deg, #6366f1, #0ea5e9);
    color: #fff;
    font-size: clamp(13px, 1vw, 17px);
    font-weight: 700;
    letter-spacing: 0.04em;
    box-shadow: 0 10px 24px -10px rgba(79, 70, 229, 0.65);
}

.cs-brand-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    line-height: 1.25;
}

.cs-brand-text strong {
    font-size: clamp(16px, 1.25vw, 22px);
    font-weight: 700;
    letter-spacing: 0.02em;
}

.cs-brand-text small {
    color: var(--cs-faint);
    font-size: clamp(10px, 0.72vw, 12px);
}

.cs-clock {
    display: flex;
    align-items: baseline;
    gap: 12px;
    min-width: 0;
}

.cs-clock strong {
    font-family: var(--font-mono);
    font-size: clamp(26px, 2.4vw, 44px);
    font-weight: 600;
    line-height: 1;
    letter-spacing: 0.02em;
    color: #0f172a;
    font-variant-numeric: tabular-nums;
}

.cs-clock span {
    color: var(--cs-muted);
    font-size: clamp(10px, 0.78vw, 13px);
    white-space: nowrap;
}

.cs-top-facts {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: clamp(8px, 1vw, 16px);
    min-width: 0;
    margin-left: auto;
    overflow: hidden;
}

.cs-fact {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border: 1px solid var(--cs-line);
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.62);
    color: var(--cs-muted);
    font-size: clamp(10px, 0.74vw, 12.5px);
    line-height: 1.2;
    white-space: nowrap;
    backdrop-filter: blur(8px);
}

.cs-fact b {
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.cs-live-pill {
    padding: 6px 12px;
    font-weight: 600;
    letter-spacing: 0.01em;
}

.cs-fact.is-ok {
    color: var(--cs-ok);
    border-color: rgba(5, 150, 105, 0.24);
    background: rgba(5, 150, 105, 0.1);
}

.cs-fact.is-warn {
    color: var(--cs-warn);
    border-color: rgba(180, 83, 9, 0.26);
    background: var(--cs-warn-soft);
}

.cs-fact.is-muted {
    color: var(--cs-muted);
    border-color: var(--cs-line-strong);
    background: rgba(100, 116, 139, 0.08);
}

.cs-fact.is-danger {
    color: var(--cs-danger);
    border-color: rgba(220, 38, 38, 0.24);
    background: var(--cs-danger-soft);
}

/* 顶带统计分段条：三格共用一张白卡，读不到显示「—」不隐藏，避免顶带忽宽忽窄 */
.cs-top-stats {
    display: inline-flex;
    align-items: stretch;
    padding: 2px;
    border: 1px solid var(--cs-line);
    border-radius: 13px;
    background: rgba(255, 255, 255, 0.82);
    box-shadow: 0 6px 16px -14px rgba(15, 23, 42, 0.35);
    backdrop-filter: blur(10px);
}

.cs-stat {
    display: inline-flex;
    align-items: baseline;
    gap: 7px;
    padding: 5px 12px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: var(--cs-muted);
    font: inherit;
    font-size: clamp(11px, 0.78vw, 12.5px);
    line-height: 1.2;
    white-space: nowrap;
}

.cs-stat + .cs-stat {
    position: relative;
}

.cs-stat + .cs-stat::before {
    position: absolute;
    top: 7px;
    bottom: 7px;
    left: 0;
    width: 1px;
    background: var(--cs-line);
    content: "";
}

.cs-stat b {
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-size: clamp(13px, 0.98vw, 16px);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
}

.cs-stat b.is-warn-text {
    color: #b45309;
}

.cs-stat b.is-purple-text {
    color: #6d28d9;
}

.cs-stat.is-clickable {
    appearance: none;
    cursor: pointer;
    transition: background 0.18s ease, box-shadow 0.18s ease;
}

.cs-stat.is-clickable:hover {
    background: rgba(79, 70, 229, 0.07);
}

.cs-stat.is-clickable:focus-visible {
    outline: 2px solid rgba(79, 70, 229, 0.5);
    outline-offset: -1px;
}

.cs-stat.is-clickable.is-lit-warn {
    background: var(--cs-warn-soft);
    box-shadow: inset 0 0 0 1px rgba(245, 158, 11, 0.35);
}

.cs-stat.is-clickable.is-lit-purple {
    background: rgba(124, 58, 237, 0.1);
    box-shadow: inset 0 0 0 1px rgba(124, 58, 237, 0.32);
}

.cs-pulse {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--cs-ok);
    box-shadow: 0 0 0 4px rgba(5, 150, 105, 0.16);
    animation: cs-pulse 1.8s ease-in-out infinite;
}

.cs-pulse.is-warn {
    background: #f59e0b;
    box-shadow: 0 0 0 4px rgba(245, 158, 11, 0.16);
}

.cs-pulse.is-danger {
    background: var(--cs-danger);
    box-shadow: 0 0 0 4px rgba(220, 38, 38, 0.16);
    animation: none;
}

.cs-pulse.is-muted {
    background: var(--cs-faint);
    box-shadow: 0 0 0 4px rgba(148, 163, 184, 0.16);
    animation: none;
}

@keyframes cs-pulse {
    0%, 100% {
        opacity: 1;
        transform: scale(1);
    }
    50% {
        opacity: 0.55;
        transform: scale(0.82);
    }
}

/* ── 主体两栏 ───────────────────────────────────────────── */
.cs-main {
    position: relative;
    z-index: 1;
    display: grid;
    grid-template-columns: minmax(0, 1.72fr) minmax(340px, 0.92fr);
    gap: clamp(12px, 1.2vw, 20px);
    min-height: 0;
}

.cs-panel {
    position: relative;
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
    border: 1px solid rgba(255, 255, 255, 0.92);
    border-radius: 18px;
    background: var(--cs-panel);
    box-shadow:
        0 1px 0 rgba(255, 255, 255, 0.95) inset,
        0 0 0 1px rgba(15, 23, 42, 0.03),
        0 20px 44px -26px rgba(30, 41, 59, 0.38);
    backdrop-filter: blur(18px);
}

.cs-panel::before {
    position: absolute;
    top: 0;
    right: 0;
    left: 0;
    height: 3px;
    background: linear-gradient(90deg, #6366f1, #0ea5e9 52%, #14b8a6);
    content: "";
}

.cs-avail-panel::before {
    background: linear-gradient(90deg, #10b981, #14b8a6 52%, #0ea5e9);
}

.cs-panel-head {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 14px;
    padding: clamp(12px, 1.3vh, 18px) clamp(16px, 1.4vw, 24px) clamp(10px, 1.1vh, 14px);
    border-bottom: 1px solid var(--cs-line);
}

.cs-panel-title {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
}

.cs-panel-icon {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 12px;
    background: linear-gradient(135deg, rgba(79, 70, 229, 0.14), rgba(14, 165, 233, 0.12));
    color: var(--cs-brand);
}

.cs-panel-icon.is-avail {
    background: linear-gradient(135deg, rgba(5, 150, 105, 0.14), rgba(14, 165, 233, 0.12));
    color: var(--cs-ok);
}

.cs-panel-icon svg {
    width: 21px;
    height: 21px;
    fill: currentColor;
}

.cs-panel-icon svg .is-line {
    fill: none;
    stroke: currentColor;
    stroke-width: 1.7;
    stroke-linecap: round;
    stroke-linejoin: round;
}

.cs-panel-title h2 {
    margin: 0;
    font-size: clamp(15px, 1.12vw, 19px);
    font-weight: 700;
    letter-spacing: 0.01em;
}

.cs-panel-title p {
    margin: 3px 0 0;
    color: var(--cs-muted);
    font-size: clamp(10.5px, 0.74vw, 12px);
    white-space: nowrap;
}

.cs-panel-head-right {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
    min-width: 0;
}

/* 会话标题连接状态：一眼能看出 ZCode 钩子 → 日报管家 → Router 这条链在不在用 */
.cs-title-conn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    border: 1px solid var(--cs-line);
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.7);
    color: var(--cs-muted);
    font-size: clamp(10px, 0.7vw, 12px);
    font-weight: 600;
    white-space: nowrap;
}

.cs-title-conn-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
}

.cs-title-conn.is-ok {
    border-color: rgba(5, 150, 105, 0.24);
    background: var(--cs-ok-soft);
    color: var(--cs-ok);
}

.cs-title-conn.is-warn {
    border-color: rgba(180, 83, 9, 0.26);
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
}

.cs-panel-meta {
    padding: 5px 11px;
    border-radius: 999px;
    background: rgba(79, 70, 229, 0.08);
    color: var(--cs-brand);
    font-size: clamp(10px, 0.72vw, 12.5px);
    font-weight: 600;
    white-space: nowrap;
}

.cs-panel-foot {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 12px;
    padding: 9px clamp(16px, 1.4vw, 24px);
    border-top: 1px solid var(--cs-line);
    color: var(--cs-faint);
    font-size: clamp(10px, 0.7vw, 11.5px);
}

.cs-panel-foot-right {
    margin-left: auto;
}

/* ── 实时链路列表 ───────────────────────────────────────── */
.cs-chain-list {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: 9px;
    min-height: 0;
    padding: clamp(10px, 1.2vh, 16px) clamp(12px, 1.1vw, 18px);
    overflow-y: auto;
    scrollbar-color: rgba(100, 116, 139, 0.35) transparent;
    scrollbar-width: thin;
}

.cs-chain-list::-webkit-scrollbar,
.cs-avail-list::-webkit-scrollbar,
.cs-drawer-body::-webkit-scrollbar {
    width: 7px;
}

.cs-chain-list::-webkit-scrollbar-thumb,
.cs-avail-list::-webkit-scrollbar-thumb,
.cs-drawer-body::-webkit-scrollbar-thumb {
    border-radius: 999px;
    background: rgba(100, 116, 139, 0.28);
}

.cs-chain-card {
    position: relative;
    display: grid;
    flex: 0 0 auto;
    grid-template-columns: 248px 224px minmax(0, 1fr) auto;
    grid-template-areas: "id metrics center side";
    align-items: center;
    gap: clamp(12px, 1.05vw, 20px);
    width: 100%;
    padding: clamp(11px, 1.2vh, 15px) clamp(12px, 1vw, 16px) clamp(11px, 1.2vh, 15px) clamp(15px, 1.15vw, 20px);
    overflow: hidden;
    appearance: none;
    border: 1px solid rgba(15, 23, 42, 0.06);
    border-radius: 14px;
    background: rgba(255, 255, 255, 0.86);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: transform 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
}

.cs-chain-card:hover {
    transform: translateY(-1px);
    border-color: rgba(79, 70, 229, 0.3);
    background: rgba(255, 255, 255, 0.98);
    box-shadow: 0 14px 28px -20px rgba(79, 70, 229, 0.5);
}

.cs-chain-card:focus-visible {
    outline: 2px solid rgba(79, 70, 229, 0.55);
    outline-offset: 1px;
}

.cs-chain-card.is-active {
    border-color: rgba(79, 70, 229, 0.48);
    background: linear-gradient(112deg, rgba(238, 242, 255, 0.98), rgba(240, 249, 255, 0.94));
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.1), 0 14px 28px -20px rgba(79, 70, 229, 0.6);
}

.cs-chain-rail {
    position: absolute;
    top: 12px;
    bottom: 12px;
    left: 0;
    width: 3px;
    border-radius: 0 4px 4px 0;
    background: var(--cs-ok);
}

.cs-chain-card.is-warn .cs-chain-rail {
    background: #f59e0b;
}

.cs-chain-card.is-danger .cs-chain-rail {
    background: var(--cs-danger);
}

.cs-chain-id {
    display: flex;
    flex-direction: column;
    grid-area: id;
    gap: 5px;
    min-width: 0;
}

.cs-chain-session {
    display: inline-flex;
    align-items: flex-start;
    gap: 7px;
    min-width: 0;
}

.cs-chain-session em {
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: clamp(12px, 0.88vw, 14px);
    font-style: normal;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 会话标题是中文正文，不用等宽字体，避免中文逐字间距过大 */
.cs-chain-session em.is-named {
    font-family: inherit;
}

/* 有标题时最多两行：长标题截两行出省略号，短标题单行高度不变（圆点与首行对齐） */
.cs-chain-session em.is-named {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    line-height: 1.35;
    white-space: normal;
    word-break: break-all;
}

.cs-chain-time {
    padding-left: 14px;
    color: var(--cs-muted);
    font-family: var(--font-mono);
    font-size: clamp(10px, 0.72vw, 11.5px);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 三槽位固定网格：尝试数始终占位（等于请求数时弱化），不同卡片指标列严格上下对齐 */
.cs-chain-metrics {
    display: grid;
    grid-area: metrics;
    grid-template-columns: 48px 48px minmax(0, 1fr);
    align-items: center;
    gap: 8px;
    padding: 2px 12px;
    border-right: 1px solid rgba(15, 23, 42, 0.06);
    border-left: 1px solid rgba(15, 23, 42, 0.06);
}

.cs-metric {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.cs-metric b {
    overflow: hidden;
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-size: clamp(13px, 0.96vw, 15.5px);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cs-metric small {
    color: var(--cs-muted);
    font-size: clamp(9.5px, 0.66vw, 10.5px);
    white-space: nowrap;
}

.cs-metric.is-sub b {
    color: var(--cs-muted);
    font-weight: 600;
}

.cs-metric.is-token b {
    color: #0f3f8c;
}

/* 中间主内容列：组合芯片行 + 当前账号 / 最近耗时副行 */
.cs-chain-center {
    display: flex;
    flex-direction: column;
    grid-area: center;
    gap: 7px;
    min-width: 0;
}

.cs-chain-pairs {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.cs-pair-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 100%;
    padding: 4px 9px;
    border: 1px solid rgba(15, 23, 42, 0.08);
    border-radius: 9px;
    background: rgba(248, 250, 252, 0.92);
    font-size: clamp(10.5px, 0.74vw, 12px);
    line-height: 1.35;
    white-space: nowrap;
    transition: border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
}

/* 「当前」组合统一用品牌蓝靛，不再占用橙色（橙色只留给换号与限流提醒） */
.cs-pair-chip.is-latest {
    border-color: rgba(79, 70, 229, 0.36);
    background: linear-gradient(135deg, rgba(238, 242, 255, 0.98), rgba(224, 242, 254, 0.92));
    box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.07);
}

.cs-pair-channel {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    color: #0369a1;
    font-weight: 650;
}

.cs-pair-channel em {
    overflow: hidden;
    max-width: 180px;
    font-style: normal;
    text-overflow: ellipsis;
}

.cs-pair-sep {
    color: var(--cs-faint);
    font-weight: 700;
}

.cs-pair-model {
    overflow: hidden;
    min-width: 0;
    max-width: 240px;
    color: #4338ca;
    font-weight: 600;
    text-overflow: ellipsis;
}

.cs-pair-count {
    color: var(--cs-muted);
    font-family: var(--font-mono);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.cs-pair-latest {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-left: 2px;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(79, 70, 229, 0.11);
    color: #4338ca;
    font-size: clamp(9.5px, 0.64vw, 10.5px);
    font-weight: 650;
    line-height: 1.4;
}

.cs-pair-latest i {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: #4f46e5;
    animation: cs-current-dot 2.2s ease-in-out infinite;
}

@keyframes cs-current-dot {
    0%, 100% {
        opacity: 1;
        box-shadow: 0 0 0 0 rgba(79, 70, 229, 0.3);
    }
    50% {
        opacity: 0.7;
        box-shadow: 0 0 0 3px rgba(79, 70, 229, 0);
    }
}

.cs-chain-subline {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding-left: 2px;
    color: var(--cs-muted);
    font-size: clamp(10.5px, 0.72vw, 11.5px);
    line-height: 1.3;
}

.cs-sub-account {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
}

.cs-sub-sep {
    width: 1px;
    height: 10px;
    margin: 0 4px;
    overflow: hidden;
    background: rgba(148, 163, 184, 0.45);
    font-size: 0;
}

.cs-sub-cost b,
.cs-sub-tier b,
.cs-sub-usage b {
    color: var(--cs-text-soft);
    font-family: var(--font-mono);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.cs-more-chip {
    display: inline-flex;
    align-items: center;
    padding: 3px 8px;
    border-radius: 9px;
    background: rgba(100, 116, 139, 0.1);
    color: var(--cs-muted);
    font-family: var(--font-mono);
    font-size: clamp(9.5px, 0.68vw, 11.5px);
    line-height: 1.4;
    white-space: nowrap;
}

/* 右侧状态区：两行右对齐，上行换号 + 结果，下行会话锁（写明渠道） + 箭头 */
.cs-chain-side {
    display: flex;
    flex-direction: column;
    grid-area: side;
    align-items: flex-end;
    justify-content: center;
    gap: 8px;
    min-width: 0;
}

.cs-side-top,
.cs-side-bottom {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    min-height: 22px;
    white-space: nowrap;
}

.cs-switch-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border: 1px solid rgba(245, 158, 11, 0.24);
    border-radius: 999px;
    background: rgba(245, 158, 11, 0.11);
    color: #b45309;
    font-size: clamp(10px, 0.7vw, 11.5px);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.cs-switch-badge.is-zero {
    border-color: transparent;
    background: rgba(100, 116, 139, 0.08);
    color: var(--cs-muted);
    font-weight: 500;
}

/* 会话锁徽标：紫色系，与换号琥珀 / 当前蓝靛 / 结果绿区分开 */
.cs-session-lock {
    display: inline-flex;
    align-items: center;
    max-width: 260px;
    padding: 2px 9px;
    overflow: hidden;
    border: 1px solid rgba(124, 58, 237, 0.2);
    border-radius: 999px;
    background: rgba(124, 58, 237, 0.09);
    color: #6d28d9;
    font-size: clamp(10px, 0.7vw, 11.5px);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cs-chain-result {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: clamp(10px, 0.7vw, 11.5px);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.cs-chain-result.is-ok {
    border-color: rgba(5, 150, 105, 0.18);
    background: var(--cs-ok-soft);
    color: var(--cs-ok);
}

.cs-chain-result.is-warn {
    border-color: rgba(180, 83, 9, 0.2);
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
}

.cs-chain-result.is-danger {
    border-color: rgba(220, 38, 38, 0.2);
    background: var(--cs-danger-soft);
    color: var(--cs-danger);
}

.cs-chain-chevron {
    margin-left: 2px;
    color: var(--cs-faint);
    font-size: 19px;
    line-height: 1;
    transition: transform 0.18s ease, color 0.18s ease;
}

.cs-chain-card:hover .cs-chain-chevron,
.cs-chain-card.is-active .cs-chain-chevron {
    color: var(--cs-brand);
    transform: translateX(3px);
}

/* ── 实时请求脉搏带：填充链路少时的空白，点柱直达该会话换号抽屉 ── */
.cs-pulse-strip {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 18px;
    margin: 0 clamp(12px, 1.1vw, 18px) 10px;
    padding: 10px 14px 8px;
    border: 1px solid rgba(15, 23, 42, 0.06);
    border-radius: 13px;
    background: rgba(255, 255, 255, 0.78);
    box-shadow: 0 4px 14px -12px rgba(15, 23, 42, 0.22);
}

.cs-pulse-main {
    flex: 1 1 auto;
    min-width: 0;
}

.cs-pulse-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 10px;
}

.cs-pulse-title {
    color: var(--cs-text-soft);
    font-size: 12px;
    font-weight: 700;
}

.cs-pulse-sub {
    color: var(--cs-faint);
    font-size: 10.5px;
}

.cs-pulse-track {
    display: flex;
    align-items: flex-end;
    gap: 3px;
    height: 32px;
    margin-top: 6px;
}

.cs-pulse-bar {
    flex: 1 1 0;
    min-width: 2px;
    max-width: 16px;
    margin: 0;
    padding: 0;
    appearance: none;
    border: 0;
    border-radius: 3px 3px 1px 1px;
    cursor: default;
    opacity: 0.86;
    transform-origin: center bottom;
    transition: transform 0.15s ease, opacity 0.15s ease;
}

.cs-pulse-bar.is-ok {
    background: linear-gradient(180deg, #34d399, #10b981);
}

.cs-pulse-bar.is-warn {
    background: linear-gradient(180deg, #fbbf24, #f59e0b);
    opacity: 0.95;
}

.cs-pulse-bar.is-danger {
    background: linear-gradient(180deg, #f87171, #ef4444);
    opacity: 1;
}

.cs-pulse-bar.is-clickable {
    cursor: pointer;
}

.cs-pulse-bar.is-clickable:hover,
.cs-pulse-bar.is-clickable:focus-visible {
    opacity: 1;
    transform: scaleY(1.14);
    outline: none;
}

.cs-pulse-axis {
    display: flex;
    justify-content: space-between;
    margin-top: 3px;
    color: var(--cs-faint);
    font-size: 9.5px;
    line-height: 1;
}

.cs-pulse-stats {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 16px;
    padding-left: 18px;
    border-left: 1px solid var(--cs-line);
}

.cs-pstat {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 3px;
    min-width: 44px;
}

.cs-pstat b {
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-size: 16px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    line-height: 1.1;
}

.cs-pstat b.is-ok {
    color: var(--cs-ok);
}

.cs-pstat b.is-danger {
    color: var(--cs-danger);
}

.cs-pstat b.is-muted {
    color: var(--cs-faint);
}

.cs-pstat span {
    color: var(--cs-muted);
    font-size: 10px;
    white-space: nowrap;
}

/* ── 可用渠道 ───────────────────────────────────────────── */
.cs-avail-summary {
    display: inline-flex;
    align-items: baseline;
    gap: 5px;
    margin-left: auto;
    padding: 4px 12px;
    border-radius: 12px;
    background: var(--cs-ok-soft);
    color: var(--cs-ok);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.cs-avail-summary.is-warn {
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
}

.cs-avail-summary.is-danger {
    background: var(--cs-danger-soft);
    color: var(--cs-danger);
}

.cs-avail-summary.is-muted {
    background: rgba(100, 116, 139, 0.1);
    color: var(--cs-muted);
}

.cs-avail-big {
    font-size: clamp(20px, 1.6vw, 28px);
    font-weight: 700;
    line-height: 1;
}

.cs-avail-total {
    font-size: clamp(11px, 0.8vw, 13px);
    opacity: 0.8;
}

.cs-avail-meter {
    flex: 0 0 auto;
    padding: 12px clamp(16px, 1.4vw, 24px) 0;
}

.cs-avail-meter-track {
    position: relative;
    height: 7px;
    overflow: hidden;
    border-radius: 999px;
    background: rgba(100, 116, 139, 0.13);
}

.cs-avail-meter-fill {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: linear-gradient(90deg, #10b981, #0ea5e9);
    transition: width 0.6s cubic-bezier(0.22, 1, 0.36, 1);
}

.cs-avail-meter-fill.is-warn {
    background: linear-gradient(90deg, #f59e0b, #f97316);
}

.cs-avail-meter-fill.is-danger {
    background: linear-gradient(90deg, #ef4444, #dc2626);
}

.cs-avail-meter-fill.is-muted {
    background: rgba(100, 116, 139, 0.35);
}

.cs-avail-meter-scale {
    display: flex;
    justify-content: space-between;
    margin-top: 6px;
    color: var(--cs-muted);
    font-size: clamp(10px, 0.7vw, 11.5px);
}

.cs-avail-meter-scale b {
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
}

/* 列表容器：相对定位承载底部渐隐遮罩，列表本身独立滚动 */
.cs-avail-scroll {
    position: relative;
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
    margin-top: 8px;
}

.cs-avail-list {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: 6px;
    min-height: 0;
    margin: 0;
    padding: 0 clamp(12px, 1.1vw, 18px) 10px;
    list-style: none;
    overflow-y: auto;
    scrollbar-color: rgba(100, 116, 139, 0.35) transparent;
    scrollbar-width: thin;
}

/* 分组吸顶小标题：滚到哪一档一眼可辨，半透明毛玻璃不遮字 */
.cs-avail-group-head {
    position: sticky;
    top: 0;
    z-index: 3;
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    justify-content: space-between;
    margin: 4px -2px 0;
    padding: 5px 10px;
    border: 1px solid rgba(15, 23, 42, 0.05);
    border-radius: 8px;
    background: rgba(244, 247, 252, 0.93);
    color: var(--cs-text-soft);
    font-size: 11.5px;
    font-weight: 650;
    backdrop-filter: blur(10px);
}

.cs-avail-group-head:first-child {
    margin-top: 0;
}

.cs-group-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
}

.cs-group-count {
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
}

.cs-avail-group-head.is-ok .cs-group-count {
    color: var(--cs-ok);
}

.cs-avail-group-head.is-warn .cs-group-count {
    color: var(--cs-warn);
}

.cs-avail-group-head.is-info .cs-group-count {
    color: var(--cs-info);
}

.cs-avail-group-head.is-off .cs-group-count {
    color: var(--cs-muted);
}

.cs-avail-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    flex: 1 1 auto;
    align-items: center;
    gap: 11px;
    max-height: 96px;
    padding: 9px 11px;
    border: 1px solid rgba(15, 23, 42, 0.05);
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.78);
    transition: background 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease;
}

.cs-avail-row:hover {
    border-color: rgba(79, 70, 229, 0.22);
    background: rgba(255, 255, 255, 0.96);
}

.cs-avail-row.is-blocked {
    background: rgba(248, 250, 252, 0.72);
}

.cs-avail-row.is-spotlight {
    border-color: rgba(79, 70, 229, 0.48);
    background: linear-gradient(112deg, rgba(238, 242, 255, 0.98), rgba(240, 249, 255, 0.95));
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.14), 0 10px 24px -16px rgba(79, 70, 229, 0.55);
}

.cs-avail-logo {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border: 1px solid rgba(15, 23, 42, 0.05);
    border-radius: 10px;
    background: #ffffff;
    box-shadow: 0 3px 8px -5px rgba(15, 23, 42, 0.28);
}

.cs-avail-main {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
}

.cs-avail-name-line {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
}

.cs-avail-name-line em {
    overflow: hidden;
    font-size: clamp(12px, 0.86vw, 13.5px);
    font-style: normal;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cs-state {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 4px;
    padding: 1px 7px;
    border-radius: 999px;
    font-size: clamp(9.5px, 0.66vw, 10.5px);
    font-weight: 600;
    white-space: nowrap;
}

.cs-state.is-ok {
    background: var(--cs-ok-soft);
    color: var(--cs-ok);
}

.cs-state.is-warn {
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
}

.cs-state.is-info {
    background: var(--cs-info-soft);
    color: var(--cs-info);
}

.cs-state.is-off {
    background: rgba(100, 116, 139, 0.12);
    color: var(--cs-muted);
}

.cs-avail-sub {
    overflow: hidden;
    color: var(--cs-muted);
    font-size: clamp(10.5px, 0.73vw, 11.5px);
    line-height: 1.35;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cs-avail-sub.is-reason {
    color: #475569;
}

/* 右栏渠道行的两把锁徽标：换号锁琥珀描边 / 会话锁紫色，色义不混 */
.cs-avail-locks {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 6px;
    margin-top: 1px;
}

.cs-lock-chip {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: clamp(10px, 0.7vw, 11px);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.cs-lock-chip.is-switch {
    border-color: rgba(245, 158, 11, 0.28);
    background: rgba(245, 158, 11, 0.1);
    color: #b45309;
}

.cs-lock-chip.is-session {
    border-color: rgba(124, 58, 237, 0.2);
    background: rgba(124, 58, 237, 0.09);
    color: #6d28d9;
}

.cs-avail-count {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    min-width: 46px;
    padding-left: 10px;
    border-left: 1px dashed rgba(15, 23, 42, 0.08);
    line-height: 1.15;
}

.cs-avail-count b {
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-size: 16px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
}

.cs-avail-row.is-blocked .cs-avail-count b {
    color: var(--cs-faint);
}

.cs-avail-count small {
    color: var(--cs-muted);
    font-size: 10px;
    white-space: nowrap;
}

.cs-scroll-fade {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
    z-index: 4;
    height: 32px;
    border-radius: 0 0 10px 10px;
    background: linear-gradient(180deg, rgba(247, 250, 253, 0), rgba(246, 249, 253, 0.96) 82%);
    pointer-events: none;
}

/* ── 右栏梯队简报：候选 / 备选 / 不可用计数固定摊在底部 ─────
   列表滚出视口的读数在这里常驻可见，同时填掉渠道少时的底部留白；
   flex: 0 0 auto 不参与伸展，行数多时列表自己滚，简报高度随内容收。 */
.cs-avail-brief {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    gap: 7px;
    margin-top: 2px;
    padding: 9px clamp(14px, 1.2vw, 18px) 11px;
    border-top: 1px solid var(--cs-line);
    background: rgba(248, 250, 253, 0.6);
}

.cs-brief-item {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
}

.cs-brief-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
}

.cs-brief-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--cs-text-soft);
    font-size: clamp(10.5px, 0.74vw, 12px);
    font-weight: 650;
}

.cs-brief-title::before {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--cs-faint);
    content: "";
}

.cs-brief-item.is-warn .cs-brief-title::before {
    background: #f59e0b;
}

.cs-brief-item.is-info .cs-brief-title::before {
    background: var(--cs-info);
}

.cs-brief-item.is-off .cs-brief-title::before {
    background: var(--cs-faint);
}

.cs-brief-count {
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-size: clamp(11px, 0.78vw, 12.5px);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
}

.cs-brief-item.is-warn .cs-brief-count {
    color: var(--cs-warn);
}

.cs-brief-item.is-info .cs-brief-count {
    color: var(--cs-info);
}

.cs-brief-item.is-off .cs-brief-count {
    color: var(--cs-muted);
}

.cs-brief-line {
    margin: 0;
    overflow: hidden;
    color: var(--cs-muted);
    font-size: clamp(9.5px, 0.68vw, 11px);
    line-height: 1.4;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
}

/* ── 圆点 ───────────────────────────────────────────────── */
.cs-dot {
    display: inline-block;
    flex: 0 0 auto;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--cs-faint);
}

.cs-dot.is-ok {
    background: var(--cs-ok);
}

.cs-dot.is-warn {
    background: #f59e0b;
}

.cs-dot.is-danger {
    background: var(--cs-danger);
}

.cs-dot.is-info {
    background: var(--cs-info);
}

.cs-dot.is-off {
    background: var(--cs-faint);
}

/* ── 空态 / 骨架 ────────────────────────────────────────── */
.cs-empty {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 28px 16px;
    color: var(--cs-muted);
    font-size: clamp(11px, 0.8vw, 13px);
    text-align: center;
}

.cs-empty strong {
    color: var(--cs-text-soft);
    font-size: clamp(13px, 0.95vw, 16px);
    font-weight: 600;
}

.cs-empty span {
    color: var(--cs-faint);
    font-size: clamp(10px, 0.72vw, 12px);
}

.cs-empty.is-large {
    min-height: 240px;
}

/* ── 抽屉 ───────────────────────────────────────────────── */
.cs-drawer-mask {
    position: fixed;
    inset: 0;
    z-index: 30;
    background: rgba(15, 23, 42, 0.24);
    backdrop-filter: blur(2px);
}

.cs-drawer {
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 31;
    display: flex;
    flex-direction: column;
    width: min(640px, 56vw);
    background: rgba(255, 255, 255, 0.94);
    border-left: 1px solid rgba(255, 255, 255, 0.9);
    box-shadow: -24px 0 64px -30px rgba(15, 23, 42, 0.5);
    backdrop-filter: blur(22px);
}

.cs-drawer-head {
    display: flex;
    flex: 0 0 auto;
    align-items: flex-start;
    gap: 16px;
    padding: clamp(16px, 2vh, 24px) clamp(18px, 1.8vw, 28px) clamp(12px, 1.5vh, 18px);
    border-bottom: 1px solid var(--cs-line);
    background: linear-gradient(125deg, rgba(238, 242, 255, 0.94), rgba(240, 249, 255, 0.9));
}

.cs-drawer-title {
    min-width: 0;
}

.cs-drawer-kicker-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.cs-drawer-kicker {
    display: inline-flex;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(79, 70, 229, 0.12);
    color: var(--cs-brand);
    font-size: clamp(9.5px, 0.66vw, 11px);
    font-weight: 650;
    letter-spacing: 0.03em;
}

.cs-drawer-heading {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 8px;
}

.cs-drawer-title h3 {
    margin: 0;
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: clamp(17px, 1.28vw, 22px);
    font-weight: 700;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cs-copy-btn {
    flex: 0 0 auto;
    padding: 3px 10px;
    border: 1px solid rgba(79, 70, 229, 0.24);
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.86);
    color: var(--cs-brand);
    font: inherit;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.18s ease, border-color 0.18s ease, color 0.18s ease;
}

.cs-copy-btn:hover {
    border-color: rgba(79, 70, 229, 0.45);
    background: var(--cs-brand-soft);
}

.cs-copy-btn.is-copied {
    border-color: rgba(5, 150, 105, 0.3);
    background: var(--cs-ok-soft);
    color: var(--cs-ok);
}

.cs-copy-btn.is-failed {
    border-color: rgba(180, 83, 9, 0.32);
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
}

/* 完整会话 / 请求标识：点击整行自动全选，HTTP 环境复制被拒时也能一键 Ctrl+C */
.cs-drawer-fullid {
    margin-top: 9px;
    padding: 5px 10px;
    overflow: hidden;
    border: 1px solid rgba(15, 23, 42, 0.06);
    border-radius: 8px;
    background: rgba(248, 250, 252, 0.92);
    color: var(--cs-muted);
    font-family: var(--font-mono);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: text;
    user-select: all;
}

.cs-drawer-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 12px;
    margin-top: 8px;
    color: var(--cs-muted);
    font-size: clamp(10px, 0.72vw, 12px);
}

.cs-drawer-meta b {
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.cs-drawer-close {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
    width: 32px;
    height: 32px;
    margin-left: auto;
    border: 1px solid var(--cs-line);
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.8);
    color: var(--cs-muted);
    cursor: pointer;
    transition: background 0.18s ease, color 0.18s ease, border-color 0.18s ease;
}

.cs-drawer-close:hover {
    border-color: rgba(220, 38, 38, 0.28);
    background: var(--cs-danger-soft);
    color: var(--cs-danger);
}

.cs-drawer-close svg {
    width: 16px;
    height: 16px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
}

.cs-drawer-body {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
    padding: clamp(12px, 1.5vh, 18px) clamp(16px, 1.6vw, 24px);
    overflow-y: auto;
    scrollbar-color: rgba(100, 116, 139, 0.35) transparent;
    scrollbar-width: thin;
}

.cs-drawer-alert {
    flex: 0 0 auto;
    margin-bottom: 10px;
    padding: 8px 12px;
    border: 1px solid rgba(220, 38, 38, 0.22);
    border-radius: 10px;
    background: var(--cs-danger-soft);
    color: var(--cs-danger);
    font-size: clamp(10.5px, 0.74vw, 12px);
}

.cs-detail-skeleton {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.cs-skeleton-card {
    height: 108px;
    border-radius: 14px;
    background: linear-gradient(90deg, rgba(226, 232, 240, 0.6), rgba(241, 245, 249, 0.9), rgba(226, 232, 240, 0.6));
    background-size: 200% 100%;
    animation: cs-shimmer 1.4s linear infinite;
}

@keyframes cs-shimmer {
    from {
        background-position: 200% 0;
    }
    to {
        background-position: -200% 0;
    }
}

.cs-timeline {
    margin: 0;
    padding: 4px 0 4px 4px;
    list-style: none;
}

.cs-event {
    position: relative;
    display: flex;
    gap: 14px;
    padding-bottom: 14px;
}

.cs-event:last-child {
    padding-bottom: 0;
}

/* 时间线竖线 */
.cs-event::before {
    position: absolute;
    top: 18px;
    bottom: -2px;
    left: 6px;
    width: 2px;
    border-radius: 2px;
    background: rgba(148, 163, 184, 0.28);
    content: "";
}

.cs-event:last-child::before {
    display: none;
}

.cs-event-node {
    position: relative;
    flex: 0 0 auto;
    width: 14px;
    padding-top: 16px;
}

.cs-event-node i {
    display: block;
    width: 10px;
    height: 10px;
    margin-left: 2px;
    border: 2px solid #fff;
    border-radius: 50%;
    background: #f59e0b;
    box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.18);
}

.cs-event.is-danger .cs-event-node i {
    background: var(--cs-danger);
    box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.16);
}

.cs-event.is-info .cs-event-node i {
    background: var(--cs-info);
    box-shadow: 0 0 0 3px rgba(2, 132, 199, 0.16);
}

.cs-event-card {
    flex: 1 1 auto;
    min-width: 0;
    padding: 12px 14px;
    border: 1px solid var(--cs-line);
    border-radius: 14px;
    background: rgba(255, 255, 255, 0.78);
    box-shadow: 0 10px 22px -20px rgba(15, 23, 42, 0.45);
}

.cs-event.is-danger .cs-event-card {
    border-color: rgba(220, 38, 38, 0.2);
}

.cs-event.is-info .cs-event-card {
    border-color: rgba(2, 132, 199, 0.18);
}

.cs-event-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px;
}

.cs-event-time {
    font-family: var(--font-mono);
    font-size: clamp(11px, 0.8vw, 13px);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.cs-event-cause {
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
    font-size: clamp(9.5px, 0.66vw, 11px);
    font-weight: 650;
}

.cs-event-cause.is-danger {
    background: var(--cs-danger-soft);
    color: var(--cs-danger);
}

.cs-event-cause.is-info {
    background: var(--cs-info-soft);
    color: var(--cs-info);
}

/* 同路线合并后的次数徽标 */
.cs-event-count {
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.07);
    color: var(--cs-text-soft);
    font-family: var(--font-mono);
    font-size: clamp(9.5px, 0.66vw, 11px);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
}

/* 一个请求内连续换号多次的提示 */
.cs-event-chain {
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
    font-size: clamp(9.5px, 0.66vw, 11px);
    font-weight: 650;
}

.cs-event-route {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 10px;
}

.cs-event-endpoint {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    padding: 5px 9px;
    border: 1px solid var(--cs-line);
    border-radius: 9px;
    background: rgba(248, 250, 252, 0.92);
}

.cs-event-endpoint.is-to {
    border-color: rgba(79, 70, 229, 0.16);
    background: rgba(238, 242, 255, 0.7);
}

.cs-event-endpoint em {
    font-size: clamp(11px, 0.78vw, 13px);
    font-style: normal;
    font-weight: 650;
    white-space: nowrap;
}

.cs-event-endpoint small {
    color: var(--cs-muted);
    font-family: var(--font-mono);
    font-size: clamp(10px, 0.7vw, 11.5px);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.cs-event-none {
    color: var(--cs-faint);
    font-size: clamp(10.5px, 0.74vw, 12px);
}

.cs-event-arrow {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    color: var(--cs-brand);
}

.cs-event-arrow svg {
    width: 18px;
    height: 18px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
}

.cs-event-line {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin-top: 8px;
}

.cs-event-line-label {
    flex: 0 0 auto;
    min-width: 30px;
    padding: 1px 6px;
    border-radius: 5px;
    background: rgba(100, 116, 139, 0.1);
    color: var(--cs-muted);
    font-size: clamp(9px, 0.62vw, 10.5px);
    font-weight: 650;
    line-height: 1.5;
}

.cs-event-line-text {
    min-width: 0;
    color: var(--cs-text-soft);
    font-size: clamp(11px, 0.78vw, 12.5px);
    line-height: 1.5;
    word-break: break-word;
}

.cs-event-line-text.is-reason {
    color: var(--cs-text);
    font-weight: 600;
}

/* 同路线多次换号的明细展开 */
.cs-event-occurrences {
    margin-top: 10px;
    padding-top: 8px;
    border-top: 1px dashed var(--cs-line);
}

.cs-event-toggle {
    padding: 2px 9px;
    border: 1px solid var(--cs-line);
    border-radius: 999px;
    background: rgba(248, 250, 252, 0.9);
    color: var(--cs-text-soft);
    font-size: clamp(10px, 0.7vw, 11.5px);
    font-weight: 650;
    cursor: pointer;
    transition: background 0.18s ease, border-color 0.18s ease, color 0.18s ease;
}

.cs-event-toggle:hover {
    border-color: rgba(79, 70, 229, 0.24);
    background: var(--cs-brand-soft);
    color: var(--cs-brand);
}

.cs-occurrence-list {
    margin: 8px 0 0;
    padding: 0;
    list-style: none;
}

.cs-occurrence {
    display: grid;
    grid-template-columns: 82px minmax(0, 1fr) auto;
    align-items: baseline;
    gap: 10px;
    padding: 4px 8px;
    border-radius: 6px;
    color: var(--cs-muted);
    font-size: clamp(10px, 0.7vw, 11.5px);
}

.cs-occurrence:nth-child(even) {
    background: rgba(248, 250, 252, 0.95);
}

.cs-occurrence-time {
    font-family: var(--font-mono);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
    color: var(--cs-text-soft);
}

.cs-occurrence-request {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
}

.cs-occurrence-attempt {
    color: var(--cs-faint);
}

.cs-drawer-foot {
    display: flex;
    flex: 0 0 auto;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 14px;
    padding: 10px clamp(18px, 1.8vw, 28px);
    border-top: 1px solid var(--cs-line);
    color: var(--cs-faint);
    font-size: clamp(10px, 0.7vw, 11.5px);
}

.cs-partial {
    color: var(--cs-warn);
    font-weight: 600;
}

/* ── 抽屉过渡动画 ───────────────────────────────────────── */
.cs-fade-enter-active,
.cs-fade-leave-active {
    transition: opacity 0.22s ease;
}

.cs-fade-enter-from,
.cs-fade-leave-to {
    opacity: 0;
}

.cs-slide-enter-active,
.cs-slide-leave-active {
    transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1);
}

.cs-slide-enter-from,
.cs-slide-leave-to {
    transform: translateX(100%);
}

/* ── 中等宽度：两栏改上下，页面允许滚动 ─────────────────── */
@media (max-width: 1180px) {
    .cs-page {
        height: auto;
        min-height: 100vh;
        overflow: auto;
    }

    .cs-top {
        flex-wrap: wrap;
    }

    .cs-main {
        grid-template-columns: minmax(0, 1fr);
    }

    .cs-chain-panel {
        min-height: 480px;
    }

    .cs-avail-panel {
        min-height: 420px;
    }

    .cs-drawer {
        width: min(720px, 92vw);
    }
}

/* 中等桌面宽度：链路卡改两行网格（上行标识/指标/状态，下行通栏组合），杜绝渠道名与模型名互挤 */
@media (max-width: 1560px) {
    .cs-chain-card {
        grid-template-columns: minmax(180px, 1fr) 212px auto;
        grid-template-areas:
            "id metrics side"
            "center center center";
        column-gap: 12px;
        row-gap: 9px;
    }

    .cs-chain-metrics {
        grid-template-columns: 46px 46px minmax(0, 1fr);
        gap: 6px;
        padding: 2px 10px;
    }

    .cs-chain-side {
        flex-direction: row;
        align-items: center;
        gap: 8px;
    }

    .cs-session-lock {
        max-width: 210px;
    }
}

/* 矮屏（如笔记本带书签栏的可视高度 ≤840px）：隐藏脉搏带，优先保链路卡与渠道行 */
@media (max-height: 840px) {
    .cs-pulse-strip {
        display: none;
    }
}

@media (max-width: 760px) {
    .cs-chain-card {
        grid-template-columns: minmax(0, 1fr) auto;
        grid-template-areas:
            "id side"
            "metrics metrics"
            "center center";
        row-gap: 10px;
    }

    .cs-chain-side {
        flex-direction: row;
        align-items: center;
    }

    .cs-chain-metrics {
        border-right: 0;
        border-left: 0;
        grid-template-columns: repeat(3, minmax(64px, 1fr));
        padding: 4px 0;
    }

    .cs-pulse-stats {
        gap: 10px;
        padding-left: 12px;
    }

    .cs-occurrence {
        grid-template-columns: 72px minmax(0, 1fr);
    }

    .cs-occurrence-attempt {
        grid-column: 2;
    }
}

/* ── 减少动态效果 ───────────────────────────────────────── */
@media (prefers-reduced-motion: reduce) {
    .cs-blob,
    .cs-pulse,
    .cs-pair-latest i,
    .cs-skeleton-card,
    .cs-avail-meter-fill,
    .cs-avail-row,
    .cs-avail-brief,
    .cs-pulse-bar,
    .cs-chain-card,
    .cs-chain-chevron,
    .cs-fade-enter-active,
    .cs-fade-leave-active,
    .cs-slide-enter-active,
    .cs-slide-leave-active {
        animation: none;
        transition: none;
    }
}
</style>
