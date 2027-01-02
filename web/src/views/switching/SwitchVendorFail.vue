<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import SwitchShell from './SwitchShell.vue';
import { useSwitchRules } from './useSwitchRules.js';
import { fmtDuration } from '../../format.js';
import { fetchExternalInflight } from '../../api.js';
import { fetchModelDisable, restoreModelDisable } from '../../api.js';
import { askConfirm } from '../../confirm.js';
import { FIXED_FAILURE_SEC, CONTEXT_CAP_MIN_TOKENS, EXTERNAL_INFLIGHT_POLICY } from '../../../../shared/failureDurations.js';
import { ENTRY_FUSE_POLICY } from '../../../../shared/failureDurations.js';
import { fmtDateTime } from '../../format.js';
import { EXTERNAL_INFLIGHT_TARGETS, PANEL_INFLIGHT_CODE } from '../../../../shared/externalInflight.js';
// 规则表已下沉 shared，前后端同一份；展示层只读结构，不再把 server 模块拉进浏览器包。
import { PROVIDER_FAILURE_RULES } from '../../../../shared/providerFailureRules.js';
import { accessIdOfRow, ensureChannelMeta, providerLabel, familyMembersOf } from '../../composables/useChannelMeta.js';
import AccessChip from '../../components/AccessChip.vue';

/**
 * 换号规则 · 渠道专属失败：按渠道识别的失败，怎么认、歇谁、歇多久、影响面。
 * 通用分级（429 / 401 / 403 / 5xx / 慢响应等）留在「失败重试」页，本页只写各渠道的专属规则。
 *
 * 多接入（2026-12-08）：规则表每条带 access 字段（'agent2api' / 'zcode2api' / '*' 通配），
 * 页面按接入分组展示 —— 同一家上游在不同接入里可能吃不同的规则。
 */
const props = defineProps({
    /** 只看这个接入的规则（'agent2api' / 'zcode2api'…）；空 = 全部，按接入分组 */
    accessId: { type: String, default: '' }
});

const { loading, updatedAt, refreshLocal, eff, stageTitles } = useSwitchRules();

/**
 * 外部并发闸的实时读数（只读）：受闸渠道的上游入口当前处理中几路、上限几路。
 * 读不到就不显示数字，只保留规则说明。
 *
 * 页面开着时按 5 秒跟一轮（后端自己每秒刷一次读数）：只在挂载时读一次的话，
 * 页面上的「进行中」会一直停在进页那一刻，跟旁边「读数每秒刷新」的说明对不上。
 */
const gate = ref(null);
const GATE_REFRESH_MS = 5000;
let gateTimer = null;

async function loadGate() {
    try {
        gate.value = await fetchExternalInflight();
    } catch {
        gate.value = null;
    }
}

onMounted(() => {
    loadGate();
    gateTimer = setInterval(loadGate, GATE_REFRESH_MS);
});

onBeforeUnmount(() => {
    if (gateTimer) {
        clearInterval(gateTimer);
        gateTimer = null;
    }
});

/**
 * 条目级熔断与自动停用（只读名单 + 人工恢复）：
 * 同一「渠道 × 模型」被上游反复明确拒绝时，熔断只摘条目、不罚整条渠道；跨时段反复熔断
 * 升级成自动停用，写进 Router 自己的停用名单（不动网关的模型启停）。
 * 口径与阈值见 shared/failureDurations.js 的 ENTRY_FUSE_POLICY。
 */
const disableState = ref(null);
const disableError = ref('');
const disableNotice = ref('');
const restoringKey = ref('');
const DISABLE_REFRESH_MS = 30000;
let disableTimer = null;

async function loadDisable() {
    try {
        disableState.value = await fetchModelDisable();
    } catch (error) {
        // 读不到保留上一次读数；错误显示在名单上方，不白屏
        disableError.value = error?.message || String(error);
    }
}

/** 恢复一个被自动停用的条目：先确认（恢复后下一轮选路就会重新用它）。 */
async function restoreEntry(row) {
    const label = `${providerLabel(row.provider)} / ${row.model}`;
    const ok = await askConfirm({
        title: `恢复「${label}」？`,
        text: '恢复后下一轮选路就会重新用它。',
        okText: '恢复'
    });
    if (!ok) {
        return;
    }
    const key = `${row.provider}|${row.model}`;
    restoringKey.value = key;
    disableError.value = '';
    disableNotice.value = '';
    try {
        await restoreModelDisable(row.provider, row.model);
        disableNotice.value = `已恢复：${label}`;
        await loadDisable();
    } catch (error) {
        disableError.value = error?.message || String(error);
    } finally {
        restoringKey.value = '';
    }
}

const disabledItems = computed(() => (Array.isArray(disableState.value?.items) ? disableState.value.items : []));
const fuseWatching = computed(() => (Array.isArray(disableState.value?.watching) ? disableState.value.watching : []));

onMounted(() => {
    loadDisable();
    disableTimer = setInterval(loadDisable, DISABLE_REFRESH_MS);
});

onBeforeUnmount(() => {
    if (disableTimer) {
        clearInterval(disableTimer);
        disableTimer = null;
    }
});

/** 入口读数文案：有新鲜读数写「处理中 x / 上限 y」，否则写「暂无读数（放行）」。 */
function gateReading(target) {
    const live = (gate.value?.targets ?? []).find(item => item.provider === target.provider);
    if (!live || !live.fresh) {
        return '暂无读数（放行）';
    }
    return `进行中 ${live.inflight} / 上限 ${live.maxConcurrent}`;
}

/**
 * 入口处理中数最多到几路还可以发：发出去之后仍要给其它调用方留够 reserve 路。
 * 上限比 reserve 还小时算出来是负数（如上限 2、要留 2 路 → -1），
 * 那说明这条渠道永远发不出去，写成「0 路」会误导成「空着就能发」，单独说清。
 */
function gateThreshold(target) {
    const live = (gate.value?.targets ?? []).find(item => item.provider === target.provider);
    const max = Number(live?.maxConcurrent);
    if (!Number.isFinite(max) || max <= 0) {
        return '—';
    }
    const allowed = max - 1 - target.reserve;
    if (allowed < 0) {
        return '0 路（上限还不够留够预留）';
    }
    return `${allowed} 路`;
}

/**
 * 每条专属规则覆盖哪些渠道（2026-12-06 起按渠道族）：
 * 规则表里的 provider 是族键，同族插件条目（<base>-plugin / <base>-cn）同样吃这条规则
 * ——后端 matchProviderRule 就是这么匹配的。但族成员必须读**实际族表**
 * （/api/router/families，familyMembersOf），不能按后缀硬猜：lobsterai / loomy 没有插件条目，
 * 写出来就是假信息。族表没载入时退回规则自己的 provider。
 */
