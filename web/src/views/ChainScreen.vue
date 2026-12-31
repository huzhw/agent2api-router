<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import {
    fetchAvailability,
    fetchMonitor,
    fetchRequests,
    fetchSessionSwitches,
    fetchStatus
} from '../api.js';
import ProviderLogo from '../components/ProviderLogo.vue';
import { ensureIcons } from '../icons.js';
import { fmtClock, fmtDuration, fmtFullTime, fmtInt, fmtTokensZh, accountShort } from '../format.js';
import { maskAccount } from '../mask.js';
import { bareProvider, isOkRow, shortSession } from '../components/ro/roFormat.js';
import { ensureChannelMeta, providerLabel } from '../composables/useChannelMeta.js';
import { describeReason } from '../../../shared/switchReasons.js';
import { resolveModelGroup } from '../../../shared/modelMeta.js';

/**
 * 链路大屏（`/chain-screen.html`）—— 只放两块的一屏：实时链路 + 可用渠道。
 *
 * 定位：与 `/screen.html` 并列的独立入口，不加载 App.vue、不进菜单；
 * 管理台顶栏「链路屏」按钮或直接访问地址打开。
 *
 * 版面：顶带（时钟 / 实时状态 / 更新于 / 今日换号 / 换号锁 / 会话锁）+ 左宽右窄两栏。
 * - 左栏「实时链路」：按会话（无 sessionId 按 requestId）聚合最近请求，展示请求数、Token、
 *   模型家族、渠道、今日换号次数与会话锁；点击任意链路在右侧抽屉展开该链路当日全部换号明细；
 * - 右栏「可用渠道」：与选路同一套门卫的实时探测结果（可用 / 候选 / 备选 / 不可用 + 原因），
 *   每行另挂换号锁 / 会话锁徽标（读 status 快照，按族键 join）。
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
const availability = ref(null);
const monitor = ref(null);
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
        text: `会话 ${held}/${slots}`,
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
 */
const chainOrder = new Map();
let chainOrderSeq = 0;

