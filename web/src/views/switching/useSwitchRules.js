import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { fetchConfig } from '../../api.js';
import { fmtDuration, fmtTokens } from '../../format.js';
import {
    FIXED_FAILURE_SEC,
    ROUTING_DURATION_DEFAULTS,
    CONTEXT_CAP_MIN_TOKENS
} from '../../../../shared/failureDurations.js';

/**
 * 「换号规则」五环页共享数据：配置轮询 + 生效值 + 各环悬停说明 + 环 3 排序口径。
 *
 * 拆分前整页是一个组件，拆成五个阶段页后各页各拉一份配置会出现刷新节奏和数字口径漂移；
 * 这里把取数、兜底与文案统一收在一处，五个页面只负责各自的模板。
 * - 数字全部实时读路由配置；配置没配的键按代码默认值显示（与 scheduler / proxy 同一口径）。
 * - 规则本体在 server/src 的 scheduler.js（选路排序）/ channelState.js（换号锁与冷却）/ proxy.js（失败分级与重试）。
 * - 渠道专属规则与各种固定时长统一在 shared/failureDurations.js（前后端同一份），页面兜底与固定值都从这里读。
 */
const REFRESH_MS = 60 * 1000;

/**
 * 数值取值：只有没配（null / undefined / NaN）才用默认；显式 0 照用。
 * 后端 routingStore 允许 0，调度器 / proxy 用 ?? 取值，0 是有效配置（例如把换号锁关掉）；
 * 把 0 当没配会让页面显示 20 秒、实际却是 0 秒，口径对不上。
 */