const ruleCoverage = computed(() => {
    const byProvider = new Map();
    for (const rule of PROVIDER_FAILURE_RULES) {
        const base = String(rule.provider ?? '');
        if (!base) {
            continue;
        }
        if (!byProvider.has(base)) {
            byProvider.set(base, familyMembersOf(base));
        }
    }
    return byProvider;
});

/**
 * 规则覆盖渠道的人话：主渠道显示名 + 族成员 id（有成员才列；成员读实际族表）。
 * 非 Agent2API 接入的规则按「接入id::渠道id」复合键查标签表，裸渠道 id 在标签表里查不到。
 */
function coverageOf(provider, accessId = '') {
    const ids = ruleCoverage.value.get(provider) ?? [provider];
    const key = accessId && accessId !== 'agent2api' ? `${accessId}::${provider}` : provider;
    const head = providerLabel(key, { withAccess: false }) || provider;
    if (ids.length <= 1) {
        return head;
    }
    return head + '（族：' + ids.join(' / ') + '）';
}

/**
 * 规则所属接入：规则表的 access 字段（'agent2api' / 'zcode2api' / '*' 通配）。
 * 没写 access 的历史条目按 Agent2API 算 —— 这张表本来就是网关那家的规则。
 */
function accessOfRule(rule) {
    return String(rule.access ?? 'agent2api');
}

/**
 * 每条规则的展示文案：规则表只给识别条件与处置参数，页面负责翻成人话。
 * 键是规则 id；表里新增规则时没有文案也能渲染（下面 fallbackRow 兜住，不丢行）。
 * lock / impact 里用到运行时配置（eff.*）的，做成函数，配置改了页面刷新即跟上。
 */