/**
 * 最近请求流水的会话分组。
 *
 * 同一 sessionId 归一条链路；没有 sessionId 的请求按 requestId 各自算一条匿名链路。
 * 统计口径：请求数按 requestId 去重（重试多次只算一次），尝试数按流水行数；
 * Token 与「渠道 × 模型」组合只取每个请求最后一次尝试（重试中间行不重复计数），
 * 组合以「模型家族 + 渠道」为键累计次数并全部展示（放不下自动换行），
 * 最近一次请求落到的组合标为最新（页面高亮）。
 * 换号次数优先取 monitor.switches.bySession（后端按当天完整流水算），monitor 未到时写「—」。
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
        let lastAt = 0;
        let ok = true;
        let latestPairKey = '';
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
            if (ts >= lastAt) {
                lastAt = ts;
                ok = isOkRow(finalRow);
                latestPairKey = pairKey;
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

        let title = '匿名';
        if (group.sessionId) {
            title = shortSession(group.sessionId);
        } else if (group.requestId) {
            title = `匿名 · ${shortRequestId(group.requestId)}`;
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
        let resultText = '有失败';
        if (ok) {
            tone = 'ok';
            resultText = '成功';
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
            full: group.sessionId ? group.sessionId : group.requestId,
            requests: requestCount,
            attempts: group.attempts,
            pairs,
            switchCount: switches,
            switchCountText: switchCountTextOf(switches),
            tokens,
            tokenText: tokenTextOf(tokens),
            lastAt,
            time: fmtClock(lastAt),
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

const candidateText = computed(() => {
    const counts = candidateCounts.value;
    if (!counts) {
        return '';
    }
    return `候选 ${fmtInt(counts.available)} / ${fmtInt(counts.total)}`;
});

const backupText = computed(() => {
    const counts = backupCounts.value;
    if (!counts) {
        return '';
    }
    return `备选 ${fmtInt(counts.available)} / ${fmtInt(counts.total)}`;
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
        let model = textOf(row.model);
        let modelText = model;
        if (!modelText) {
            modelText = '—';
        }
        const accounts = numOf(row.accounts);
        let accountsText = '—';
        if (state !== 'blocked') {
            accountsText = fmtInt(accounts);
        }
        const detailText = textOf(row.detail);
        const members = Array.isArray(row.members) ? row.members : [];
        const tipParts = [family];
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
            label: providerLabel(family),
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
        if (availabilityData) {
            availability.value = availabilityData;
        }
        updatedAt.value = Date.now();
        error.value = '';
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
    pullAll();
    fastTimer = setInterval(pullFast, FAST_MS);
    slowTimer = setInterval(pullSlow, SLOW_MS);
    clockTimer = setInterval(() => {
        clock.value = Date.now();
    }, 1000);
    window.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
    clearInterval(fastTimer);
    clearInterval(slowTimer);
    clearInterval(clockTimer);
    window.removeEventListener('keydown', onKeydown);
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
                <span class="cs-fact is-live"><i class="cs-pulse"></i>实时</span>
                <span class="cs-fact">每 5 秒刷新</span>
                <span class="cs-fact">更新于 <b>{{ updatedText }}</b></span>
                <span v-if="todaySwitchCount !== null" class="cs-fact">今日换号 <b>{{ fmtInt(todaySwitchCount) }}</b></span>
                <span v-if="lockSummary !== null" class="cs-fact" :title="lockSummaryTip">换号锁 <b>{{ fmtInt(lockSummary.switchLocked) }}</b></span>
                <span v-if="lockSummary !== null" class="cs-fact" :title="lockSummaryTip">会话锁 <b>{{ fmtInt(lockSummary.sessions) }}</b></span>
                <span v-if="error" class="cs-fact is-danger" :title="error">
                    <i class="cs-dot is-danger"></i>读取失败 · 显示上次数据
                </span>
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
                            <p>会话 → 请求 → 渠道 · 点击查看该链路全部换号</p>
                        </div>
                    </div>
                    <div class="cs-panel-meta">{{ chainSummary }}</div>
                </header>

                <div class="cs-chain-list">
                    <button
                        v-for="row in chainList"
                        :key="row.key"
                        class="cs-chain-card"
                        :class="[`is-${row.tone}`, { 'is-active': row.key === selectedKey }]"
                        :title="row.full"
                        @click="selectChain(row)"
                    >
                        <span class="cs-chain-rail"></span>
                        <span class="cs-chain-id">
                            <span class="cs-chain-session">
                                <i class="cs-dot" :class="`is-${row.tone}`"></i>
                                <em>{{ row.title }}</em>
                            </span>
                            <span class="cs-chain-time">{{ row.time }}</span>
                        </span>
                        <span class="cs-chain-metrics">
                            <span class="cs-metric">
                                <b>{{ fmtInt(row.requests) }}</b>
                                <small>请求</small>
                            </span>
                            <span v-if="row.attempts > row.requests" class="cs-metric is-sub">
                                <b>{{ fmtInt(row.attempts) }}</b>
                                <small>尝试</small>
                            </span>
                            <span class="cs-metric">
                                <b>{{ row.tokenText }}</b>
                                <small>Token</small>
                            </span>
                        </span>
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
                                <span v-if="pair.isLatest" class="cs-pair-latest">最近</span>
                            </span>
                            <span v-if="row.pairs.length === 0" class="cs-more-chip">—</span>
                        </span>
                        <span class="cs-chain-side">
                            <span
                                v-if="chainSessionLockText(row)"
                                class="cs-session-lock"
                                :title="chainSessionLockTip(row)"
                            >
                                {{ chainSessionLockText(row) }}
                            </span>
                            <span class="cs-switch-badge" :class="{ 'is-zero': row.switchCount === 0 }">
                                换号 {{ row.switchCountText }}
                            </span>
                            <span class="cs-chain-result" :class="`is-${row.tone}`">{{ row.resultText }}</span>
                            <span class="cs-chain-chevron">›</span>
                        </span>
                    </button>
                    <div v-if="chainList.length === 0" class="cs-empty">
                        <strong>还没有会话流水</strong>
                        <span>等第一笔请求进来后这里会出现链路</span>
                    </div>
                </div>

                <footer class="cs-panel-foot">
                    <span>新会话置顶 · 老会话位置固定不跳</span>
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
                        <span>0</span>
                        <span>正常梯队可用 {{ availableText }} / {{ totalText }}</span>
                        <span>{{ totalText }}</span>
                    </div>
                </div>

                <div class="cs-avail-pills">
                    <span class="cs-pill is-ok"><i class="cs-dot is-ok"></i>可用 {{ availableText }}</span>
                    <span v-if="candidateText" class="cs-pill is-warn"><i class="cs-dot is-warn"></i>{{ candidateText }}</span>
                    <span v-if="backupText" class="cs-pill is-info"><i class="cs-dot is-info"></i>{{ backupText }}</span>
                </div>

                <ul class="cs-avail-list">
                    <li
                        v-for="row in availabilityRows"
                        :key="row.key"
                        class="cs-avail-row"
                        :class="`is-${row.state}`"
                        :title="row.tip"
                    >
                        <span class="cs-avail-logo">
                            <ProviderLogo :provider="row.family" :label="row.label" :size="15" :radius="4" />
                        </span>
                        <span class="cs-avail-main">
                            <span class="cs-avail-name-line">
                                <em>{{ row.label }}</em>
                                <span class="cs-state" :class="`is-${row.tone}`">
                                    <i class="cs-dot" :class="`is-${row.tone}`"></i>{{ row.stateLabel }}
                                </span>
                            </span>
                            <span class="cs-avail-sub">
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
                        <span class="cs-avail-count">{{ row.accountsText }}</span>
                    </li>
                    <li v-if="availabilityRows.length === 0" class="cs-empty">
                        <strong>还没读到可用渠道读数</strong>
                        <span>接口返回后这里会自动出现渠道表</span>
                    </li>
                </ul>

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
                        <span class="cs-drawer-kicker">链路换号明细</span>
                        <h3 :title="selectedChain.full">{{ selectedChain.title }}</h3>
                        <div class="cs-drawer-meta">
                            <span>请求 <b>{{ fmtInt(selectedChain.requests) }}</b></span>
                            <span v-if="selectedChain.attempts > selectedChain.requests">尝试 <b>{{ fmtInt(selectedChain.attempts) }}</b></span>
                            <span>换号 <b>{{ detailCountText }}</b></span>
                            <span>涉及请求 <b>{{ detailRequestCountText }}</b></span>
                            <span>Token <b>{{ selectedChain.tokenText }}</b></span>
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
                                        >→</span>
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
    --cs-bg: #f3f6fc;
    --cs-panel: rgba(255, 255, 255, 0.8);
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
    filter: blur(70px);
    opacity: 0.5;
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
        linear-gradient(rgba(15, 23, 42, 0.035) 1px, transparent 1px),
        linear-gradient(90deg, rgba(15, 23, 42, 0.035) 1px, transparent 1px);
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

.cs-fact.is-live {
    color: var(--cs-ok);
    border-color: rgba(5, 150, 105, 0.22);
    background: var(--cs-ok-soft);
    font-weight: 600;
}

.cs-fact.is-danger {
    color: var(--cs-danger);
    border-color: rgba(220, 38, 38, 0.22);
    background: var(--cs-danger-soft);
    font-weight: 600;
}

.cs-pulse {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--cs-ok);
    box-shadow: 0 0 0 4px rgba(5, 150, 105, 0.16);
    animation: cs-pulse 1.8s ease-in-out infinite;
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
    border: 1px solid rgba(255, 255, 255, 0.85);
    border-radius: 18px;
    background: var(--cs-panel);
    box-shadow:
        0 1px 0 rgba(255, 255, 255, 0.9) inset,
        0 18px 42px -26px rgba(30, 41, 59, 0.42);
    backdrop-filter: blur(18px);
}

.cs-panel::before {
    position: absolute;
    top: 0;
    right: 0;
    left: 0;
    height: 3px;
    background: linear-gradient(90deg, #6366f1, #0ea5e9 48%, #14b8a6);
    content: "";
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
    color: var(--cs-faint);
    font-size: clamp(10px, 0.72vw, 12px);
    white-space: nowrap;
}

.cs-panel-meta {
    margin-left: auto;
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
    grid-template-columns: minmax(120px, 0.82fr) minmax(112px, 0.62fr) minmax(0, 1.9fr) auto;
    align-items: center;
    gap: clamp(10px, 1vw, 16px);
    width: 100%;
    padding: clamp(10px, 1.1vh, 14px) clamp(12px, 1vw, 16px) clamp(10px, 1.1vh, 14px) calc(clamp(12px, 1vw, 16px) + 4px);
    overflow: hidden;
    appearance: none;
    border: 1px solid var(--cs-line);
    border-radius: 14px;
    background: rgba(255, 255, 255, 0.72);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: transform 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
}

.cs-chain-card:hover {
    transform: translateY(-1px);
    border-color: rgba(79, 70, 229, 0.32);
    background: rgba(255, 255, 255, 0.96);
    box-shadow: 0 12px 24px -18px rgba(79, 70, 229, 0.55);
}

.cs-chain-card:focus-visible {
    outline: 2px solid rgba(79, 70, 229, 0.55);
    outline-offset: 1px;
}

.cs-chain-card.is-active {
    border-color: rgba(79, 70, 229, 0.5);
    background: linear-gradient(112deg, rgba(238, 242, 255, 0.96), rgba(240, 249, 255, 0.9));
    box-shadow: 0 14px 28px -20px rgba(79, 70, 229, 0.7);
}

.cs-chain-rail {
    position: absolute;
    top: 10px;
    bottom: 10px;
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
    gap: 3px;
    min-width: 0;
}

.cs-chain-session {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
}

.cs-chain-session em {
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: clamp(11px, 0.82vw, 13.5px);
    font-style: normal;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cs-chain-time {
    padding-left: 13px;
    color: var(--cs-faint);
    font-family: var(--font-mono);
    font-size: clamp(9.5px, 0.68vw, 11.5px);
    font-variant-numeric: tabular-nums;
}

.cs-chain-metrics {
    display: flex;
    align-items: center;
    gap: clamp(10px, 0.9vw, 16px);
}

.cs-metric {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
}

.cs-metric b {
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-size: clamp(12.5px, 0.92vw, 15px);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.cs-metric small {
    color: var(--cs-faint);
    font-size: clamp(9px, 0.62vw, 10.5px);
    white-space: nowrap;
}

.cs-metric.is-sub b {
    color: var(--cs-muted);
}

/* 组合芯片：渠道与模型绑在一起展示，最近一次请求落的组合加高亮 */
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
    gap: 4px;
    max-width: 100%;
    padding: 3px 8px;
    border: 1px solid rgba(15, 23, 42, 0.08);
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.78);
    font-size: clamp(9.5px, 0.68vw, 11.5px);
    line-height: 1.4;
    white-space: nowrap;
    transition: border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
}