function numOr(value, fallback) {
    if (value === null || value === undefined) {
        return fallback;
    }
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

/** 排队策略是否「忙时排队」：queue 取值算排队，其他取值一律直接拒。 */
function isQueuePolicy(value) {
    return String(value || 'queue') === 'queue';
}

export function useSwitchRules() {
    const routing = ref({});
    const loading = ref(false);
    const updatedAt = ref(0);
    let timer = null;

    async function refreshLocal() {
        loading.value = true;
        try {
            const payload = await fetchConfig();
            routing.value = payload.routing ?? {};
            updatedAt.value = Date.now();
        } catch {
            // 读不到就保留上次数据（首帧空对象时按默认值显示）
        } finally {
            loading.value = false;
        }
    }

    /**
     * 页面用到的全部生效值：与后端取值口径一一对应。
     * - 0 照用（换号锁 / 冷却 / 排队都可以配 0）；
     * - 字符折算比、默认输出量为 0 时后端会回落到默认值，这里同样回落；
     * - 重试次数后端 Math.max(1, …)，页面也按至少 1 次显示。
     */
    const eff = computed(() => {
        const r = routing.value;
        const charsPerToken = numOr(r.estimateCharsPerToken, 1.5);
        const defaultMaxTokens = numOr(r.defaultMaxTokens, 16000);
        let publicMaxInput = numOr(r.publicModelMaxInputTokens, 500000);
        if (publicMaxInput <= 0) {
            publicMaxInput = 500000;
        }
        let publicMaxOutput = numOr(r.publicModelMaxOutputTokens, 100000);
        if (publicMaxOutput <= 0) {
            publicMaxOutput = 100000;
        }
        const tierOutputCap = numOr(r.tierOutputCap, 64000);
        let outputCapLimit = publicMaxOutput;
        if (tierOutputCap > 0 && tierOutputCap < publicMaxOutput) {
            outputCapLimit = tierOutputCap;
        }
        return {
            lock: numOr(r.switchLockSec, ROUTING_DURATION_DEFAULTS.switchLockSec),
            lockRefreshWithin: numOr(r.switchLockRefreshWithinSec, ROUTING_DURATION_DEFAULTS.switchLockRefreshWithinSec),
            lockRefreshTo: numOr(r.switchLockRefreshToSec, ROUTING_DURATION_DEFAULTS.switchLockRefreshToSec),
            failLock: numOr(r.callFailSwitchLockSec, ROUTING_DURATION_DEFAULTS.callFailSwitchLockSec),
            maxInFlight: numOr(r.maxInFlightPerChannel, 2),
            acctCd: numOr(r.accountCooldownSec, ROUTING_DURATION_DEFAULTS.accountCooldownSec),
            // 锁号作用域（参数页 lockScope）：account = 只锁该号；channelEgress = 429 限流时锁「渠道 + 出口」
            lockScope: String(r.lockScope ?? 'account') === 'channelEgress' ? 'channelEgress' : 'account',
            hardCd: numOr(r.accountHardBlockSec, ROUTING_DURATION_DEFAULTS.accountHardBlockSec),
            backoff: numOr(r.channelBackoffSec, ROUTING_DURATION_DEFAULTS.channelBackoffSec),
            slowSec: numOr(r.slowFirstByteSec, ROUTING_DURATION_DEFAULTS.slowFirstByteSec),
            slowBackoff: numOr(r.slowChannelBackoffSec, ROUTING_DURATION_DEFAULTS.slowChannelBackoffSec),
            slowAcctCd: numOr(r.slowAccountCooldownSec, ROUTING_DURATION_DEFAULTS.slowAccountCooldownSec),
            attempts: Math.max(1, numOr(r.proxyAttempts, 3)),
            queueSec: numOr(r.queueTimeoutSec, ROUTING_DURATION_DEFAULTS.queueTimeoutSec),
            routeEmptyRetry: numOr(r.routeEmptyRetrySec, ROUTING_DURATION_DEFAULTS.routeEmptyRetrySec),
            contextCap: numOr(r.contextCapSec, ROUTING_DURATION_DEFAULTS.contextCapSec),
            regionBlock: numOr(r.regionBlockSec, ROUTING_DURATION_DEFAULTS.regionBlockSec),
            accountModelExclude: numOr(r.accountModelExcludeSec, ROUTING_DURATION_DEFAULTS.accountModelExcludeSec),
            permanentCd: numOr(r.permanentBlockSec, ROUTING_DURATION_DEFAULTS.permanentBlockSec),
            featureBlock: numOr(r.featureBlockSec, ROUTING_DURATION_DEFAULTS.featureBlockSec),
            retryWindow: numOr(r.retryBudgetWindowSec, ROUTING_DURATION_DEFAULTS.retryBudgetWindowSec),
            retryRatio: numOr(r.retryBudgetRatio, 0.2),
            charsPerToken: charsPerToken > 0 ? charsPerToken : 1.5,
            defaultMaxTokens: defaultMaxTokens > 0 ? defaultMaxTokens : 16000,
            publicMaxInput,
            publicMaxOutput,
            outputCapLimit,
            tierOutputCap,
            // 升级计数与 config.js DEFAULTS.routing.rateLimitEscalateCount 同值（当前 3；此前写 5，页面兜底与后端默认分叉）
            escalateCount: numOr(r.rateLimitEscalateCount, 3),
            // 升级要求的最少账号数 / 单号兜底次数：与 config.js 的 DEFAULTS 同源（默认 2 / 6）
            escalateAccounts: numOr(r.rateLimitEscalateAccounts, 2),
            escalateSameAccountCount: numOr(r.rateLimitEscalateSameAccountCount, 6),
            escalateWindow: numOr(r.rateLimitEscalateWindowSec, ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec),
            escalateBlock: numOr(r.rateLimitEscalateBlockSec, ROUTING_DURATION_DEFAULTS.rateLimitEscalateBlockSec)
        };
    });

    /**
     * 没渠道可接时的兜底一句话：两种策略业务含义不同，逐支写，不拼三元。
     * queue = 排队等位等渠道空出来（先进先出，渠道一空出来立刻唤醒队首）；其他 = 忙时当场回 429。
     */
    const overflowLine = computed(() => {
        if (isQueuePolicy(routing.value.overflowPolicy)) {
            return `排队最多等 ${eff.value.queueSec} 秒，超时回 429「没有可用渠道」（先来后到，渠道一空出来立刻唤醒队首）`;
        }
        return '不排队，忙时直接回 429「没有可用渠道」';
    });

    /** 各环的悬停长说明：配置数字实时拼进文案；必须 :title 绑定，普通属性不插值。 */
    const stageTitles = computed(() => {
        const e = eff.value;
        const stage1 = `① 上下文：以同一会话上一单成功响应返回的 token 数为锚（total_tokens，缺省用 prompt_tokens + completion_tokens），新增粗估差值先按「上一单真实 prompt_tokens ÷ 上次字符粗估」折成真 token，再扣上一单回复的 completion_tokens（防重复计）；首单、没有会话 id、历史压缩（本轮粗估比上次小）或样本比例失真时按消息字符数 ÷ ${e.charsPerToken} 粗估（宁多勿少，向上取整；每条消息另加 8 字开销）；再按对外模型最大上下文 ${fmtTokens(e.publicMaxInput)} 封顶；\n② 输出要多少（各上限取最小的那个）：\n    · 客户端说要多大：请求里的 max_tokens / max_completion_tokens；不传按 ${fmtTokens(e.defaultMaxTokens)} 算\n    · 上一单实际吐多大：同一会话上一单成功响应返回的 completion_tokens（首单没有返回数就跳过这条）\n    · 封顶：输出要多少最多算到 ${fmtTokens(e.outputCapLimit)}（对外模型最大输出 ${fmtTokens(e.publicMaxOutput)} 与 tierOutputCap ${fmtTokens(e.tierOutputCap)} 取小，0 = 不额外封顶；建议对齐档位表输出线，卡在两档中间会让按封顶算的请求跳到下一档）\n③ 定档：按上下文与输出需求，顺次找第一条「上下文够 && 输出够」的规格（最小够用），不再按固定门槛一步跳最大档；\n④ 输出比最大规格还大：不卡档位，渠道内改挑输出最大的条目兜底。`;
        const stage2 = `渠道候选 11 关（全过才有票，逐关淘汰）：\n① 档位够：模型池号（人工指定优先）≥ 这个请求要的档；\n② 没停用：「模型清单」里没被停用（目录没同步时放行）；\n③ 条目没被排除：不在 route_empty 的临时排除期（能力未声明 ${fmtDuration(FIXED_FAILURE_SEC.routeEmptyCapabilityExclude * 1000)} / 其它 ${fmtDuration(e.routeEmptyRetry * 1000)}），每百万 token 价没超上限；\n④ 有号可用：该「渠道×模型」下至少 1 个账号过 11 项检查；\n⑤ 并发没满：进行中 < ${e.maxInFlight}（跨池跨模型合计）；\n⑥ 没在换号：换号互斥；\n⑦ 渠道没冷却：5xx / 连不上 / 返回非 JSON 的退避（${e.backoff} 秒）、慢请求退避（${e.slowBackoff} 秒）都已到期；\n⑧ 换号档放行：活跃号能接这个请求 / 渠道还没活跃号 / 进行中清零且锁空闲——三选一；\n⑨ 视觉够（只挡带图请求）：人工三态（跟随目录 / 有 / 无）优先于目录声明，运行时图片屏蔽始终优先；\n⑩ 工具够（只挡带工具请求）：人工三态（跟随目录 / 支持 / 不支持）优先于目录声明；账号被上游标过「不支持工具」的逐个跳过；\n⑪ 上下文够：请求估算 ≤ min(目录声明, 人工上限, 自动上限)，超了跳过该条目。\n活跃号接不了这个请求且进行中没清零时，宁可整渠道不接，也不硬换号。`;
        const stage3 = `渠道内先挑「代表模型」：模型评分高 → 官方来源 → 档位最小（人工指定优先，最小够用）→ 上下文最小 → 输出最小 → 池内顺位。\n再跨渠道排主次：尝试顺序（1 起，按渠道「本单可服务条目」的最小规格档从小到大；低档有实测且差距到阈值时高档越档先试，中性不让位）→ 模型评分 → 实测健康分 → 官方来源 → 换号档（直连 > 激活 > 换号）→ 进行中最少 → 最久没服务 → 渠道名。\n口径可切：「运行参数」页「渠道优先顺序」选 capDesc 就退回老口径（直接按模型评分高的先上）。\n档位装不下时渠道内反过来：谁输出大挑谁；跨渠道仍按上面的键排序。`;
        const stage4 = `选号三档（从轻到重）：\n① 活跃号直连——活跃号能接这个请求直接用，不算换号（只在活跃号能服务的模型条目里挑）；\n② 首次激活——渠道还没活跃号，第一次给它定号，同样上锁 ${fmtDuration(e.lock * 1000)}；\n③ 换号——渠道内最后手段，两段式：拿锁（没在换号 + 锁空闲 + 进行中清零）→ 换 → 再锁 ${fmtDuration(e.lock * 1000)}（同渠道两次换号至少隔这么久；零额度 / 网关限制器拦下导致的换号锁至少 ${FIXED_FAILURE_SEC.blockedSwitchLockSec} 秒 = 1 小时，只加不缩）。\n惩罚类失败（不含额度耗尽、纯客户端错误等豁免项）会给该渠道加换号锁 ${e.failLock} 秒（独立于账号锁）：锁期内「锁空闲」不成立，换号档不可用，请求只能换其他渠道。\n挑号：从轮换游标位置起挑下一个过检查的号，挑之前再核 8 项检查（单号组不重核），全不中整个请求重选。`;
        const stage5 = `失败分级（撞错谁歇多久）：\n失败后按 shouldPunishChannel 判定要不要给该渠道加一把换号锁 ${e.failLock} 秒（独立于账号锁）：锁期内同渠道不换号，本单重试与后续请求只能换其他渠道；额度耗尽类（429 / 402 / 403 / 400 的余额或积分耗尽，见下方专门一行）、纯客户端错误（400 / 404 / 413 / 422，其中 400 命中额度规则的除外）、渠道参数 / 上下文不兼容（豆包 710020202 / tabbit 工具预算 / CodeArts 10MiB 等，本单还会排除该条目不再重撞）、403 区域限制、号×模型不可用、网关 503 限制器拦下、图片能力失败不加这把锁；其中网关 503 限制器拦下虽不加这把失败换号锁，但会单独给该渠道加至少 ${FIXED_FAILURE_SEC.blockedSwitchLockSec} 秒（1 小时）的换号锁；\n额度耗尽（429 / 402 / 403 / 400 的余额 / 积分 / 配额耗尽，如 insufficient_quota、积分不足、额度不足；渠道专属规则与号×模型规则优先）→ 只冷却该号，不加换号锁、不退避渠道、不计 429 升级，本单换号 / 换渠道重试：上游给了可信恢复时间（reset_at / retry_after / Retry-After 响应头，24 小时内）就按它冷却、只保 ${FIXED_FAILURE_SEC.upstreamRecoverMinSec} 秒下限（不抖动），没给时间才按兜底 ${e.acctCd} 秒 ±20% 抖动（同样不低于 60 秒）；\n429 真限流 → 该号冷却：上游给了可信恢复时间（reset_at / retry_after / Retry-After 响应头，24 小时内）就按它冷却、只保 ${FIXED_FAILURE_SEC.upstreamRecoverMinSec} 秒下限（网关对没给时间的 429 自己兜底 60 秒），没给时间才按兜底 ${e.acctCd} 秒 ±20% 抖动；同一个渠道在最近 ${Math.round(e.escalateWindow / 60)} 分钟内累计撞满 ${e.escalateCount} 次、且涉及至少 ${e.escalateAccounts} 个不同账号，才升级成锁 ${fmtDuration(e.escalateBlock * 1000)}（同一个号自己撞满 ${e.escalateSameAccountCount} 次也升级；升级次数配 0 = 整条规则关闭）；\n401 上游凭证失效 → 该号长冷却 ${e.hardCd} 秒，本单换渠道重试；credential_scope 为 provider / model（共享凭证）时，同时排除该「渠道 × 模型」条目 ${e.hardCd} 秒；网关自身 Key 失效的 401 不重试，原样回客户端；\n未识别 403 被拒（未命中上方额度 / 区域 / 特性 / 繁忙 / 号×模型等前置规则的）→ 该号长冷却 ${e.hardCd} 秒，不重试，错误原样回客户端，失败换号锁照加；\n403 特性限制（仅支持单轮 / 不支持工具）→ 不歇号，只打工具标记 ${fmtDuration(e.featureBlock * 1000)}，带工具的请求跳过该号，不带工具的照常用；本单换渠道重试；\n403 上游繁忙（系统繁忙 / 使用人数较多 / 请稍后重试）→ 该号冷却 ${e.acctCd} 秒，本单换渠道重试；\n403 区域限制（这个模型在这个地区不给用）→ 不锁号（同渠道换号出口地区一样），只排除该「渠道 × 模型」条目 ${fmtDuration(e.regionBlock * 1000)}，本单换渠道重试；\n403 号×模型不可用（这个号没提供 / 没权限用这个模型，如豆包工作、Trae「当前账号未提供所选模型」、百度搭子 model_access_denied；按错误码判，400 / 403 / 502 都收）→ 不锁整号（该号其他模型照常）、不退避渠道，只排除该「账号 × 模型」组合 ${fmtDuration(e.accountModelExclude * 1000)}；本单先在同渠道换号，号穷尽后选路自然换到别的渠道；\n渠道专属失败（LobsterAI / Loomy / Trae / Tabbit / CodeArts / OfficeAce / qwenwork / Zcode2API）见同组「渠道专属失败」页；\n400 / 404（未命中渠道规则、且未命中额度耗尽码或文案的）→ 不重试、不冷却账号、也不加换号锁（纯客户端错误不罚渠道），把上游状态码原样回给客户端（命中额度耗尽的 400 按上方额度耗尽处理）；\n单号组缺失 → 该号短冷却 ${fmtDuration(FIXED_FAILURE_SEC.noGroupCooldown * 1000)}（固定），本单换渠道重试；\n5xx / 连不上 / 返回非 JSON → 整渠道退避 ${e.backoff} 秒；\n上游响应慢（超过 ${e.slowSec} 秒仍没收到真实数据帧；网关心跳注释行「: keepalive」不算首块、不解除定时）→ 整渠道退避 ${e.slowBackoff} 秒 + 该号冷却 ${e.slowAcctCd} 秒；\n流式首帧错误帧（还没写回客户端；跳过心跳注释行后的首个真实帧就是错误帧）→ 先按帧内文案匹配渠道专属规则 / 过载，未命中按连接层失败（整渠道退避 ${e.backoff} 秒），本单换渠道重试；\n客户端先断开 / 流空闲超时（120 秒没有真实内容帧或错误帧；空块 / 保活 / 只带 role、usage、[DONE] 的帧不续命） / 读失败 → 本次直接结束，不重试不冷却；流内错误帧（已开始输出后上游才回错误帧，哪怕客户端收到后立刻断开）→ 本单已开始输出、换不了渠道：按帧内文案匹配渠道专属规则（如 AMD Token Factory 模型容量满 → 只排除该「渠道 × 模型」条目 ${FIXED_FAILURE_SEC.amdModelCapacityExclude} 秒；Loomy 上游 502 超时 → 整渠道退避 ${FIXED_FAILURE_SEC.loomyTimeoutBackoff} 秒），未命中按连接层退避该渠道；同时释放会话绑定，下一单重新选路改绑。\n失败后重新选路重试（最多 ${e.attempts} 次转发；失败渠道已上换号锁，只能换其他渠道），全失败回 502。\n重试预算：${Math.round(e.retryWindow)} 秒窗口内「重试数 ≤ max(3, 请求数 × ${e.retryRatio})」，挡住重试风暴；**本单第一次重试不受预算约束**（跨渠道兜底不能被窗口统计掐掉），第 2 次起才查预算；占比上限配 0 = 紧急停重试（那时连第一次也不放）。\n没渠道可接：${overflowLine.value}。`;
        const stageVendor = `渠道专属失败（先按渠道识别，命中就按这里处理；没命中回「失败重试」页）：\nLobsterAI 额度码 40301（错误体 upstream_code）→ 只冷却该号 ${fmtDuration(FIXED_FAILURE_SEC.lobsteraiCreditLock * 1000)}（固定值），不退避渠道，本单换渠道重试（账号无该模型权益 / 积分耗尽，签到补分后同号即恢复）；\nLobsterAI 风控码 40302（错误体 upstream_code）→ 该号锁 ${fmtDuration(FIXED_FAILURE_SEC.lobsteraiAccountFreeze * 1000)} + 整渠道退避 ${fmtDuration(FIXED_FAILURE_SEC.lobsteraiChannelFreeze * 1000)}（固定值），本单换渠道重试；\nLobsterAI 拒收请求（400，无 upstream_code，文案「LobsterAI 未接受本次请求，请检查模型和请求参数」）→ 不锁号、不退避渠道、不排除条目，本单换渠道重试（只有非流式请求撞它，同渠道流式请求同等上下文照常 200）；\nLoomy 上游 4xx（400 / 413 / 422，错误码以 _upstream 结尾）→ 该号锁 ${fmtDuration(FIXED_FAILURE_SEC.loomyAccountLock * 1000)} + 整渠道退避 ${fmtDuration(FIXED_FAILURE_SEC.loomyChannelBackoff * 1000)}（固定值），本单换渠道重试；\nLoomy 上游 502 超时（文案含「上游返回 502: 响应超时」）→ 整渠道退避 ${fmtDuration(FIXED_FAILURE_SEC.loomyTimeoutBackoff * 1000)}（固定值），不锁号、不排除条目，本单换渠道重试（流内错误帧已开始输出、下一单绕开）；\nTrae 传输失败（502，trae_transport / 文案「上游未接受本次请求」）→ 只排除该「渠道 × 模型」条目 ${fmtDuration(FIXED_FAILURE_SEC.traeModelExclude * 1000)}（固定值），同渠道其它模型照常，本单换渠道重试；\nTabbit 工具声明超预算（400 / 413 / 422，web_tools_invalid_request / 文案含「输入预算」）→ 本单换渠道（该条目本单排除，同一单不再重撞）；大请求（估算 ≥ ${CONTEXT_CAP_MIN_TOKENS / 10000} 万 token）记该条目 ${fmtDuration(e.contextCap * 1000)} 上下文上限；\nCodeArts 请求体超上限（400 / 413，codearts_invalid_input（插件自查）/ InferHub.001001005.400（上游网关直拒）/ 文案「CodeArts 网关只接受 10 MB 以内的请求」）→ 本单换渠道（该条目本单排除，同一单不再重撞）；大请求（估算 ≥ ${CONTEXT_CAP_MIN_TOKENS / 10000} 万 token）记该条目 ${fmtDuration(e.contextCap * 1000)} 上下文上限（10 MiB 只属于 CodeArts 一家，换渠道大概率能接）；\nCodeArts 内容审核拒答（400 / 403，content_filter / codearts_content_blocked / 正文含「InferHub.ModelArts.81011」/「内容策略终止」）→ 不锁号（内容触发与号无关，同渠道换号只会再废一个号）、不退避渠道，只把该条目排除 ${fmtDuration(FIXED_FAILURE_SEC.codeartsContentRefuseExclude * 1000)}（固定值），本单换渠道重试，到期自动恢复；\nCodeArts 账号积分耗尽（400 / 403，正文含「TM.00001050」/「credits have been exhausted」）→ 只冷却该号 ${fmtDuration(FIXED_FAILURE_SEC.codeartsCreditLock * 1000)}（固定值），不退避渠道、不罚渠道换号锁，本单换渠道重试（积分耗尽是号的问题，同渠道其它号余额正常）；\nCodeArts 上游 400 无业务码（400，正文只有「Upstream HTTP 400」）→ 只冷却该号 ${fmtDuration(FIXED_FAILURE_SEC.codeartsBare400Lock * 1000)}（固定值），不退避渠道、不罚渠道换号锁，本单换渠道重试（插件解析不出上游业务码时的兜底，实测撞它的号余额读数为 0）；\nqwenwork 上游拒绝访问（403，runtime_upstream_error / 文案「上游拒绝了本次访问」）→ 该号冷却 ${fmtDuration(FIXED_FAILURE_SEC.qwenworkRefusedAccountLock * 1000)}、该条目排除 ${fmtDuration(FIXED_FAILURE_SEC.qwenworkRefusedModelExclude * 1000)}（固定值），不退避整条渠道、不加失败换号锁，本单换渠道重试（实测多个不同账号都撞它，不是凭证失效）；
OfficeAce AppKey 失效（401，正文含 APIG.1009 / AppKey or AppSecret is invalid）→ 只冷却该号 ${fmtDuration(FIXED_FAILURE_SEC.officeaceAuthLock * 1000)}（固定值），不退避渠道、不加失败换号锁，本单换渠道重试（上游鉴权偶发拒绝，同号一分钟后又可 200）；
OfficeAce 未接入华为云 MaaS（400，MaaSNotLinked）→ 冷却该号 ${fmtDuration(FIXED_FAILURE_SEC.officeaceMaasLock * 1000)}（固定值），本单换渠道重试（账号凭据缺 modelAppKey，需人工到 OfficeAce 客户端接入一次，同步后自动恢复）；
Zcode2API 模型不可用（404，unsupported_model / model_not_allowed / model not found）→ 只排除该「渠道 × 模型」条目 ${FIXED_FAILURE_SEC.zcode2apiModelExclude} 秒（固定值），不锁号、不退避渠道，本单换渠道重试；
Zcode2API 专用 key / 账号凭证被拒（401 / 403）→ 只冷却该号 ${Math.round(FIXED_FAILURE_SEC.zcode2apiAuthLock / 60)} 分钟（固定值），不退避渠道、不加失败换号锁，本单换渠道重试；
AMD Token Factory 模型容量满（429 或流内错误帧，文案含「is at capacity」/ model_concurrency_rate_limit_exceeded）→ 只排除该「渠道 × 模型」条目 ${FIXED_FAILURE_SEC.amdModelCapacityExclude} 秒（固定值），不锁号、不退避渠道、不加失败换号锁；首帧错误帧本单换渠道重试，流内错误帧本单已开始输出、下一单绕开；
Trae 推理内容循环（流内错误帧，文案含「reasoning content loop」）→ 只排除该「渠道 × 模型」条目 ${FIXED_FAILURE_SEC.traeReasoningLoopExclude} 秒（固定值），不锁号、不退避渠道、不加失败换号锁；首帧错误帧本单换渠道重试，流内错误帧本单已开始输出、下一单绕开；
Trae 空收尾（agent 任务 turn 结束但零输出，流内错误帧，文案含「ended its turn unfinished」/「answered nothing」）→ 只排除该「渠道 × 模型」条目 ${FIXED_FAILURE_SEC.traeEmptyTurnExclude} 秒（固定值），不锁号、不退避渠道、不加失败换号锁；首帧错误帧本单换渠道重试，流内错误帧本单已开始输出、下一单绕开；
WorkBuddy 模型级限流（429 / 上游 6004，文案含「超出频率限制」「切换其他模型」或 hub 的模型冷却提示）→ 只排除该「号 × 模型」到上游 reset 时刻（24 小时信任上限，保 60 秒下限），不锁整号、不走出口连带、不退避渠道、不加失败换号锁，同号其它模型和其它号照常，本单换号 / 换渠道重试。`;
        return { stage1, stage2, stage3, stage4, stage5, stageVendor };
    });

    /**
     * 环 3 两段排序的完整口径：胶囊串（速览）与明细表（详情）共用这一份数据，
     * 胶囊悬停提示就是明细表「查什么」一列，改口径只改这里，不会两处说两样。
     */
    const sortStages = computed(() => {
        return [
            {
                key: 'inner',
                label: '渠道内挑模型',
                lead: '每个有票渠道先选出「代表模型条目」，一个渠道只出一个代表',
                rows: [
                    { k: '模型评分', pill: '模型评分高', d: '看「排行榜补录」页：\n① 先取这一行的「自定义分」\n② 没配就用 AIHOT 编程分\n③ 都没配归「其他」组垫底\n归类（展开成员里的「归到」）决定它算哪一行的分\n调度时按来源类型比例扣减：官转 0 / 自部署 -5% / 转售 -10% / 未证 -12% / 无法确认 -15%（调度排名页显示的是减完的分）' },
                    { k: '官方来源', pill: '官方来源', d: '看「模型清单」页「精度判定」列：点名厂牌（如 GLM官方（智谱））= 1；「无法确认 · 无权重证据」或「无法确认 · 该渠道未见此模型托管记录」= 0。官方渠道上「未收录该模型」的，调度仍算 1' },
                    { k: '档位最小', pill: '档位最小', d: '看「池模型管理」页「最高可服务规格（按能力）」列（人工指定优先），挑最小够用的，省成本' },
                    { k: '上下文最小', pill: '上下文最小', d: '看「模型清单」页「上下文窗口」列，小的优先' },
                    { k: '输出最小', pill: '输出最小', d: '看「模型清单」页「最大输出 Token」列，小的优先' },
                    { k: '池内顺位', pill: '池内顺位', d: '全平按网关池表成员原序：同一个池里，成员表从上往下排，小的优先（页面不单列显示）' }
                ],
                special: '输出需求比最大规格还大：每个渠道内改挑输出最大的条目（其他键让位）；跨渠道仍按上面的键正常排'
            },
            {
                key: 'cross',
                label: '跨渠道挑冠军',
                lead: '各渠道带着自己的代表条目同场比拼，选出冠军渠道',
                rows: [
                    { k: '尝试顺序', pill: '尝试顺序', d: '看「调度排名」页「尝试顺序」列（1 起）：按渠道「本单可服务条目」的最小规格档从小到大编号（明细页按模型分节展示）\n小规格（小上下文 / 小输出）先试，大规格留兜底；同档并列，同档内再比后面的键\n低档渠道有实测且健康分比高档差到阈值（运行参数「健康分越档阈值」，默认 30 分）以上时，高档越档先试；中性 / 样本不足不让位（保护新渠道）\n口径可切：「运行参数」页「渠道优先顺序」选 capDesc 就退回老口径（直接按模型评分高的先上）' },
                    { k: '模型评分', pill: '模型评分高', d: '看「调度排名」页「模型评分」列（代表模型那一行）：官转不扣，中转站按来源比例扣 5%–15%；同一尝试顺序内评分高的优先' },
                    { k: '实测健康分', pill: '实测健康分', d: '看「调度排名」页「实测健康分」列（代表模型那一行）：近半衰期窗口的成功率与首字延迟，高的优先\n样本不足按中性分；可在「运行参数」页关掉这一键' },
                    { k: '官方来源', pill: '官方来源', d: '看「模型清单」页「精度判定」列（代表模型那一行）：点名厂牌 = 1，否则 0' },
                    { k: '换号档', pill: '换号档', d: '看「调度排名」页「换号档」列：活跃号能直连 = 0，首次激活 = 1，要换号 = 2，小的优先。它排在实测健康分与官方来源后面——别的渠道同档更强照样换渠道，换号档只在同分内防反复换号', warn: true },
                    { k: '进行中最少', pill: '进行中最少', d: '看「调度排名」页「进行中」列（与实时状态页同源）：该渠道此刻没跑完的请求数，少的优先' },
                    { k: '最久没服务', pill: '最久没服务', d: '看「调度排名」页「最久没服务」列：上一单结束得最早的优先（轮流用）' },
                    { k: '渠道名', pill: '渠道名', d: '看「调度排名」页「渠道」列：还平就按渠道名排序，纯兜底' }
                ],
                special: null
            }
        ];
    });

    onMounted(() => {
        refreshLocal();
        timer = setInterval(refreshLocal, REFRESH_MS);
    });

    onBeforeUnmount(() => {
        if (timer) {
            clearInterval(timer);
        }
    });

    return {
        routing,
        loading,
        updatedAt,
        refreshLocal,
        eff,
        overflowLine,
        stageTitles,
        sortStages
    };
}