const ROW_TEXT = {
    'lobsterai-credit-40301': {
        how: 'LobsterAI 额度码 40301（错误体 upstream_code）',
        who: '该号',
        lock: () => `冷却 ${fmtDuration(FIXED_FAILURE_SEC.lobsteraiCreditLock * 1000)}（固定值）`,
        impact: () => `账号对该模型无权益 / 积分耗尽（跑爆积分后撞它，签到补分后同号即恢复）；只歇该号、不退避渠道，本单换渠道重试；失败换号锁 ${fmtDuration(eff.value.failLock * 1000)} 秒内同渠道不换号，到期后自动改用同渠道其它号`,
        rowClass: 'row-acct'
    },
    'lobsterai-risk-40302': {
        how: 'LobsterAI 风控码 40302（错误体 upstream_code）',
        who: '该号 + 整渠道',
        lock: () => `号锁 ${fmtDuration(FIXED_FAILURE_SEC.lobsteraiAccountFreeze * 1000)} / 渠道退避 ${fmtDuration(FIXED_FAILURE_SEC.lobsteraiChannelFreeze * 1000)}`,
        impact: () => `上游临时限制账号，换号撞同一堵墙；本单换渠道重试，客户端拿到正常回答；冻结期间整条 LobsterAI 不接新单，${fmtDuration(FIXED_FAILURE_SEC.lobsteraiChannelFreeze * 1000)} 后坏号仍在冷却、自动改用同渠道其它号`,
        rowClass: 'row-acct'
    },
    'lobsterai-reject-400': {
        how: 'LobsterAI 拒收请求（400，无 upstream_code，文案「LobsterAI 未接受本次请求，请检查模型和请求参数」）',
        who: '不歇谁（本单换渠道）',
        lock: () => '不冷却 / 不退避 / 不排除',
        impact: () => '实测只有非流式请求撞它（同渠道流式请求同等上下文照常 200），是渠道对请求形态的拒收、不是客户端参数错；本单换渠道重试，客户端拿到正常回答',
        rowClass: ''
    },
    'loomy-upstream-bad-request': {
        how: 'Loomy 上游 4xx（400 / 413 / 422，错误码以 _upstream 结尾）',
        who: '该号 + 整渠道',
        lock: () => `号锁 ${fmtDuration(FIXED_FAILURE_SEC.loomyAccountLock * 1000)} / 渠道退避 ${fmtDuration(FIXED_FAILURE_SEC.loomyChannelBackoff * 1000)}（固定值）`,
        impact: () => `插件判定请求参数不兼容、要求换 provider；本单换渠道重试，客户端拿到正常回答；冻结期间整条 Loomy 不接新单，${fmtDuration(FIXED_FAILURE_SEC.loomyChannelBackoff * 1000)} 后坏号仍在冷却、自动改用同渠道其它号`,
        rowClass: 'row-acct'
    },
    'loomy-upstream-timeout': {
        how: 'Loomy 上游 502 超时（文案含「上游返回 502: 响应超时」）',
        who: '整条渠道（不锁号）',
        lock: () => `渠道退避 ${fmtDuration(FIXED_FAILURE_SEC.loomyTimeoutBackoff * 1000)}（固定值）`,
        impact: () => '长流请求上游超时（实测 606 秒后回流内错误帧）；不锁号、不排除条目；流内错误帧已开始输出本单只能失败收口，下一单重新选路避开 Loomy；首帧错误帧本单换渠道重试',
        rowClass: 'row-chan'
    },
    'trae-transport-502': {
        how: 'Trae 传输失败（502，trae_transport / 文案「上游未接受本次请求」）',
        who: '该「渠道 × 模型」条目',
        lock: () => `排除 ${fmtDuration(FIXED_FAILURE_SEC.traeModelExclude * 1000)}（固定值）`,
        impact: () => '插件判定连接或服务异常；只挡这一条，同渠道其它模型照常；本单换渠道重试',
        rowClass: 'row-chan'
    },
    'tabbit-tools-budget': {
        how: 'Tabbit 工具声明超预算（400 / 413 / 422，web_tools_invalid_request / 文案含「输入预算」）',
        who: '该「渠道 × 模型」条目',
        lock: () => `大请求（估算 ≥ ${CONTEXT_CAP_MIN_TOKENS / 10000} 万 token）记 ${fmtDuration(eff.value.contextCap * 1000)} 上下文上限`,
        impact: () => '本单换渠道重试；后续同样大的请求绕开该条目，小请求照常',
        rowClass: 'row-chan'
    },
    'codearts-body-limit': {
        how: 'CodeArts 请求体超上限（400，codearts_invalid_input / 文案「CodeArts 请求约 N MiB，超过上游 10 MiB 上限」）',
        who: '该「渠道 × 模型」条目',
        lock: () => `大请求（估算 ≥ ${CONTEXT_CAP_MIN_TOKENS / 10000} 万 token）记 ${fmtDuration(eff.value.contextCap * 1000)} 上下文上限`,
        impact: () => '插件转发前自查请求体超过上游 10 MiB 硬上限（只属于 CodeArts 一家，accio 64 MiB、deepseek-web 32 MiB 都更宽）；本单换渠道重试；后续同样大的请求绕开该条目，小请求照常',
        rowClass: 'row-chan'
    },
    'codearts-content-refused': {
        how: 'CodeArts 内容审核拒答（400 / 403，content_filter / codearts_content_blocked / 正文含「InferHub.ModelArts.81011」/「内容策略终止」）',
        who: '该「渠道 × 模型」条目',
        lock: () => `排除 ${fmtDuration(FIXED_FAILURE_SEC.codeartsContentRefuseExclude * 1000)}（固定值）`,
        impact: () => `上游内容审核判「不该回答」，内容触发与号无关——不锁号（同渠道换号只会再废一个号）、不退避渠道；本单换渠道重试，${fmtDuration(FIXED_FAILURE_SEC.codeartsContentRefuseExclude * 1000)} 后该条目自动恢复，不误伤后续正常内容`,
        rowClass: 'row-chan'
    },
    'codearts-credit-exhausted': {
        how: 'CodeArts 账号积分耗尽（400 / 403，正文含「TM.00001050」/「credits have been exhausted」）',
        who: '该号',
        lock: () => `冷却 ${fmtDuration(FIXED_FAILURE_SEC.codeartsCreditLock * 1000)}（固定值）`,
        impact: () => '账号活动积分用完（上游提示领取活动积分或升级套餐）；积分耗尽是号的问题、同渠道其它号余额正常——只歇该号、不退避渠道、不罚渠道换号锁，本单换渠道重试，客户端拿到正常回答；余额闸读到 0 后同号不会再被选中',
        rowClass: 'row-acct'
    },
    'raccoon-credit-400': {
        how: 'raccoon 账号积分不足（400，upstream_code 1000007 / 文案「积分余额不足」）',
        who: '该号',
        lock: () => `冷却 ${fmtDuration(FIXED_FAILURE_SEC.raccoonCreditLock * 1000)}（固定值）`,
        impact: () => '账号可用积分不够一次请求（余额快照可能还显示剩余几十积分、不够一次消耗，零额度硬闸拦不住）；积分不足是号的问题、同渠道其它号余额正常——只歇该号、不退避渠道、不罚渠道换号锁，本单换号重试，客户端拿到正常回答',
        rowClass: 'row-acct'
    },
    'codearts-bare-400': {
        how: 'CodeArts 上游 400 无业务码（400，正文只有「Upstream HTTP 400」）',
        who: '该号',
        lock: () => `冷却 ${fmtDuration(FIXED_FAILURE_SEC.codeartsBare400Lock * 1000)}（固定值）`,
        impact: () => '插件解析不出上游业务码时只回这一句；实测这批失败请求都是流式请求、且撞它的号余额读数为 0（网关随后回 503「限制器拦下」），是账号侧的问题、不是请求形态被拒；'
            + '只冷却该号、不退避渠道、不加失败换号锁，本单换渠道重试，客户端拿到正常回答；'
            + '余额闸读到 0 后同号不再被选中，到期自动恢复',
        rowClass: 'row-acct'
    },
    'officeace-auth-invalid': {
        how: 'OfficeAce AppKey 偶发失效（401，正文含「APIG.1009」/「AppKey or AppSecret is invalid」）',
        who: '该号',
        lock: () => `冷却 ${fmtDuration(FIXED_FAILURE_SEC.officeaceAuthLock * 1000)}（固定值）`,
        impact: () => '华为 MaaS 回 AppKey / AppSecret 无效，但实测同号撞完 401 一分钟后又能 200——是上游鉴权偶发拒绝，不是凭证永久失效；只歇该号一小段、不退避渠道、不罚渠道换号锁，本单换渠道重试，客户端拿到正常回答',
        rowClass: 'row-acct'
    },
    'officeace-maas-not-linked': {
        how: 'OfficeAce 未接入华为云 MaaS（400，MaaSNotLinked / 文案「还没有接入华为云 MaaS」）',
        who: '该号',
        lock: () => `冷却 ${fmtDuration(FIXED_FAILURE_SEC.officeaceMaasLock * 1000)}（固定值）`,
        impact: () => '账号能登录但凭据里没有 modelAppKey，要到 OfficeAce 客户端完成一次「接入华为云 MaaS 模型」；这是账号配置缺口、与请求内容无关，只歇该号一段时间、本单换渠道重试，接入后下一轮同步自动恢复',
        rowClass: 'row-acct'
    },
    'qwenwork-upstream-refused': {
        how: 'qwenwork 上游拒绝访问（403，runtime_upstream_error / 文案「上游拒绝了本次访问，请检查权限、策略或服务地区」）',
        who: '该号 + 该「渠道 × 模型」条目',
        lock: () => `号冷却 ${fmtDuration(FIXED_FAILURE_SEC.qwenworkRefusedAccountLock * 1000)} / 条目排除 ${fmtDuration(FIXED_FAILURE_SEC.qwenworkRefusedModelExclude * 1000)}（固定值）`,
        impact: () => '网关把上游策略性拒绝包成通用 403，实测同一天多个不同账号都撞它、同渠道另一个号照常——不是凭证失效；只歇该号与该条目、不退避整条渠道、不加失败换号锁，本单换渠道重试，客户端拿到正常回答',
        rowClass: 'row-acct'
    },
    /**
     * zcode2api 接入的两条（2026-12-08 从适配器搬进规则表）。
     * 这两条都声明 punishChannel=false：只处理本接入自己的问题，不退避整条渠道、不加失败换号锁。
     */
    'zcode2api-model-unavailable': {
        how: 'Zcode2API 模型不可用（404，错误码或文案含 unsupported_model / model_not_allowed / model not found，不分大小写）',
        who: '该「渠道 × 模型」条目',
        lock: () => `排除 ${fmtDuration(FIXED_FAILURE_SEC.zcode2apiModelExclude * 1000)}（固定值）`,
        impact: () => '上游不认这个模型（没上架 / 没权限），不是客户端参数错也不是号坏：不锁号、不退避渠道、不加失败换号锁，只把这个条目挡一段时间，本单换渠道重试，客户端拿到正常回答',
        rowClass: 'row-chan'
    },
    'zcode2api-key-denied': {
        how: 'Zcode2API 专用 key / 账号凭证被拒（401 / 403，无额外识别条件）',
        who: '该号',
        lock: () => `冷却 ${fmtDuration(FIXED_FAILURE_SEC.zcode2apiAuthLock * 1000)}（固定值）`,
        impact: () => '专用 key 或账号凭证被拒：只冷却该号，不退避渠道（同渠道别的号照常）、不加失败换号锁；本单换渠道重试，错误不透传给客户端',
        rowClass: 'row-acct'
    }
};