.cs-pair-chip.is-latest {
    border-color: rgba(234, 88, 12, 0.48);
    background: linear-gradient(135deg, rgba(255, 247, 237, 0.98), rgba(255, 237, 213, 0.92));
    box-shadow: 0 0 0 2px rgba(251, 146, 60, 0.16), 0 8px 16px -12px rgba(234, 88, 12, 0.55);
}

.cs-pair-channel {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #0369a1;
    font-weight: 650;
}

.cs-pair-channel em {
    font-style: normal;
}

.cs-pair-sep {
    color: var(--cs-faint);
    font-weight: 700;
}

.cs-pair-model {
    overflow: hidden;
    min-width: 0;
    color: #4338ca;
    font-weight: 600;
    text-overflow: ellipsis;
}

.cs-pair-count {
    color: var(--cs-muted);
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
}

.cs-pair-latest {
    padding: 0 5px;
    border-radius: 5px;
    background: #ea580c;
    color: #ffffff;
    font-size: clamp(8.5px, 0.6vw, 10px);
    font-weight: 650;
    line-height: 1.5;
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

.cs-chain-side {
    display: flex;
    align-items: center;
    gap: 8px;
    justify-content: flex-end;
    white-space: nowrap;
}

.cs-switch-badge {
    display: inline-flex;
    align-items: center;
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
    font-size: clamp(10px, 0.7vw, 12px);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.cs-switch-badge.is-zero {
    background: rgba(100, 116, 139, 0.1);
    color: var(--cs-muted);
    font-weight: 500;
}

/* 左栏链路卡会话锁徽标：靛紫系，与换算次数琥珀 / 结果色区分开 */
.cs-session-lock {
    display: inline-flex;
    align-items: center;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(91, 33, 182, 0.1);
    color: #5b21b6;
    font-size: clamp(10px, 0.7vw, 12px);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
}

.cs-chain-result {
    display: inline-flex;
    align-items: center;
    padding: 4px 9px;
    border-radius: 999px;
    font-size: clamp(10px, 0.68vw, 11.5px);
    font-weight: 600;
}

.cs-chain-result.is-ok {
    background: var(--cs-ok-soft);
    color: var(--cs-ok);
}

.cs-chain-result.is-warn {
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
}

.cs-chain-result.is-danger {
    background: var(--cs-danger-soft);
    color: var(--cs-danger);
}

.cs-chain-chevron {
    color: var(--cs-faint);
    font-size: 20px;
    line-height: 1;
    transition: transform 0.18s ease, color 0.18s ease;
}

.cs-chain-card:hover .cs-chain-chevron,
.cs-chain-card.is-active .cs-chain-chevron {
    color: var(--cs-brand);
    transform: translateX(2px);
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
    height: 8px;
    overflow: hidden;
    border-radius: 999px;
    background: rgba(100, 116, 139, 0.14);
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
    color: var(--cs-faint);
    font-size: clamp(9.5px, 0.66vw, 11px);
}

.cs-avail-pills {
    display: flex;
    flex: 0 0 auto;
    flex-wrap: wrap;
    gap: 7px;
    padding: 10px clamp(16px, 1.4vw, 24px) 4px;
}

.cs-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.7);
    border: 1px solid var(--cs-line);
    color: var(--cs-text-soft);
    font-size: clamp(10px, 0.7vw, 11.5px);
    white-space: nowrap;
}