// MiniMax Code M 套餐限制（2026-12-16 加）：DeepSeek-Flash 只对 M 套餐开放，通用 403 兜底会当
// 凭证失效（不重试、原样透传、锁号 1 小时）——客户端只看到「API Key 验证失败」，所以单列一条按条目排除。
ROW_TEXT['minimax-code-plan-model-403'] = {
    how: 'minimax-code 返回 403 且文案含「is not available to this MiniMax Code account」'
        + '或「serves it with an M Plan」（model X is not available to this MiniMax Code account'
        + ' (MiniMax 1008): MiniMax Code serves it with an M Plan (Go, Explore, Build or Scale)）',
    who: '该「渠道 × 模型」条目',
    lock: () => `排除 ${fmtDuration(FIXED_FAILURE_SEC.minimaxPlanModelExclude * 1000)}（固定值）`,
    impact: () => '账号没买 M 套餐，上游明确不给这个号用这个模型（同号其它模型照常，实测 MiniMax-M3.1-Flash 正常）：'
        + '不是凭证失效，不锁号、不退避渠道、不加失败换号锁、不透传；只把该条目挡一段时间，本单换渠道重试，'
        + '客户端拿到正常回答；到期自动重试',
    rowClass: 'row-chan'
};

// MiniMax Code 额度码 1008（2026-12-11 加）：额度类先只歇号，跨号反复撞同一条目交给条目级熔断
ROW_TEXT['minimax-code-credit-1008'] = {
    how: 'MiniMax Code 上游业务码 1008，或文案含「insufficient balance (1008)」（usage limit reached: insufficient balance，'
        + 'type = rate_limit_exceeded，reset_at 为尝试后 10 分钟起、连撞翻倍）',
    who: '该号',
    lock: () => `冷却 ${fmtDuration(FIXED_FAILURE_SEC.minimaxCreditLock * 1000)}（固定值）`,
    impact: () => '额度类先只歇该号：不退避渠道、不加失败换号锁，本单换号 / 换渠道重试；'
        + '同号其它模型照常（实测 MiniMax-M3.1-Flash 正常）。跨账号反复撞同一条目由「条目级熔断」接手：'
        + '先摘条目、跨时段累计够久自动停用',
    rowClass: 'row-acct'
};

// ModelScope 多模态下载超时（2026-12-13 加）：上游拉图偶发超时被通用 400 误透传，按图片能力失败短屏蔽
ROW_TEXT['modelscope-vision-timeout-400'] = {
    how: 'ModelScope 返回 400 且文案含「multimodal download failure」（Temporary multimodal download failure: timeout，'
        + '上游在拉取请求里的图片素材时超时，不分大小写）',
    who: '该「渠道 × 模型」条目的图片能力',
    lock: () => `图片屏蔽 ${fmtDuration(FIXED_FAILURE_SEC.modelscopeVisionTimeoutBlock * 1000)}（固定值）`,
    impact: () => '上游偶发拉图超时（实测失败后 74 秒同渠道同模型带同样的图就 200 了），不是渠道不支持图片：'
        + '不锁号、不退避渠道、不加失败换号锁；本单换渠道重试，该条目图片能力短屏蔽（只挡带图请求，纯文本照常），到期自动恢复',
    rowClass: ''
};

// ModelScope 模型无推理 provider：通用 400 会把「Model id ... has no provider supported」误透传成整单失败
ROW_TEXT['modelscope-no-provider-400'] = {
    how: 'ModelScope 返回 400 且文案含「has no provider supported」（Model id : ... has no provider supported，不分大小写）',
    who: '该「渠道 × 模型」条目',
    lock: () => `排除 ${fmtDuration(FIXED_FAILURE_SEC.modelscopeNoProviderExclude * 1000)}（固定值）`,
    impact: () => '模型仓在 ModelScope 上、但没有推理 provider 支持这个模型——不是号坏也不是客户端参数错：'
        + '不锁号、不退避渠道、不加失败换号锁，只把这个条目挡一段时间，本单换渠道重试，客户端拿到正常回答；到期自动重试',
    rowClass: 'row-chan'
};

// AMD Token Factory 模型容量满：429 / 流内错误帧按模型级并发满处置，只排除条目、不锁号不退渠道
ROW_TEXT['amd-token-factory-model-capacity'] = {
    how: 'AMD Token Factory 返回 429 或流内错误帧（HTTP 200 之后），文案含「is at capacity」'
        + '或「model_concurrency_rate_limit_exceeded」（Model \'...\' is at capacity; you can also use another model）',
    who: '该「渠道 × 模型」条目',
    lock: () => `排除 ${fmtDuration(FIXED_FAILURE_SEC.amdModelCapacityExclude * 1000)}（固定值）`,
    impact: () => '上游模型级并发满（同渠道其它模型照常、与账号无关）：不锁号、不退避渠道、不加失败换号锁；'
        + '只排除该条目一段时间。首帧错误帧（还没写回客户端）本单换渠道重试；'
        + '流内错误帧（已开始输出）本单只能失败收口，下一单绕开该条目',
    rowClass: 'row-chan'
};

// Trae 推理内容循环：Trae CN 检测到模型思考内容循环重复后终止本单，按条目短排除处置
ROW_TEXT['trae-reasoning-loop'] = {
    how: 'Trae / Trae CN 返回流内错误帧（HTTP 200 之后）或错误体，文案含「reasoning content loop」'
        + '（Trae CN: reasoning content loop detected，业务码 4000013，不分大小写）',
    who: '该「渠道 × 模型」条目',
    lock: () => `排除 ${fmtDuration(FIXED_FAILURE_SEC.traeReasoningLoopExclude * 1000)}（固定值）`,
    impact: () => '模型思考内容陷入循环重复，被 Trae CN 上游中途终止（单次生成问题、与账号无关）：'
        + '不锁号、不退避渠道、不加失败换号锁；只排除该条目一段时间。'
        + '首帧错误帧（还没写回客户端）本单换渠道重试；流内错误帧（已开始输出）本单只能失败收口，下一单绕开该条目',
    rowClass: 'row-chan'
};

// Trae 空收尾：agent 任务把自己的 turn 结束了却全程零输出，按条目短排除处置
ROW_TEXT['trae-empty-turn'] = {
    how: 'Trae / Trae CN 返回流内错误帧（HTTP 200 之后）或错误体，文案含「ended its turn unfinished」'
        + '或「answered nothing」（Trae\'s agent task ended its turn unfinished, with nothing said，agent 任务零输出收尾，不分大小写）',
    who: '该「渠道 × 模型」条目',
    lock: () => `排除 ${fmtDuration(FIXED_FAILURE_SEC.traeEmptyTurnExclude * 1000)}（固定值）`,
    impact: () => 'Trae agent 任务把自己的 turn 结束了却全程没说话、也没调任何工具（单次生成 / 会话态偶发问题、与账号无关）：'
        + '不锁号、不退避渠道、不加失败换号锁；只排除该条目一段时间。'
        + '首帧错误帧（还没写回客户端）本单换渠道重试；流内错误帧（已开始输出）本单只能失败收口，下一单绕开该条目',
    rowClass: 'row-chan'
};