.cs-avail-list {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: 6px;
    min-height: 0;
    margin: 6px 0 0;
    padding: 2px clamp(12px, 1.1vw, 18px) 10px;
    list-style: none;
    overflow-y: auto;
    scrollbar-color: rgba(100, 116, 139, 0.35) transparent;
    scrollbar-width: thin;
}

.cs-avail-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border: 1px solid transparent;
    border-radius: 11px;
    background: rgba(255, 255, 255, 0.58);
    transition: background 0.18s ease, border-color 0.18s ease;
}

.cs-avail-row:hover {
    border-color: var(--cs-line-strong);
    background: rgba(255, 255, 255, 0.9);
}

.cs-avail-row.is-blocked {
    opacity: 0.72;
}

.cs-avail-logo {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    border-radius: 9px;
    background: rgba(255, 255, 255, 0.85);
    box-shadow: 0 2px 8px -4px rgba(15, 23, 42, 0.3);
}

.cs-avail-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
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
    font-size: clamp(11px, 0.82vw, 13px);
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
    padding: 1px 6px;
    border-radius: 999px;
    font-size: clamp(9px, 0.62vw, 10.5px);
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
    font-size: clamp(9.5px, 0.68vw, 11px);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 右栏渠道行的两把锁徽标：换号锁琥珀 / 会话锁靛紫（与实时状态页同系） */