// WorkBuddy 模型级限流（2026-12-22 加）：6004 只限「一个号 × 一个模型」，
// 按通用 429 会把整号（+ 出口连带）锁到 reset_at（实测近 22 小时）
ROW_TEXT['workbuddy2api-model-rate-limit'] = {
    how: 'WorkBuddy2API Hub 的 WorkBuddy 账号池渠道返回 429，文案含「超出频率限制」/「切换其他模型」/ "code":6004'
        + '，或 Hub 的模型冷却提示（rate limit reached for this model / cooling the upstream / waiting for the upstream）',
    who: '该「号 × 模型」组合',
    lock: () => '按上游 reset_at 排除该号 × 该模型（24 小时信任上限，保 60 秒下限）；没给恢复时刻按通用 429 兜底冷却',
    impact: () => '上游 6004 是「一个号的一个模型」额度用满 / 限流（同号其它模型照常，与日报管家的模型级限流展示同口径）：'
        + '不锁整号、不走出口连带、不退避渠道、不加失败换号锁、不计 429 升级；只排除该号在该模型上的服务，'
        + '本单换号 / 换渠道重试，其它号和其它模型继续接单',
    rowClass: 'row-acct'
};

// 外部并发闸的规则也在规则表里（id = inflight-limit-<provider>），文案按闸目标动态生成
for (const target of EXTERNAL_INFLIGHT_TARGETS) {
    ROW_TEXT[`inflight-limit-${target.provider}`] = {
        how: `${target.label} 入口并发已满（503，业务码或文案含「${PANEL_INFLIGHT_CODE}」）`,
        who: '整条渠道（不锁号）',
        lock: () => `退避 ${fmtDuration(EXTERNAL_INFLIGHT_POLICY.backoffSec * 1000)} 起步；${Math.round(EXTERNAL_INFLIGHT_POLICY.escalateWindowSec / 60)} 分钟内连续 ${EXTERNAL_INFLIGHT_POLICY.escalateCount} 次升到 ${fmtDuration(EXTERNAL_INFLIGHT_POLICY.escalateBackoffSec * 1000)}`,
        impact: () => '渠道上游是别的号池入口，入口的并发总闸满了——是「此刻忙」不是号坏；不锁号，退避整条渠道，本单换渠道重试，客户端拿到正常回答',
        rowClass: 'row-chan'
    };
}

/**
 * 不属于规则表、但页面上要交代的一行：Trae 签到风控拒绝。
 * 它走签到链路、不参与模型转发，所以规则表里没有；挂到 Trae 所在的接入组里。
 */
const EXTRA_ROWS = [
    {
        key: 'trae-checkin-refuse',
        accessId: 'agent2api',
        provider: 'trae',
        how: 'Trae 签到「暂时拒绝，请稍后手动重试」（每日签到链路，不是模型转发失败）',
        coverage: '—',
        who: '不锁号 / 不锁渠道',
        lock: () => '当天主轮与复检不再打；晚场（19:00–22:00）限 2 次补试',
        impact: () => '风控粘性拒绝：白天连打连拒、晚间放行（网关流水实证跨 0 点资格刷新，不是滚动 24h 窗口）；当晚翻不了案留次日主轮重新分级，账号本身不受影响',
        rowClass: 'row-acct'
    }
];

/**
 * 规则表里没有文案的规则（以后新增的）：按识别条件 + 处置参数渲染一行，
 * 宁可字段少也不丢规则 —— 页面少一行比说错一行更糟。
 */
function fallbackRow(rule) {
    const decision = rule.decision ?? {};
    const parts = [];
    if (decision.accountCooldownSec) {
        parts.push(`号冷却 ${fmtDuration(decision.accountCooldownSec * 1000)}`);
    }
    if (decision.channelBackoffSec) {
        parts.push(`渠道退避 ${fmtDuration(decision.channelBackoffSec * 1000)}`);
    }
    if (decision.modelExcludeSec) {
        parts.push(`条目排除 ${fmtDuration(decision.modelExcludeSec * 1000)}`);
    }
    if (decision.accountModelExcludeSec) {
        parts.push(`号×模型排除 ${fmtDuration(decision.accountModelExcludeSec * 1000)}`);
    }
    if (decision.featureBlock) {
        parts.push(`特性标记 ${decision.featureBlock} ${fmtDuration((decision.featureBlockSec ?? 0) * 1000)}`);
    }
    // 歇谁 / 行色按「罚不罚渠道」分两种业务含义，逐支写，不拼三元。
    // 行色要与 SwitchFail 页的图例同义：红 = 只歇该号，橙 = 歇整条渠道（含只排除条目）。
    // 判据是「有没有渠道级惩罚」而不是单看 punishChannel —— 只排除条目的规则通常写
    // punishChannel=false，但它确实挡住了整条渠道上的这一条，按橙行标才对得上影响面。
    const punishesChannel = decision.punishChannel !== false
        || Boolean(decision.channelBackoffSec)
        || Boolean(decision.modelExcludeSec);
    let who = '该号';
    let rowClass = 'row-acct';
    if (punishesChannel) {
        who = decision.punishChannel === false ? '该「渠道 × 模型」条目（不退避整条渠道）' : '该号 + 整条渠道';
        rowClass = 'row-chan';
    }
    return {
        key: rule.id,
        accessId: accessOfRule(rule),
        provider: rule.provider,
        how: rule.label,
        coverage: coverageOf(rule.provider, accessOfRule(rule)),
        who,
        lock: () => (parts.length > 0 ? parts.join(' / ') : '—'),
        impact: () => (decision.reason ? String(decision.reason) : '—'),
        rowClass
    };
}

/** 规则 id → 展示行（文案表里有就用，没有就兜底），并按接入分组 */
const ruleGroups = computed(() => {
    const byAccess = new Map();
    for (const rule of PROVIDER_FAILURE_RULES) {
        const access = accessOfRule(rule);
        const text = ROW_TEXT[rule.id];
        const row = text
            ? {
                key: rule.id,
                accessId: access,
                provider: rule.provider,
                how: text.how,
                coverage: coverageOf(rule.provider, access),
                who: text.who,
                lock: text.lock,
                impact: text.impact,
                rowClass: text.rowClass
            }
            : fallbackRow(rule);
        if (!byAccess.has(access)) {
            byAccess.set(access, []);
        }
        byAccess.get(access).push(row);
    }
    // 不属于规则表的补充行：挂到同接入、同 provider 的组末尾（组不存在就补一组）
    for (const extra of EXTRA_ROWS) {
        if (!byAccess.has(extra.accessId)) {
            byAccess.set(extra.accessId, []);
        }
        byAccess.get(extra.accessId).push(extra);
    }

    const groups = [];
    for (const [access, rows] of byAccess) {
        if (access === '*') {
            continue;
        }
        groups.push({
            key: access,
            kind: 'access',
            accessId: access,
            // 块名由 AccessChip 显示，title 留空不重复写一遍
            title: '',
            rows
        });
    }
    // 通用规则（access='*'）单独一组，永远排最后
    const universal = byAccess.get('*');
    if (universal) {
        groups.push({ key: '*', kind: 'any', accessId: '', title: '所有接入都吃这些规则', rows: universal });
    }
    return groups;
});

/**
 * 页面实际展示的分组：
 *  - 传了 accessId：只显示「本接入 + 通用」两组，别的接入的规则不占位置（那是别家的口径）；
 *  - 没传：每家接入一组 + 通用一组。
 */
const shownGroups = computed(() => {
    const wanted = props.accessId;
    if (!wanted) {
        return ruleGroups.value;
    }
    return ruleGroups.value.filter((group) => group.kind === 'any' || group.accessId === wanted);
});

/**
 * 是否显示接入块标题：
 * 只有一组且是「通用」（后端旧版本、规则都不带 access）时不显示 —— 一个标题占一行纯属噪音；
 * 其余情况都显示，让人知道这一块属于哪家。
 */
const showGroupHead = computed(() => {
    const groups = shownGroups.value;
    if (groups.length > 1) {
        return true;
    }
    return groups.length === 1 && groups[0].accessId !== '';
});

onMounted(() => {
    ensureChannelMeta().catch(() => {
        // 显示名读不到就显示 provider id
    });
});

/** 回通用失败页：改 hash（带业务段），由 App.vue 的 hashchange 切页。 */
function goFailure() {
    window.location.hash = '#route/sw-fail';
}
</script>