.cs-avail-locks {
    display: flex;
    flex-wrap: wrap;
    gap: 3px 5px;
    margin-top: 1px;
}

.cs-lock-chip {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: clamp(9px, 0.62vw, 10.5px);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.cs-lock-chip.is-switch {
    background: var(--cs-warn-soft);
    color: var(--cs-warn);
}

.cs-lock-chip.is-session {
    background: rgba(91, 33, 182, 0.1);
    color: #5b21b6;
}

.cs-avail-count {
    color: var(--cs-text);
    font-family: var(--font-mono);
    font-size: clamp(12px, 0.86vw, 14px);
    font-weight: 650;
    font-variant-numeric: tabular-nums;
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

.cs-drawer-title h3 {
    margin: 7px 0 0;
    overflow: hidden;
    font-family: var(--font-mono);
    font-size: clamp(16px, 1.22vw, 21px);
    font-weight: 700;
    text-overflow: ellipsis;
    white-space: nowrap;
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
    color: var(--cs-brand);
    font-size: 18px;
    font-weight: 700;
    line-height: 1;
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
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px 10px;
    padding: 3px 0;
    color: var(--cs-muted);
    font-size: clamp(10px, 0.7vw, 11.5px);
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

@media (max-width: 760px) {
    .cs-chain-card {
        grid-template-columns: minmax(0, 1fr) auto;
        row-gap: 8px;
    }

    .cs-chain-pairs {
        grid-column: 1 / -1;
        order: 3;
    }

    .cs-chain-side {
        grid-column: 2;
    }
}

/* ── 减少动态效果 ───────────────────────────────────────── */
@media (prefers-reduced-motion: reduce) {
    .cs-blob,
    .cs-pulse,
    .cs-skeleton-card,
    .cs-avail-meter-fill,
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