<template>
    <SwitchShell
        :stage="0"
        :flow="false"
        lead="渠道专属失败：先按渠道识别，没命中再走「失败重试」的通用分级"
        :updated-at="updatedAt"
        :loading="loading"
        @refresh="refreshLocal"
    >
        <div class="plan-sw-flow">
            <div class="plan-sw-card" :title="stageTitles.stageVendor">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title">渠道专属失败：按渠道识别，单独定锁</div>
                        <div class="plan-sw-sub">渠道按名识别（LobsterAI / Loomy / Trae / Tabbit / CodeArts / OfficeAce / qwenwork / Zcode2API / WorkBuddy2API Hub），加入口并发已满 · 按接入分组：专属规则只对该接入生效，通用规则所有接入共用 · 其余失败沿用「失败重试」页的通用分级</div>
                    </div>
                </div>
                <div class="plan-sw-legend">
                    <span class="plan-sw-exit-label">行色</span>
                    <span class="sw-chip danger">歇该号</span>
                    <span class="sw-chip warn">歇整渠道 / 条目</span>
                </div>
                <table class="plan-table plan-switch-table">
                    <colgroup>
                        <col class="c-access" />
                        <col class="c-what" />
                        <col class="c-cover" />
                        <col class="c-how" />
                        <col class="c-lock" />
                        <col class="c-impact" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>接入</th>
                            <th>怎么认（上游返回）</th>
                            <th>覆盖渠道（按族）</th>
                            <th>歇谁</th>
                            <th>歇多久</th>
                            <th>影响面</th>
                        </tr>
                    </thead>
                    <tbody>
                        <!-- 空态：本接入没有专属规则也没通用规则时给一句人话 -->
                        <tr v-if="shownGroups.length === 0">
                            <td colspan="6" class="vendor-empty">这个接入没有专属规则，也没有通用规则；失败全部走「失败重试」页的通用分级</td>
                        </tr>
                        <!-- 按接入分组：每组一张小表头（接入 + 规则条数），组内逐条规则；只有一组时不插表头 -->
                        <template v-for="group in shownGroups" :key="group.key">
                            <tr v-if="showGroupHead" class="vendor-group-row">
                                <td colspan="6">
                                    <div class="vendor-group-head">
                                        <AccessChip v-if="group.accessId" :access-id="group.accessId" />
                                        <span v-else class="vendor-group-tag">通用</span>
                                        <span v-if="group.title" class="vendor-group-name">{{ group.title }}</span>
                                        <span class="vendor-group-count">{{ group.rows.length }} 条规则</span>
                                    </div>
                                </td>
                            </tr>
                            <tr v-for="row in group.rows" :key="row.key" :class="row.rowClass">
                                <td class="vendor-access">
                                    <span v-if="row.accessId === '*'" class="vendor-any" title="所有接入都吃这条规则">所有接入</span>
                                    <AccessChip v-else :access-id="accessIdOfRow({ accessId: row.accessId })" />
                                </td>
                                <td>{{ row.how }}</td>
                                <td class="vendor-cover" :title="row.coverage">{{ row.coverage }}</td>
                                <td>{{ row.who }}</td>
                                <td class="num">{{ row.lock() }}</td>
                                <td>{{ row.impact() }}</td>
                            </tr>
                        </template>
                    </tbody>
                </table>
                <div class="plan-sw-cap">发之前先看：外部并发闸</div>
                <div class="plan-notice info">
                    <div v-for="target in EXTERNAL_INFLIGHT_TARGETS" :key="target.provider">
                        {{ providerLabel(`${target.access}::${target.provider}`, { withAccess: false }) || target.label }} 的上游入口当前 <b>{{ gateReading(target) }}</b>。
                        入口进行中不超过 <b>{{ gateThreshold(target) }}</b> 才发（发出去之后仍给入口的其它调用方留 {{ target.reserve }} 路）；
                        超过就只跳过这一次、不写冷却，下一个请求重新看。
                    </div>
                    后端每秒刷新读数、本页每 5 秒跟一轮；读不到或读数过期一律放行，真被入口拒掉再按上一行的规则退避。
                </div>
                <div class="plan-sw-cap">与通用规则的关系</div>
                <div class="plan-notice info">
                    先按渠道专属识别（错误码 / 文案 / 渠道 id），命中就按上表处理；没命中再回「失败重试」页按 429 / 401 / 403 / 5xx / 慢响应等通用分级处理。
                    渠道专属规则不改变通用重试上限与重试预算。
                    <br />按渠道族命中：规则表里的渠道是族键，同一家上游的插件条目（<code>&lt;base&gt;-plugin</code> / <code>&lt;base&gt;-cn</code>，如 <code>trae-cn</code>、<code>codearts-plugin</code>）同样吃这条规则，
                    「覆盖渠道」列已按族列出；同族共享惩罚状态（单活跃号 / 进行中 / 退避 / 换号锁 / 条目排除），一处撞规则全族生效。
                </div>
                <div class="plan-sw-exit">
                    <span class="plan-sw-exit-label">出口</span>
                    <span class="sw-chip ok">命中渠道规则 → 按本页锁号 / 退避 / 排除条目</span>
                    <span class="sw-chip info">没命中 → 回「失败重试」页按通用分级</span>
                </div>
                <div class="plan-sw-more">
                    <button class="btn small" type="button" @click="goFailure">← 回「失败重试」页看通用分级</button>
                </div>
            </div>
            <div class="plan-sw-card plan-sw-fuse">
                <div class="plan-sw-head">
                    <div>
                        <div class="plan-sw-title">条目级熔断与自动停用</div>
                        <div class="plan-sw-sub">
                            同一「渠道 × 模型」被上游明确拒绝（429 / 额度 / 上游繁忙 / 拒绝访问）时，先只摘这个条目：
                            不锁号、不退避渠道、到期自动恢复；跨时段反复熔断再升级成自动停用。
                            只停 Router 自己的选路，不动网关的模型启停。
                        </div>
                    </div>
                </div>
                <div class="plan-notice info">
                    第 1 级（条目熔断）：{{ fmtDuration(ENTRY_FUSE_POLICY.windowSec * 1000) }} 内被拒满
                    {{ ENTRY_FUSE_POLICY.tripHits }} 次且涉及 ≥ {{ ENTRY_FUSE_POLICY.tripAccounts }} 个不同账号
                    → 该条目排除 {{ fmtDuration(ENTRY_FUSE_POLICY.excludeSec * 1000) }}；
                    第 2 级（自动停用）：{{ fmtDuration(ENTRY_FUSE_POLICY.disableWindowSec * 1000) }} 内熔断 ≥
                    {{ ENTRY_FUSE_POLICY.disableTrips }} 次且首次熔断距今 ≥ {{ fmtDuration(ENTRY_FUSE_POLICY.disableSpanSec * 1000) }}，
                    或窗口内命中 ≥ {{ ENTRY_FUSE_POLICY.disableHits }} 次、涉及 ≥ {{ ENTRY_FUSE_POLICY.disableAccounts }} 个账号
                    且首末命中跨度 ≥ {{ fmtDuration(ENTRY_FUSE_POLICY.heavySpanSec * 1000) }} → 写进下面的停用名单。
                    护栏：该渠道没有别的可用条目时不摘（照旧按「失败重试」页的通用罚则处理）。
                </div>
                <div v-if="disableError" class="plan-notice danger">{{ disableError }}</div>
                <div v-if="disableNotice" class="plan-notice info">{{ disableNotice }}</div>
                <div class="plan-sw-cap">自动停用名单（人工恢复后下一轮选路即恢复）</div>
                <table class="plan-table plan-switch-table">
                    <colgroup>
                        <col class="c-access" />
                        <col class="c-what" />
                        <col class="c-lock" />
                        <col class="c-impact" />
                        <col class="c-cover" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>接入</th>
                            <th>渠道 × 模型</th>
                            <th>停用时刻</th>
                            <th>原因（窗口内命中 / 涉及账号 / 熔断次数）</th>
                            <th>操作</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-if="disabledItems.length === 0">
                            <td colspan="5" class="vendor-empty">当前没有自动停用的条目</td>
                        </tr>
                        <tr v-for="row in disabledItems" :key="`${row.provider}|${row.model}`">
                            <td class="vendor-access">
                                <AccessChip :access-id="accessIdOfRow({ provider: row.provider })" />
                            </td>
                            <td>{{ providerLabel(row.provider) }} / <code>{{ row.model }}</code></td>
                            <td>{{ fmtDateTime(row.disabledAt) }}</td>
                            <td>{{ row.reason }}（{{ row.hits }} / {{ row.accounts }} / {{ row.trips }}）</td>
                            <td>
                                <button
                                    class="btn small"
                                    type="button"
                                    :disabled="restoringKey === `${row.provider}|${row.model}`"
                                    @click="restoreEntry(row)"
                                >
                                    {{ restoringKey === `${row.provider}|${row.model}` ? '恢复中…' : '恢复' }}
                                </button>
                            </td>
                        </tr>
                    </tbody>
                </table>
                <div class="plan-sw-cap">正在观察（窗口内被拒但还没到熔断阈值）</div>
                <table class="plan-table plan-switch-table">
                    <colgroup>
                        <col class="c-access" />
                        <col class="c-what" />
                        <col class="c-lock" />
                        <col class="c-impact" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>接入</th>
                            <th>渠道 × 模型</th>
                            <th>窗口内命中 / 涉及账号</th>
                            <th>首次 → 最近命中</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-if="fuseWatching.length === 0">
                            <td colspan="4" class="vendor-empty">窗口内没有被上游明确拒绝的条目</td>
                        </tr>
                        <tr v-for="row in fuseWatching" :key="`${row.provider}|${row.model}`">
                            <td class="vendor-access">
                                <AccessChip :access-id="accessIdOfRow({ provider: row.provider })" />
                            </td>
                            <td>{{ providerLabel(row.provider) }} / <code>{{ row.model }}</code></td>
                            <td>{{ row.hits }} / {{ row.accounts }}</td>
                            <td>{{ fmtDateTime(row.firstHitAt) }} → {{ fmtDateTime(row.lastHitAt) }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </div>
    </SwitchShell>
</template>

<style scoped>
/* ── 渠道专属失败：按渠道的失败表（白卡 / 左 2px 语义条 / 轻底说明，只在本页生效）── */

.plan-sw-flow {
    padding: 12px 14px 14px;
}

.plan-sw-card {
    margin: 0;
    padding: 0;
    overflow: hidden;
    border: 1px solid #e4e9f3;
    border-radius: var(--radius);
    background: linear-gradient(180deg, #ffffff 0%, #fdfdff 46%, #fafbfe 100%);
    box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.9),
        0 1px 2px rgba(16, 24, 40, 0.04),
        0 16px 34px -28px rgba(30, 41, 89, 0.30);
}

.plan-sw-head {
    padding: 14px 16px 10px;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #fcfdff 0%, #f8faff 100%);
}

.plan-sw-title {
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
}

.plan-sw-sub {
    margin-top: 4px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
}

.plan-sw-legend {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 0 16px 10px;
}

.plan-sw-exit-label {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #f8fafd 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
}

.plan-table {
    width: 100%;
    table-layout: fixed;
}

.plan-table th {
    position: static;
    height: 34px;
    padding: 0 12px;
    border-top: 0;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #f8fafd 0%, #f1f4fa 100%);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    white-space: nowrap;
}

.plan-table.plan-switch-table td {
    height: 40px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--line);
    color: var(--text-soft);
    font-size: 12.5px;
    line-height: 1.6;
    vertical-align: middle;
    overflow-wrap: anywhere;
    white-space: pre-line;
}

.plan-table tbody tr:hover td {
    background: #f3f7ff;
}

.plan-table tbody tr:last-child td {
    border-bottom: 0;
}

.plan-table.plan-switch-table td:first-child {
    color: var(--text);
    font-weight: 500;
}

.plan-table.plan-switch-table td.num {
    font-variant-numeric: tabular-nums;
}

/* 接入列：只放一枚小胶囊，窄一点；列宽在页面内定义（styles.css 里没有这一列） */
.plan-switch-table col.c-access {
    width: 96px;
}

.plan-table.plan-switch-table td.vendor-access {
    white-space: nowrap;
}

/* 通用规则（access='*'）：没有具体接入，用中性小字代替徽标 */
.vendor-any {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #f8fafd 0%, #eef1f8 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

/* 空态行：本接入一条规则都没有 */
.plan-table.plan-switch-table td.vendor-empty {
    padding: 18px 12px;
    color: var(--muted);
    font-size: 12px;
    text-align: center;
}

/* 接入分组标题行：浅品牌底分隔带，横跨整表，组与组一眼分得开 */
.plan-table.plan-switch-table tbody tr.vendor-group-row td {
    height: 30px;
    padding: 0 12px;
    border-top: 1px solid #e4e9f3;
    border-bottom: 1px solid var(--line);
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.075) 0%, rgba(79, 70, 229, 0.02) 62%, rgba(79, 70, 229, 0) 100%);
    box-shadow: inset 2px 0 0 rgba(79, 70, 229, 0.30);
}

.plan-table.plan-switch-table tbody tr.vendor-group-row:hover td {
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.075) 0%, rgba(79, 70, 229, 0.02) 62%, rgba(79, 70, 229, 0) 100%);
}

.vendor-group-head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.vendor-group-tag {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 7px;
    border: 1px solid #e2e7f1;
    border-radius: 999px;
    background: linear-gradient(180deg, #ffffff 0%, #f6f8fc 100%);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
}

.vendor-group-name {
    flex: none;
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
}

.vendor-group-count {
    flex: none;
    padding: 0 6px;
    border: 1px solid #dbe4f5;
    border-radius: 999px;
    background: var(--panel);
    color: var(--muted);
    font-size: 10.5px;
    font-weight: 600;
    line-height: 17px;
    font-variant-numeric: tabular-nums;
}

/* 覆盖渠道列：族名 + 成员 id 可能很长，单行省略，悬停看全量 */
.plan-table.plan-switch-table td.vendor-cover {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
    font-size: 11.5px;
}

/* 行语义只留左 2px 色条：红 = 歇该号，橙 = 歇整渠道 / 条目 */
.plan-switch-table tr.row-acct td {
    background: transparent;
}

.plan-switch-table tr.row-chan td {
    background: transparent;
}

.plan-switch-table tr.row-acct:hover td,
.plan-switch-table tr.row-chan:hover td {
    background: #f3f7ff;
}

.plan-switch-table tr.row-acct td:first-child {
    box-shadow: inset 2px 0 0 #f87171;
}

.plan-switch-table tr.row-chan td:first-child {
    box-shadow: inset 2px 0 0 #fbbf24;
}

/* 页内说明与分节标题：浅蓝底说明卡，分节标题带品牌小色条 */
.plan-notice.info {
    margin: 12px 16px;
    padding: 9px 12px;
    border: 1px solid #dbe9fb;
    border-left: 3px solid var(--info);
    border-radius: var(--radius-sm);
    background: linear-gradient(180deg, #f7fbff 0%, #eef7ff 100%);
    color: var(--text-soft);
    font-size: 11.5px;
    line-height: 1.7;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.plan-notice.info b {
    color: var(--text);
    font-weight: 600;
}

.plan-notice.info code {
    padding: 1px 5px;
    border: 1px solid #dbe4f5;
    border-radius: 4px;
    background: var(--panel);
    color: var(--text-soft);
    font-family: var(--font-mono);
    font-size: 11px;
}

.plan-sw-cap {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 0;
    padding: 12px 16px 6px;
    border-top: 1px solid var(--line);
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.045) 0%, rgba(79, 70, 229, 0) 62%);
    color: var(--text);
    font-size: 12.5px;
    font-weight: 600;
}

.plan-sw-cap::before {
    content: "";
    width: 6px;
    height: 6px;
    flex: 0 0 6px;
    border-radius: 2px;
    background: linear-gradient(180deg, #7c7cf6 0%, #4f46e5 100%);
    box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.10);
}

.plan-sw-exit {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 10px 16px 12px;
    border-top: 1px solid var(--line);
    background: linear-gradient(180deg, #fbfcff 0%, #f5f8fe 100%);
}

/* 出口与行色标签：细胶囊 + 小圆点，不用大色块 */
.sw-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 9px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--panel);
    color: var(--text-soft);
    font-size: 11.5px;
    line-height: 1.5;
    white-space: nowrap;
}

.sw-chip::before {
    content: "";
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
    opacity: 0.75;
}

.sw-chip.ok {
    border-color: #bbf7d0;
    background: linear-gradient(180deg, #fbfefc 0%, #f0fbf5 100%);
    color: #047857;
}

.sw-chip.info {
    border-color: #bfdbfe;
    background: linear-gradient(180deg, #fafcff 0%, #eff6ff 100%);
    color: #1d4ed8;
}

.sw-chip.danger {
    border-color: #fecaca;
    background: linear-gradient(180deg, #fffafa 0%, #fff1f1 100%);
    color: #b91c1c;
}

.sw-chip.warn {
    border-color: #fde68a;
    background: linear-gradient(180deg, #fffdf7 0%, #fff7e3 100%);
    color: #b45309;
}

.plan-sw-more {
    margin: 0;
    padding: 12px 16px 14px;
    border-top: 1px solid var(--line);
}

/* ── 条目级熔断与自动停用：第二章卡（与上面规则表同款，仅多一条间距）── */
.plan-sw-card + .plan-sw-card {
    margin-top: 12px;
}

.plan-sw-fuse .plan-table {
    margin-bottom: 4px;
}

.plan-sw-fuse code {
    padding: 0 4px;
    border-radius: 4px;
    background: #f3f5fa;
    color: var(--text);
    font-size: 12px;
}
</style>
