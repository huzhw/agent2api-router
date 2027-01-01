import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { ROUTING_DURATION_DEFAULTS } from '../../shared/failureDurations.js';

/**
 * 配置装载与运行时工具。
 *
 * 启动引导配置（监听、网关、数据库连接）来自 server/config.json（可选，gitignore）
 * 与内置默认值；路由策略配置以 MySQL 为唯一真源（见 routingStore.js）。
 * 网关 Key 只从 DSH 凭据文件或环境变量读取，不写入本服务的任何文件。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 后端根目录（server/） */
export const ROOT_DIR = path.resolve(__dirname, '..');

/** 运行数据目录：日志等（gitignore） */
export const DATA_DIR = path.join(ROOT_DIR, 'data');

/**
 * Magpie 配置目录：此机 Magpie 的配置目录在 Y 盘（%APPDATA% 下没有 providers.json，
 * Router 服务账号的 %APPDATA% 也不在管理员会话里）；可用 MAGPIE_CONFIG_DIR 覆盖。
 */
const MAGPIE_CONFIG_DIR = process.env.MAGPIE_CONFIG_DIR || 'Y:\\00000-AI工具\\magpie\\config';

const CONFIG_FILE = path.join(ROOT_DIR, 'config.json');

export const DEFAULTS = {
    listen: {
        host: '127.0.0.1',
        port: 18796
    },
    db: {
        host: '127.0.0.1',
        port: 13306,
        user: 'root',
        password: '',
        database: 'daily_panel'
    },
    gateway: {
        baseUrl: 'http://127.0.0.1:18795',
        apiKeyFile: '~/.dsh/.credentials.yaml',
        apiKeyEnv: 'AGENT2API_API_KEY',
        dbFile: '~/.agent2api/agent2api.db'
    },
    /**
     * 消耗账本与明细归档的节奏（运营参数，改这里要重启服务）：
     * - ledger.syncMinute：每小时的第几分同步账本；默认 8（错开网关整点的签到与维护）；
     * - archive.syncMin：明细归档每多少分钟搬一轮；0 = 停用自动轮（页面仍可手动补搬）；
     * - archive.keepDays：明细保留天数（含今天），更早的折进日汇总后删；
     * - archive.foldAt：每天几点折叠清理（HH:MM）。
     */
    ledger: {
        syncMinute: 8
    },
    archive: {
        syncMin: 10,
        keepDays: 3,
        foldAt: '04:10'
    },
    /**
     * 对外鉴权（默认关）：enabled=true 且 token 非空时，/v1/* 全部接口与 /api/router/* 的写接口
     * 要求 Authorization: Bearer <token>；/healthz、静态页面与 GET 读接口放行。
     * enabled 但 token 为空视为未启用（启动记一条告警），配置笔误不锁死本机访问。
     * hosts 是 CSRF 同源判定的 Host 白名单：默认只认本机三种写法（防 DNS rebinding ——
     * 攻击域名解析到 127.0.0.1 时 Origin 与 Host 会一样，光同源判定拦不住）；
     * 把管理台挂到反代域名后面时在这里补域名。
     */
    auth: {
        enabled: false,
        token: '',
        hosts: ['127.0.0.1', 'localhost', '[::1]']
    },
    /**
     * 运行时惩罚状态的 Redis 持久化（账号冷却 / 渠道退避 / 429 升级计数 / 特性限制 / 模型排除）。
     * enabled = false 时退回纯内存（重启即丢）；连不上时自动降级内存照跑，恢复后写穿自动续上。
     * 所有键统一走 keyPrefix 前缀，与共享实例上别的系统隔离。
     */
    redis: {
        enabled: true,
        host: '127.0.0.1',
        port: 6379,
        password: '',
        /** 统一前缀：a2a:router:* 只归本服务，恢复与清理都只碰这个前缀 */
        keyPrefix: 'a2a:router:',
        /** 连接超时（毫秒）：起服务时 Redis 没起也别卡住启动 */
        connectTimeoutMs: 2000,
        /** 断线重连间隔（毫秒） */
        reconnectDelayMs: 3000
    },
    /**
     * 上游更新检测：服务进程里调 git.exe 需要绝对路径（NSSM 以 LocalSystem 跑，PATH 没有 Git）。
     * path 留空时自动探测常见安装位置；remote / branch 指向要对比的上游分支。
     */
    git: {
        path: '',
        remote: 'origin',
        branch: 'master'
    },
    sync: {
        accountsIntervalSec: 15,
        usageIntervalSec: 60,
        connectionsIntervalSec: 15,
        iconsIntervalSec: 1800,
        modelsIntervalSec: 10800,
        pluginsIntervalSec: 300,
        groupsIntervalSec: 30,
        publicModelsIntervalSec: 300,
        /** 渠道排序刷新周期（秒）：按消耗账本累计重算 router_channel_order，30 分钟一轮 */
        callCountsIntervalSec: 1800,
        /** 池自动维护周期（秒）：自动加新模型 + 清失效归类 */
        poolAutoIntervalSec: 1800,
        /** 池自动维护开关：false = 只清失效归类，不自动加模型 */
        poolAutoAdd: true,
        /** 每次自动维护最多加几个模型（防上游目录误标 enabled 一次灌爆池） */
        poolAutoMaxPerRun: 5,
        /** 模型价格上限（每百万 token，输入 / 输出任一超过即视为太贵，不加也不留） */
        modelMaxPricePerM: 10,
        /** 自动加入排除名单：命中不进池（写模型 id，任一渠道都算；或 provider|model 限定渠道） */
        poolAutoExclude: ['hy4', 'hy4-flash'],
        /** 模型映射推理等级周期（秒）：启用中的映射设为各模型登记的最高档 */
        modelReasoningIntervalSec: 1800,
        /** 模型映射推理等级开关：false = 不自动设置 */
        modelReasoningAuto: true,
        /** 模型启停清理周期（秒）：禁用知识库认不出的已启用杂模型 */
        modelPruneIntervalSec: 1800,
        /** 模型启停清理开关：false = 不自动禁用 */
        modelPruneAuto: true,
        /** 人工保留名单：只挡「价格超上限」误杀；缺规格 / 无思考能力的挡不住（写模型 id 或 provider|model） */
        modelPruneKeep: ['qwen4-max'],
        /** 自定义渠道每轮启停清理最多禁几条：自定义家没有逐条启停接口，禁用走整表保存（POST /api/custom-providers/models），分批控制单次写入量；0 = 不清自定义渠道 */
        modelPruneCustomMaxPerRun: 50,
        requestTimeoutMs: 15000
    },
    /**
     * 外部并发闸：渠道的上游是别的号池入口（如面板 /wbhub/v1，总闸 4 路）时，
     * 先看入口的并发数再决定发不发；满载只跳过本次，不写冷却。
     * 哪些渠道受闸、探测哪个地址在 shared/externalInflight.js（前后端同一份），这里只放运行参数。
     */
    externalInflight: {
        /** 总开关：false = 不预检（被拒规则仍然生效） */
        enabled: true,
        /** 并发读数的刷新间隔（毫秒） */
        refreshMs: 1000,
        /** 读数超过这个时长没刷新成功视为过期：过期放行，不因监控读不到停掉渠道 */
        staleMs: 5000,
        /** 单次探测超时（毫秒） */
        timeoutMs: 800,
        /** 探测地址覆盖：留空用 shared 表里的默认地址 */
        url: ''
    },
    /**
     * 实测指标快照文件名（默认落在 DATA_DIR 下）；换名可并存多份。
     * 相对文件名由 channelMetrics 解析到 DATA_DIR，绝对路径原样使用（测试指临时目录）。
     */
    metricsSnapshotFile: 'metrics-snapshot.json',
    routing: {
        /**
         * 每渠道（按族）同时处理的请求数上限：全局兜底值。
         * 单个族要单独调时写 channelLimits（键 = 族键），覆盖这里的全局值。
         */
        maxInFlightPerChannel: 2,
        /**
         * 按族（渠道族）单独配的并发上限覆盖：键 = 族键，值 = 该族同时处理几个请求。
         * 没配的族跟随上面的全局值。真源是 MySQL `router_channel_limit` 表，
         * 这里只是形状声明 + 数据库不可用时的空表兜底。
         */
        channelLimits: {},
        /**
         * 美元兑人民币汇率：消耗账本与报表卡的 cost_usd → cost_cny 折算用。
         * 历史日行在同步当时折算并冻结，之后改这里不重算历史；默认 7.1。
         */
        usdCny: 7.1,
        /** 换号后锁的秒数：同渠道两次换号至少隔这么久（15 分钟） */
        switchLockSec: ROUTING_DURATION_DEFAULTS.switchLockSec,
        /**
         * 稳定锁续期：用现有活跃号接请求时，剩余锁窗不足这么多秒就补一次锁（0 = 不续期）。
         * 稳定锁原来只在激活 / 换号 / 失败时写，普通请求不补，锁自然过期后马上又会换号。
         */
        switchLockRefreshWithinSec: ROUTING_DURATION_DEFAULTS.switchLockRefreshWithinSec,
        /** 稳定锁续期补到多少秒（从本次请求时刻起算） */
        switchLockRefreshToSec: ROUTING_DURATION_DEFAULTS.switchLockRefreshToSec,
        /** 调用失败后给渠道加的换号锁秒数：锁期内同渠道不换号，请求只能换渠道 */
        callFailSwitchLockSec: ROUTING_DURATION_DEFAULTS.callFailSwitchLockSec,
        /** 429 / 402 的兜底冷却：只在上游没给恢复时间时用（带可信 reset_at 就按它冷却） */
        accountCooldownSec: ROUTING_DURATION_DEFAULTS.accountCooldownSec,
        accountHardBlockSec: ROUTING_DURATION_DEFAULTS.accountHardBlockSec,
        channelBackoffSec: ROUTING_DURATION_DEFAULTS.channelBackoffSec,
        /** 慢请求判定：发出到首块数据（流式）/ 完整响应（非流式）超过这个秒数算慢，中断并换渠道 */
        slowFirstByteSec: ROUTING_DURATION_DEFAULTS.slowFirstByteSec,
        /** 慢渠道退避秒数：被判慢的渠道锁这么久，后续请求不再选它 */
        slowChannelBackoffSec: ROUTING_DURATION_DEFAULTS.slowChannelBackoffSec,
        /** 慢账号冷却秒数：被判慢时当前号也冷却，换个号再试 */
        slowAccountCooldownSec: ROUTING_DURATION_DEFAULTS.slowAccountCooldownSec,
        proxyAttempts: 3,
        queueTimeoutSec: ROUTING_DURATION_DEFAULTS.queueTimeoutSec,
        overflowPolicy: 'queue',
        estimateCharsPerToken: 1.5,
        defaultMaxTokens: 16000,
        /**
         * 输出需求封顶：档位按 min(客户端声明, 实测 P95 × 安全系数, 这个值, 对外模型最大输出) 算。
         * 客户端声明的是上限（照 /v1/models 广告值抄回），不是本轮真要吐的量；拿声明值定档会把
         * 小输出规格的成员全挡在外面。0 = 这一项不封顶（仍受对外模型最大输出约束）。
         */
        tierOutputCap: 64000,
        /** 输出需求实测系数：近窗口真实输出的 P95 乘这个数当需求，留余量 */
        tierEstimateSafety: 1.5,
        /** 输出需求实测窗口：每个「渠道 × 模型」保留最近多少条真实输出算 P95；样本不足跳过实测、只看声明值与封顶 */
        tierEstimateWindow: 50,
        groupApplyDelayMs: 60,
        modelTiers: {},
        /** 换号流水：内存环形保留条数（按天 JSONL 固定留 7 天） */
        switchLogKeep: 200,
        /** 请求流水：内存环形保留条数（按天 JSONL 固定留 7 天） */
        requestLogKeep: 200,
        /**
         * 对外模型清单（GET /v1/models 下发给客户端的那一条统一代理模型）。
         * 客户端传什么 model 名都照样按档位选渠道与号；名字只决定客户端「看到什么名字」。
         * 最大上下文 / 最大输出同时作为选路需求上限：上下文需求不超过最大上下文，输出需求不超过最大输出，
         * 档位按「最小够用」选，不会超过这两个规格能覆盖的档。
         * id / name 留空 = 按池成员自动拼（publicModelIdentity.js）：
         * 形如 A2A-deepseek4.1f+glm5.3f+minimax3.1f-pool，池里模型升级名字跟着变，不用改配置；
         * 想钉死一个名字在页面「对外模型」填，填了就用填的。
         */
        publicModelId: '',
        publicModelName: '',
        /** 自动拼 id / 名字时是否把非 flash（旗舰）家族也拼进去：默认只报 flash 档 */
        publicModelIncludeFlagship: false,
        /** 对外最大上下文（token）：对外广告上限，同时封顶选路的本轮上下文需求 */
        publicModelMaxInputTokens: 500000,
        /** 对外最大输出（token）：对外广告上限，同时封顶选路的输出需求 */
        publicModelMaxOutputTokens: 100000,
        /**
         * 429 升级锁号：同一个渠道（族）在最近 N 分钟内累计撞满这么多次限流，
         * 且涉及至少 rateLimitEscalateAccounts 个不同账号，就当「结构性不够用」锁一段时间。
         * 单个号反复撞 429 只是它自己被限流，按上游给的恢复时间冷却即可（channelState.noteRateLimit）。
         * count = 0 关掉升级，退回「只按单次冷却」的老口径。
         */
        rateLimitEscalateCount: 3,
        /**
         * 429 升级要求的最少账号数：撞够次数还得涉及这么多不同号才升级。
         * 1 个号撞不停只是它自己被限流（Loomy 上游每次都说 1~2 分钟恢复），不该锁整条渠道。
         * 0 = 不看账号数（退回「按渠道累计次数」的老口径）。
         */
        rateLimitEscalateAccounts: 2,
        /**
         * 429 升级的单号兜底：同一个号在窗口内自己撞满这么多次也升级（单号渠道止损用）。
         * 0 = 关掉这条兜底，只按「多号同撞」判。
         */
        rateLimitEscalateSameAccountCount: 6,
        /**
         * 候选渠道（第二梯队，按族匹配，如 'zcode' 含 zcode-plugin）：
         * 正常渠道能接时不参与选路；正常渠道繁忙（并发满 / 要排队 / 换号锁拿不到 / 没号）
         * 时立刻作为第二梯队接单，不等队列满、不等排队超时、不等请求失败。
         * 候选也接不住才看备选梯队。候选项与正常候选走同一套门卫与换号流程，不是特殊通道。
         * 空数组 = 不启用候选梯队。
         * **名单顺序即梯队内优先级**：靠前先上场，同梯队内位次相同再按评分 / 健康分等原口径排。
         */
        candidateProviders: [],
        /**
         * 备选渠道（第三梯队，按族匹配，命中规则与候选名单同一份）：
         * 正常渠道与候选渠道都接不住时立刻接单，不等队列满、不等排队超时、不等请求失败。
         * 备选也接不住才排队或 429。备选项与正常渠道走同一套门卫与换号流程，不是特殊通道。
         * 空数组 = 不启用备选梯队。
         * **名单顺序即梯队内优先级**：靠前先上场，同梯队内位次相同再按评分 / 健康分等原口径排。
         */
        backupProviders: [],
        /**
         * 推理参数去重白名单（渠道 id / 族键）：
         * 客户端同时发 reasoning_effort（或 reasoningEffort）和 reasoning.effort 时，
         * 只对名单里的渠道删掉 reasoning.effort、保留顶层档位，避免上游 400
         * 「两个推理参数不能同时出现」。空数组 = 不处理任何渠道。
         */
        reasoningDedupeProviders: [],
        /** 429 升级计数窗口（秒）：默认 1 小时 */
        rateLimitEscalateWindowSec: ROUTING_DURATION_DEFAULTS.rateLimitEscalateWindowSec,
        /** 429 升级后的锁号时长（秒）：默认 30 分钟 */
        rateLimitEscalateBlockSec: ROUTING_DURATION_DEFAULTS.rateLimitEscalateBlockSec,
        /**
         * 429 升级时整条渠道一起退避的时长（秒）：默认 0（不退避渠道）。
         * 429 多是上游繁忙，只锁当前号，不因某个号撞限流罚整条渠道。
         */
        rateLimitEscalateChannelBackoffSec: ROUTING_DURATION_DEFAULTS.rateLimitEscalateChannelBackoffSec,
        /** 换号决策快照开关：false = 只记「换自谁 → 换到谁 + 原因」，不记候选排序 */
        switchTrace: true,
        /** 决策快照里最多记多少个候选渠道（超出的只留计数） */
        switchTraceMaxCandidates: 20,
        /** 决策快照里最多记多少条渠道淘汰原因 */
        switchTraceMaxRejected: 30,
        /** 决策快照里最多记多少条模型条目淘汰原因 */
        switchTraceMaxMembers: 30,
        /** 冷却兜底时长的抖动百分比：只对配置兜底值生效，上游给了精确恢复时间就不抖 */
        accountCooldownJitterPct: 20,
        /** 冷却下限（秒）：再短的冷却也要歇这么久，避免同一秒反复打 */
        accountCooldownMinSec: ROUTING_DURATION_DEFAULTS.accountCooldownMinSec,
        /** 永久失效账号（没有有效套餐 / 凭证无效 / 封禁）隔离时长（秒） */
        permanentBlockSec: ROUTING_DURATION_DEFAULTS.permanentBlockSec,
        /** 「仅支持单轮 / 不支持工具调用」这类特性限制的有效期（秒） */
        featureBlockSec: ROUTING_DURATION_DEFAULTS.featureBlockSec,
        /** route_empty 时把「渠道 × 模型」条目排除多久（秒） */
        routeEmptyRetrySec: ROUTING_DURATION_DEFAULTS.routeEmptyRetrySec,
        /**
         * 图片能力屏蔽时长（秒）：带图请求撞上「图片上传失败 / 不支持图片输入」后，
         * 把该渠道（或该条目）的图片能力屏蔽这么久；只挡带图请求，纯文本照常。
         */
        visionBlockSec: ROUTING_DURATION_DEFAULTS.visionBlockSec,
        /** 人工无视觉渠道名单（provider id）：整条渠道不接带图请求；页面「能力核对」可编辑 */
        visionDisabledProviders: [],
        /** 人工强制有视觉渠道名单（provider id）：覆盖目录的 supports_images=false；运行时失败仍然优先 */
        visionEnabledProviders: [],
        /** 人工不支持工具渠道名单（provider id）：整条渠道不接带工具的请求；页面「能力补录」可编辑 */
        toolDisabledProviders: [],
        /** 人工强制支持工具渠道名单（provider id）：覆盖目录的 supportsToolCall=false；运行时账号标记仍然优先 */
        toolEnabledProviders: [],
        /**
         * 人工上下文上限（键 provider|model，值 token）：覆盖/收紧目录声明的上下文窗口。
         * 调度只挡超过上限的请求，小请求照常；运行时学到的上限（ctxcap）取更小的那个。
         */
        contextLimits: {},
        /**
         * 上下文上限有效期（秒）：渠道报「参数 / 上下文不兼容」且请求较大时，
         * 记下该条目实测装不下的规模（失败估算 × 0.8），这段时间内超过上限的请求直接绕过它。
         */
        contextCapSec: ROUTING_DURATION_DEFAULTS.contextCapSec,
        /**
         * 403 区域限制的条目排除时长（秒）：上游明说「这个模型在这个地区不给用」时，
         * 把该「渠道 × 模型」条目排除这么久，本单换渠道重试。
         * 同渠道换号出口地区一样，所以只关条目、不锁号。
         */
        regionBlockSec: ROUTING_DURATION_DEFAULTS.regionBlockSec,
        /**
         * 「号 × 模型不可用」时把该「账号 × 模型」组合排除多久（秒）。
         * 只挡这个号在这个模型上的服务：同号其他模型、同渠道其他号照常；
         * 本单换渠道重试，不原样回客户端。按错误码判，不限状态码。
         */
        accountModelExcludeSec: ROUTING_DURATION_DEFAULTS.accountModelExcludeSec,
        /**
         * 锁号的作用域：
         * - `account`（默认）：只锁被拒的那一个号 —— 现状口径。
         * - `channelEgress`：锁「同渠道 + 同出口」下的全部号。上游按 IP 判风控，
         *   同一出口上的兄弟号一起歇；同渠道别的出口照常接单（换个 IP 再试上游可能就放行）。
         *   只对 429 真限流生效；额度耗尽（402）、凭证失效（401）等是账号自身状态，仍只锁该号。
         * 出口是账号的属性（网关里每个号配自己的代理），成员关系每次失败落地现算，不缓存。
         */
        lockScope: 'account',
        /** 重试预算：窗口内重试数不超过总请求数的这个比例（0–1） */
        retryBudgetRatio: 0.2,
        /** 重试预算的统计窗口（秒） */
        retryBudgetWindowSec: ROUTING_DURATION_DEFAULTS.retryBudgetWindowSec,
        /** 定时任务失败台账（router_task_fail）保留天数：启动时与每天各清一次；0 = 不清理 */
        taskFailKeepDays: 30,
        /**
         * 池死成员自动摘除阈值：模型在渠道目录里连续缺席多少轮（目录 3 小时同步一次）才摘池。
         * 必须在 DEFAULTS 里：routingStore 的键白名单由它生成，不在这里的键保存时会被静默丢弃。
         */
        poolDeadMemberThreshold: 2,
        /** 等待队列深度上限：排队人数超过这个数直接拒绝，不无限堆积 */
        queueMaxDepthPerChannel: 20,
        /** 实测健康分开关：从网关请求流水算首字延迟与成功率，参与选路排序 */
        useObservedMetrics: true,
        /** 实测指标半衰期（秒）：越新样本权重越大 */
        observedHalfLifeSec: ROUTING_DURATION_DEFAULTS.observedHalfLifeSec,
        /** 样本数低于这个值给中性分（不奖不罚，避免新渠道饿死） */
        observedMinSamples: 5,
        /** 实测健康分放大系数：0 = 完全不看实测，1 = 原始分 */
        observedWeight: 1,
        /**
         * 跨档健康分越位阈值（分）：尝试顺序（规格档）分出先后后，低档渠道「有实测」（非中性）
         * 且健康分比高档候选差到这个数以上时，高档越档先试——实测更好的渠道不被小规格顺位压住。
         * 中性 / 样本不足不让位也不越档（新渠道攒不到样本，别被健康老渠道永久压制）。
         * 0 = 关掉越档，严格按规格档先后。默认 30。
         */
        healthCrossTierGap: 30,
        /** 实测指标刷新间隔（秒）：从网关库增量读新请求 */
        metricsRefreshSec: ROUTING_DURATION_DEFAULTS.metricsRefreshSec,
        /** 成本模式：off 不看成本 / tiebreak 同分时选便宜的 / prefer 官方性之后直接比价格 */
        costMode: 'off',
        /** 价格硬上限（每百万 token，展示币种）：超过的条目直接不用；0 = 不设上限 */
        maxPricePerMTokens: 0,
        /**
         * 渠道优先顺序：capAsc = 小能力模型所在渠道先试（强的留兜底）；capDesc = 能力强的先上（老口径）。
         * 只换跨渠道选路的第一键，其余排序键顺序不变。
         */
        channelPriorityMode: 'capAsc',
        /**
         * 选号策略（渠道选定后从候选账号里挑谁，2026-12-13 起默认到期优先）：
         * - expiry：积分最快到期且还有剩余的号排前面，没有到期读数的按游标顺序垫后；
         * - cursor：从轮换游标位置起挑下一个可用号（想回退去「运行参数 → 选号策略」切）。
         * 只在首次激活 / 换号时生效；活跃号直连（档 0）不受影响，不新增换号触发。
         */
        accountPickMode: 'expiry',
        /**
         * 到期优先的读数新鲜度门槛（秒）：usage.at 超过这么久没刷新的账号不参与排序，回退游标顺序。
         * 0 = 不检查（不推荐：旧快照可能把已经用完的号排到前面）。
         */
        creditExpiryFreshSec: 3600,
        /**
         * 模型评分（键 = 归一化模型 id / 知识库条目键 / 家族前缀，值 0–100）：调度器排序用。
         * 默认分依据知识库参数规模 + 世代 + 已采到的基准分给的初始值，模型能力页可随时改。
         */
        modelCapability: {
            'ds-v41f-1017': 95,
            'ds-v41f': 93,
            'mm-m31f': 88,
            'glm-53-flash': 82
        },
        /**
         * 模型归类映射（键 / 值都是归一化模型 id）：架构师手配「渠道上的模型归到哪一行」，
         * 优先于内置知识库的猜测。值填知识库条目键 = 并入那行；填任意其他 id（含自己）= 独立成行。
         * 调度器模型评分与前端归族 / 精度判定共用 shared/modelMeta.js 的 resolveModelGroup 一个口径。
         */
        modelAliases: {},
        /**
         * 每日签到（Router 全包）：网关主轮与补签轮由 gatewayCheckinSwitch 自动停用，
         * 由本服务全天错峰逐号签。错峰口径（架构师定的）：同渠道两个号至少隔 10 分钟起 ——
         * 同一上游短时间内连续多号签到是典型机器行为；跨渠道背靠背没关系（各上游互相看不见）。
         * 排期按「每渠道各自记上次时刻」算，不是只看相邻两个号。
         * 复检开始时刻不配置：每次现读网关签到条目，取最晚 timeEnd + 30 分钟自动算
         * （见 checkinMakeup.js 的 START_OFFSET_MIN）；网关改窗口这里自动跟上。
         * 时刻一律按北京时间；enabled 默认关，页面打开开关才跑。
         */
        checkinMakeup: {
            enabled: false,
            /** 跨渠道两个号之间的随机间隔（秒）；不同上游互不可见，背靠背即可 */
            gapSecMin: 0,
            gapSecMax: 10,
            /** 同渠道两个号之间的随机间隔（秒）：10–20 分钟起 */
            sameChannelGapMinSec: 600,
            sameChannelGapMaxSec: 1200,
            /** 每个号最多重试几次（不含第一次）；0 = 不重试 */
            maxAttempts: 2,
            /** 重试前的等待（分钟） */
            retryGapMin: 10,
            /**
             * 不参与每日签到的渠道（渠道 id，按族匹配）。
             * 网关把「支持签到」的号都算进今天应签，但有些渠道压根没有每日福利可领
             * （ZCode 只有赠送套餐，上游固定回 no ZCode gift plan to claim）——
             * 每天去点只是白挨一次上游拒绝。列在这里的渠道不进签到名单、不占进度分母。
             * 匹配按渠道族：写 zcode-plugin 能命中 zcode，写 trae 能带上 trae-cn。
             */
            skipProviders: ["zcode-plugin"],
            /**
             * 签到主轮（沿用 boot 键兼容存量配置）：每天 startTime 起全天错峰，23:30 封顶。
             * 进程晚起也会接上当天的剩余量；同渠道间隔沿用上面那档（10–20 分钟）。
             */
            boot: {
                enabled: true,
                /** 全天主轮起点（北京时间） */
                startTime: '08:00'
            }
        },
        /**
         * 余额巡检（Router 接管「什么时候查余额」）。
         *
         * 背景：网关自己的自动余额查询按账号 usageQuery.interval 到点就查，同一批添加的号
         * 会在同一秒一起到期（2026-12-15 21:42:36 六个 AutoClaw 号同秒刷新后被上游判违规封禁）。
         * 本功能关掉网关的自动查询，改由 Router 按「渠道」排节拍、区间随机、逐号串行地调
         * 网关现成的单号查询接口（GET /api/accounts/usage?id=）。
         *
         * - 一套逻辑：每个号记 at（上次查询开始）与 nextAt（下次查询），每拍挑到期
         *   最久的一个号查；活跃号（渠道在用、且上次查它之后有新请求）走 activeRangeSec
         *   短档，其它号走 idleRangeSec 长档（每号周期 = 间隔 × 轮转号数）；
         * - providerRanges 按渠道族覆盖两档间隔（键 = 渠道族键 / 分组键，值 = {active:[min,max], idle:[min,max], skip:true}）；
         * - 同一渠道 20 秒渠道锁：两档共用，任意两次查询至少隔 20 秒；
         * - gapRangeSec：全局两次查询之间的随机等待，避免不同渠道撞在同一秒；
         * - 互斥：网关账号只要还有 usageQuery.enabled=true（或没配 usageQuery = 网关缺省
         *   60 秒自动查），巡检就暂停并记账，不自动替你写网关。
         * enabled 默认关，页面打开开关才跑。
         */
        balancePatrol: {
            enabled: false,
            /**
             * 分组口径：'egress'（默认）= 渠道族 + 出口代理（不同出口各算一组，
             * 各自一把 20 秒锁、各自轮转）；'family' = 只按渠道族（同族共享一把锁
             * 与一份轮转周期，改造前的口径）。
             * 上游风控认的是「同一上游 + 同一出口 IP + 短时间多个号」，按出口拆组
             * 才把这个单位拆细；代价是组数变多、总查询量上升。
             */
            groupBy: 'egress',
            /** 默认轮转间隔：15–25 分钟（非活跃号在组内轮流查的间隔） */
            idleRangeSec: [900, 1500],
            /** 活跃号查询间隔：60–90 秒（渠道在用、且上次查它之后有新请求时才走这一档） */
            activeRangeSec: [60, 90],
            /** 全局两次查询之间的随机等待 */
            gapRangeSec: [15, 30],
            /** 单号查询超时（秒） */
            timeoutSec: 60,
            /**
             * 覆盖：{ 键: { active:[min,max], idle:[min,max], skip:true } }。
             * 键先按分组键查（'family' 模式 = 渠道族键；'egress' 模式 = `族@出口键`），
             * 查不到再回退到渠道族键 —— 老配置（只写渠道）在两种模式下都继续生效。
             * skip:true = 这个分组不查余额：不排期、不查询、不占「立即巡检」名额；
             * 写在分组键只跳该分组（出口），写在渠道族键跳整族。
             */
            providerRanges: {}
        },
        /**
         * 保留积分（网关层，每日轮换）：按渠道配一个阈值区间，每天给该渠道每个号
         * 随机挑一个值写进网关的「余额低于阈值跳过」限制器，避免号被打到 0 后被网关
         * 标成「限流·已跳过」（0 分号既不能转发、余额查询也容易被判失败）。
         *
         * - providers 的键是渠道 id，值是 { min, max }（单位 = 该渠道余额读数单位）；
         * - 取值按「日期 + 渠道 + 账号」播种：同一天重启不重算，跨天换一个值；
         * - enabled 默认关，页面打开开关才会跑；dailyAt 默认 04:10（避开签到与白天高峰）；
         * - 页面「保留积分」可改，保存后当天立刻写一遍，之后每天到点轮换。
         */
        gatewayReserve: {
            enabled: false,
            dailyAt: '04:10',
            providers: {}
        },
        /**
         * 余额区间限制（迟滞开关）：按渠道配「攒到上限才放量、一直用到下限再停」，
         * 适合每天领一点、积分可累计的渠道（先只给小浣熊 raccoon-plugin 试）。
         *
         * - providers 的键是渠道族键，值是 { floor, ceil, window }；
         *   window 是额度窗口名（如 Credits），空串 = 自动挑第一个非 aside、非百分比、
         *   不是 24 小时内重置的窗口；
         * - 放量标记按账号持久化（server/data/balance-range.json），不跨天清零；
         * - enabled 默认关，页面打开并给渠道配了区间才生效；
         * - 网关侧的余额跳过阈值会被校准成 floor（定期任务），写后回读核对。
         */
        balanceRange: {
            enabled: false,
            floor: 50,
            ceil: 1000,
            providers: {}
        },
        /**
         * 单号日调用次数上限（Router 自己的门卫闸，不写网关 limiterGroups，守 `01-05`）：
         * - enabled 默认关；开启后只有 providers 里列了的渠道族受限；
         * - providers 的键是渠道族键（与 balanceRange 同一族表口径），值 = 该族单号每天最多出站次数；
         * - 达到次数只跳过该号到北京时间次日 00:00，不连坐渠道、不写冷却锁。
         */
        dailyCallLimit: {
            enabled: false,
            providers: {}
        },
        /**
         * 接入（接入层）开关与连接参数：Router 同时接多个「反代上游」，
         * 每个上游是一个独立的接入，各有自己的账号口径、额度算法与转发地址。
         *
         * - agent2api：多渠道反代网关（18795），账号 / 模型 / 池组都归它；
         * - zcode2api：单渠道反代（18798 网关 / 18799 控制台），只管 ZCode 一家，
         *   额度在它自己的库里（每号每模型 remaining），不能与网关那套混算；
         *   单号控制靠「每号一组 + 每组一键」：管理密码换 token 后建组 / 改分组 / 建 key；
         * - enabled=false 的接入不参与选路（正在处理中的请求跑完为止），页面仍可查看历史。
         */
        access: {
            agent2api: {
                enabled: true
            },
            /**
             * zcode2api 默认连接参数：这里是全仓唯一一份字面量。
             * access.js 的 ZCODE2API_DEFAULTS 与 access/zcode2api/admin.js 的兜底值都直接引用本块。
             */
            zcode2api: {
                enabled: false,
                /** 推理网关地址（客户端/转发用这个） */
                baseUrl: 'http://127.0.0.1:18798',
                /** 控制台地址（读账号 / 额度 / 建组建 key 用这个） */
                adminUrl: 'http://127.0.0.1:18799',
                /** zcode2api 自己的 SQLite（账号与额度快照），只读打开 */
                dbFile: 'D:\\tools\\zcode2api\\data\\zcode2api.db',
                /** 管理密码文件：换会话 token 用；密码值不进日志、不进接口 */
                adminPasswordFile: 'D:\\tools\\zcode2api\\data\\admin-password.txt',
                /**
                 * 是否接管分组做单号控制。关掉 = 只观测、不建组不建 key，
                 * 该接入不会参与选路（没有专用 key 就无法保证单号，不能退回整池转发）。
                 */
                manageAccounts: true,
                /** 接管范围（family 白名单）；空数组 = 全部账号 */
                accountFamilies: [],
                /** 账号 / 额度同步周期（秒） */
                syncIntervalSec: 30
            },
            /**
             * WorkBuddy2API Hub 直连接入（库里的 routing.access 是唯一真源，这里只是降级启动的兜底）：
             * 直连 hub 18791，按 X-Realm 分三条渠道（WorkBuddy 账号池 / CodeArts（华为云）/ 小浣熊（商汤））。
             * WorkBuddy 账号池渠道与「日报管家」接入撞同一批 WorkBuddy 号，默认关；两台都靠 params.channels 控制。
             */
            workbuddy2api: {
                kind: 'workbuddy2api',
                enabled: false,
                params: {
                    baseUrl: 'http://127.0.0.1:18791',
                    /** 密钥文件落运行数据目录：仓库搬家后默认值仍指向本机 data/ */
                    apiKeyFile: path.join(DATA_DIR, 'workbuddy-hub.key'),
                    /** hub 设置文件：读模型勾选（agent_models）给 wb 渠道当启用名单真源 */
                    hubSettingsFile: 'D:\\tools\\workbuddy2api-hub\\accounts\\settings.json',
                    channels: { wb: false, codearts: true, raccoon: true },
                    models: []
                }
            },
            /**
             * Magpie 接入（库里的 routing.access 是唯一真源，这里只是降级启动的兜底）：
             * 本机 Magpie 网关默认 18794，按 provider 分渠道、按账号 pin 定向（只做路由层）。
             * - providers 空 = 不限制（accounts / models 里出现的全部 provider）；
             * - providersFile 只读：账号用量上限、代理、模型勾选；
             * - models 是 Router 侧模型启用名单（空 = 跟随 Magpie 勾选）。
             */
            magpie: {
                kind: 'magpie',
                enabled: false,
                params: {
                    baseUrl: 'http://127.0.0.1:18794',
                    providers: ['raccoon'],
                    models: [],
                    providersFile: MAGPIE_CONFIG_DIR ? path.join(MAGPIE_CONFIG_DIR, 'providers.json') : '',
                    pluginProvidersFile: MAGPIE_CONFIG_DIR ? path.join(MAGPIE_CONFIG_DIR, 'plugin-providers.json') : '',
                    apiKeyFile: path.join(DATA_DIR, 'magpie.key'),
                    apiKeyEnv: 'MAGPIE_API_KEY'
                }
            },
            /**
             * DevEco Code 接入（库里的 routing.access 是唯一真源，这里只是降级启动的兜底）：
             * 上游是本机桥 opencode2api（11000）→ 华为 DevEco 官方无头服务（14096）。
             * 单账号渠道：不建组、不建 key、不签到；额度走通用层按映射声明式读。
             */
            deveco: {
                kind: 'deveco',
                enabled: false,
                params: {
                    baseUrl: 'http://127.0.0.1:11000',
                    /** 桥的 Bearer 密钥：只从文件读，密钥不进仓库；文件内容就是密钥本身 */
                    apiKeyFile: path.join(DATA_DIR, 'deveco-bridge.key'),
                    models: [],
                    /** 桥不下发能力位，这里给兜底（华为两个模型都是 1M 上下文 / 300K 输出） */
                    contextTokens: 1000000,
                    outputTokens: 300000,
                    /**
                     * 额度口与字段映射：通用层（access/balanceSource.js）按这份声明解析，
                     * 不在适配器里写死某家的字段名。读数按 60 秒 TTL 缓存，
                     * 读不到就是「未查询」（页面写「—」），绝不拿 0 冒充额度用尽。
                     */
                    balanceUrl: 'http://127.0.0.1:14096/stats/quota',
                    balanceMap: {
                        remaining: 'hourly.remaining',
                        total: 'hourly.total',
                        used: 'hourly.used',
                        resetsAt: 'hourly.nextResetTime',
                        windows: [
                            { group: 'quota', window: 'Hourly', remaining: 'hourly.remaining', total: 'hourly.total', used: 'hourly.used', resetsAt: 'hourly.nextResetTime' },
                            { group: 'quota', window: 'Weekly', remaining: 'weekly.remaining', total: 'weekly.total', used: 'weekly.used', resetsAt: 'weekly.nextResetTime' },
                            { group: 'quota', window: 'Monthly', remaining: 'monthly.remaining', total: 'monthly.total', used: 'monthly.used', resetsAt: 'monthly.nextResetTime' }
                        ]
                    },
                    balanceUnit: 'token',
                    balanceTtlSec: 60,
                    balanceTimeoutMs: 12000
                }
            },
            /**
             * Phanthy Code 接入（库里的 routing.access 是唯一真源，这里只是降级启动的兜底）：
             * 上游是本机桥 opencode2api（11001）→ Phanthy Code 官方 CLI 无头服务（14097）。
             * 单账号渠道：不建组、不建 key、不签到；CLI 权益随官方套餐。
             */
            phanthy: {
                kind: 'phanthy',
                enabled: false,
                params: {
                    baseUrl: 'http://127.0.0.1:11001',
                    /** 桥的 Bearer 密钥：只从文件读，密钥不进仓库；文件内容就是密钥本身 */
                    apiKeyFile: path.join(DATA_DIR, 'phanthy-bridge.key'),
                    models: [],
                    /** 桥不下发能力位，这里给兜底（/provider 读不到时用；上下文按 1M / 输出 300K 算） */
                    contextTokens: 1000000,
                    outputTokens: 300000,
                    /** 能力位口：phanthy-codeo serve 的 /provider（每模型视觉 / 思考 / 上下文 / 输出） */
                    providerUrl: 'http://127.0.0.1:14097/provider',
                    /** 官方 CLI 的 OAuth 凭证文件（读 accessToken 拉模型积分单价） */
                    credentialFile: 'C:/Users/Administrator/.phanthy-code/.credentials.json'
                }
            }
        },
        tiers: [
            { id: 't1', label: '小请求', context: 250000, output: 30000, enter: '新会话；上下文不超过 25 万 token，输出不超过 3 万' },
            { id: 't2', label: '长文小输出', context: 1000000, output: 30000, enter: '上下文超过 25 万 token，输出不超过 3 万' },
            { id: 't3', label: '标准', context: 1000000, output: 60000, enter: '输出 3 万–6 万' },
            { id: 't4', label: '中等输出', context: 1000000, output: 100000, enter: '输出 6 万–10 万' },
            { id: 't5', label: '大输出', context: 1000000, output: 200000, enter: '输出 10 万–20 万' },
            { id: 't6', label: '超大输出', context: 1000000, output: 300000, enter: '输出 20 万–30 万' }
        ]
    }
};

/**
 * 展开 ~ 为用户主目录（Windows 用 USERPROFILE，类 Unix 用 HOME）。
 */
export function expandHome(input) {
    if (typeof input !== 'string' || input.length === 0) {
        return input;
    }
    if (input === '~' || input.startsWith('~/') || input.startsWith('~\\')) {
        const home = process.env.USERPROFILE || process.env.HOME || '';
        return path.join(home, input.slice(2));
    }
    return input;
}

/**
 * 深合并：对象逐键合并，数组与原始值直接覆盖。
 */
function deepMerge(base, extra) {
    const result = { ...base };
    for (const [key, value] of Object.entries(extra ?? {})) {
        const baseValue = base[key];
        const bothObjects = value && typeof value === 'object' && !Array.isArray(value)
            && baseValue && typeof baseValue === 'object' && !Array.isArray(baseValue);
        if (bothObjects) {
            result[key] = deepMerge(baseValue, value);
        } else {
            result[key] = value;
        }
    }
    return result;
}

/**
 * 装载配置：config.json 存在则与默认值深合并。
 * 文件坏掉（手改漏逗号 / 截断）不崩服务：告警 + 回退默认值 + 文件改名备份，
 * 服务照常起（降级路径本来就是「MySQL 不可用 → 用默认值」那一套）。
 */
export function loadConfig() {
    let userConfig = {};
    if (fs.existsSync(CONFIG_FILE)) {
        try {
            userConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        } catch (error) {
            // 备份落 data/ 目录（整体 gitignore）：原位置备份的话 .gitignore 只写了
            // server/config.json，broken-* 带着明文密码随时可能被 git add 进仓库（审查 P1-2）
            const backupDir = path.join(path.dirname(CONFIG_FILE), 'data');
            try {
                fs.mkdirSync(backupDir, { recursive: true });
                fs.renameSync(CONFIG_FILE, path.join(backupDir, `config.json.broken-${Date.now()}`));
            } catch {
                // 改名失败就只告警，不挡启动
            }
            logLine('config', `config.json 解析失败（${error.message}），已回退默认值（原文件已移入 server/data/，含敏感信息不进 git）`);
            userConfig = {};
        }
        if (userConfig === null || typeof userConfig !== 'object' || Array.isArray(userConfig)) {
            logLine('config', 'config.json 顶层不是对象，已回退默认值');
            userConfig = {};
        }
    }
    return deepMerge(DEFAULTS, userConfig);
}

/**
 * 确保运行数据目录存在。
 */
export function ensureDataDir() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

/**
 * 追加一行日志到 data/router.log，同时打印到控制台。
 */
export function logLine(scope, message) {
    ensureDataDir();
    const line = `${new Date().toISOString()} [${scope}] ${message}`;
    fs.appendFileSync(path.join(DATA_DIR, 'router.log'), `${line}\n`);
    console.log(line);
}

/** 网关 Key 旧值缓存：凭据文件临时读不到（被占用 / 挪走）时先用旧值顶上，别把每次转发都打成渠道故障。 */
let lastGatewayKey = '';

/** 请求目标里「scheme:」开头的形态（绝对形式 http://host/path 或其它协议写法） */
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * 取请求路径的「解码后」形态（剥掉 query）：Fastify（find-my-way）对静态段做百分号解码后才
 * 匹配路由，用原始 URL 嗅探的话 /api/rou%74er/config 会漏判。
 *
 * 绝对形式（http://host/path）与网络路径形式（//host/path）也必须先归一成 pathname：
 * Fastify 按其中的路径部分匹配路由，但前缀嗅探拿原始串判会漏掉 —— 实例
 * `GET http://evil.com/api/router/config`（Host: evil.com）能绕过 Host 白名单与 Bearer
 * 鉴权直接进处理器（2026-12-07 实测三种形态都中）。归一后按正常路径走鉴权与白名单。
 *
 * @param {string} url 原始请求 URL（origin-form / absolute-form / network-path 都收）
 * @returns {string|null} 解码后的路径；解码失败 / 含控制字符 / 其它协议形态返回 null（调用方按受保护处理，fail-closed）
 */
export function decodedPathname(url) {
    let raw = String(url ?? '');
    // 网络路径形式（//host/path）：按 URL 解析取 pathname
    if (raw.startsWith('//')) {
        try {
            raw = new URL(raw, 'http://localhost').pathname;
        } catch {
            return null;
        }
    } else if (SCHEME_PREFIX.test(raw)) {
        // 绝对形式及带协议的其它写法：解析成 pathname；解析不了就按未知形态 fail-closed
        try {
            raw = new URL(raw).pathname;
        } catch {
            return null;
        }
    } else {
        raw = raw.split('?')[0];
    }
    try {
        const pathname = decodeURIComponent(raw);
        // eslint-disable-next-line no-control-regex
        if (/[\u0000-\u001f]/.test(pathname)) {
            return null;
        }
        // 解码后又冒出一个 scheme 形态（如 %68ttp://…）：按未知形态 fail-closed
        if (SCHEME_PREFIX.test(pathname)) {
            return null;
        }
        return pathname;
    } catch {
        return null;
    }
}

/**
 * 这个请求是不是「接口路径」（/api/* 或 /v1/*）：静态页面不在其内。
 * 用于 Host 白名单防线 —— 页面照常能打开，只把数据 / 模型接口关掉。
 * 解码失败按接口处理（fail-closed），让 Host 校验兜住未知形态。
 *
 * @param {string} url 原始请求 URL
 * @returns {boolean} true = 需要过 Host 白名单
 */
export function isApiPath(url) {
    const pathname = decodedPathname(url);
    if (pathname === null) {
        return true;
    }
    return pathname.startsWith('/api/') || pathname.startsWith('/v1/');
}

/**
 * Host 是否在白名单里（大小写不敏感；白名单条目带不带端口都认）。
 * CSRF 的写请求校验与「读接口 Host 防线」共用这一份判定。
 *
 * @param {string} host 请求的 Host 头（host:port）
 * @param {string[]|null} allowedHosts 白名单；空 / 未传用默认本机三项
 * @returns {boolean} true = 放行
 */
export function hostAllowed(host, allowedHosts = null) {
    const requestHost = String(host ?? '').toLowerCase();
    if (!requestHost) {
        return false;
    }
    const whitelist = Array.isArray(allowedHosts) && allowedHosts.length > 0
        ? allowedHosts
        : DEFAULTS.auth.hosts;
    const bareHost = stripPort(requestHost);
    for (const item of whitelist) {
        const allowed = String(item ?? '').toLowerCase();
        if (!allowed) {
            continue;
        }
        // 白名单条目两种写法都认：带端口的与 host:port 全等、不带的与去端口后相等
        if (requestHost === allowed || bareHost === stripPort(allowed)) {
            return true;
        }
    }
    return false;
}

/**
 * 对外鉴权判定（index.js 的 onRequest 钩子用）：true = 放行。
 * 规则：
 * - 未启用（enabled 不是 true，或 token 为空）一律放行；
 * - /v1/* 全部接口、/api/router/* 的写接口（非 GET/HEAD）要求 Authorization: Bearer <token>；
 * - /healthz、静态页面、/api/router/* 的 GET 读接口放行。
 * 导出给测试用，避免安全逻辑只活在钩子里没法测。
 */
export function createAuthChecker(config) {
    const enabled = config?.auth?.enabled === true
        && typeof config.auth.token === 'string'
        && config.auth.token !== '';
    const expected = enabled ? `Bearer ${config.auth.token}` : '';
    return function authOk(method, url, headers) {
        if (!enabled) {
            return true;
        }
        // 前缀判定前先解码 + 剥 query（见 decodedPathname 注释）。
        // 解码失败 / 含控制字符直接按受保护处理（宁可多拦，不放行未知形态）。
        const pathname = decodedPathname(url);
        if (pathname === null) {
            return false;
        }
        const openApi = pathname.startsWith('/v1/');
        const manageWrite = pathname.startsWith('/api/router/') && method !== 'GET' && method !== 'HEAD';
        if (!openApi && !manageWrite) {
            return true;
        }
        // token 用常数时间比较。先比**字节长度**再比内容：字符串长度相同不代表字节长度相同
        //（同一字符数带多字节字符，如 'Bearer aöc'），Buffer 长度不等时 timingSafeEqual
        // 会抛 RangeError（实测），onRequest 钩子里会退化成 500 而不是 401。
        // 长度比较本身也把长度探针挡在常数时间比较之外。
        const provided = String(headers?.['authorization'] ?? '');
        const providedBuffer = Buffer.from(provided);
        const expectedBuffer = Buffer.from(expected);
        if (providedBuffer.length !== expectedBuffer.length) {
            return false;
        }
        return timingSafeEqual(providedBuffer, expectedBuffer);
    };
}

/**
 * 本机 CSRF 判定（index.js 的 onRequest 钩子用，与 auth 开关无关、始终生效）：
 * 只管「写请求的来源页是不是本机自己」。true = 放行。
 *
 * 规则：
 * - GET / HEAD / OPTIONS 不写状态，一律放行；
 * - 请求不带 Origin 头（curl / SDK / CLI 等非浏览器客户端）放行 —— 防的是浏览器，
 *   浏览器发起的跨站 POST（哪怕 text/plain 不触发预检）必带 Origin；
 * - Origin: null（file:// 页面 / 沙箱 iframe）一律拒；
 * - 带 Origin 的写请求：Origin 的 host:port 必须与请求的 Host 一致（同源管理台 / vite dev 代理都满足），
 *   且 Host 必须在 auth.hosts 白名单里 —— 防 DNS rebinding：
 *   攻击域名解析到 127.0.0.1 时，浏览器页面 http://evil.com:18796 发的请求
 *   Origin 与 Host 都是 evil.com:18796，光比两者相等拦不住，白名单把这种直接拒掉。
 *
 * 注意：部署时若把管理台挂到改写 Host 头的反代后面，需把反代域名加进 config.auth.hosts。
 * 导出给测试用。
 */
export function csrfAllowed(method, origin, host, allowedHosts = null) {
    const verb = String(method ?? '').toUpperCase();
    if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') {
        return true;
    }
    if (typeof origin !== 'string' || origin === '') {
        // 非浏览器客户端（curl / SDK / CLI）：浏览器跨站请求必带 Origin，不带就放行
        return true;
    }
    if (origin === 'null') {
        // file:// 页面与沙箱 iframe 发的请求 Origin 就是字面量 "null"：一律拒
        return false;
    }
    const requestHost = String(host ?? '').toLowerCase();
    if (!requestHost) {
        // 没有可对比的 Host（异常请求）：宁可拒也不裸放
        return false;
    }
    let originHost = '';
    try {
        originHost = new URL(origin).host.toLowerCase();
    } catch {
        // Origin 不是合法 URL：拒
        return false;
    }
    if (originHost !== requestHost) {
        // 来源页与请求主机不同：跨站，拒
        return false;
    }
    // 同源判定过了再过白名单：host:port 一致但主机名不在白名单（DNS rebinding 的形态）也拒。
    // 读接口的 Host 校验不在这里（CSRF 只判写请求），由 index.js 的 Host 防线统一调 hostAllowed。
    return hostAllowed(requestHost, allowedHosts);
}

/**
 * CSRF 白名单组装：默认本机三种写法 + config.auth.hosts 自定义项 + 本服务监听地址。
 * 监听地址是具体 IP（非 0.0.0.0 / ::）时一并收进来：本机改了 listen.host 用局域网 IP 访问管理台，
 * 不会因为不在默认白名单里被误拦。
 * 端口只在本服务监听端口上写死一份：白名单条目带不带端口都认（见 csrfAllowed 的两段比较）。
 */
export function buildCsrfHosts(config) {
    const list = [];
    const push = (value) => {
        const text = String(value ?? '').trim();
        if (text) {
            list.push(text);
        }
    };
    for (const item of DEFAULTS.auth.hosts) {
        push(item);
    }
    for (const item of config?.auth?.hosts ?? []) {
        push(item);
    }
    const listenHost = String(config?.listen?.host ?? '').trim();
    // 0.0.0.0 / :: 是通配监听，不是一个能出现在 Host 头里的主机名，别收
    if (listenHost && listenHost !== '0.0.0.0' && listenHost !== '::') {
        push(listenHost);
    }
    return list;
}

/** 去掉 host:port 的端口部分（[::1]:18796 → [::1]、localhost:18796 → localhost）。 */
function stripPort(hostWithPort) {
    const text = String(hostWithPort ?? '');
    if (text.startsWith('[')) {
        // 带方括号的 IPv6：取到 ] 为止，端口在 ] 之后
        const end = text.indexOf(']');
        if (end >= 0) {
            return text.slice(0, end + 1);
        }
    }
    const colon = text.lastIndexOf(':');
    // 冒号后面是纯数字才是端口；裸主机名 / 裸 IP 整体保留
    if (colon > 0 && /^\d+$/.test(text.slice(colon + 1))) {
        return text.slice(0, colon);
    }
    return text;
}

/**
 * 读取网关 Key：环境变量优先，其次解析凭据文件里的 AGENT2API_API_KEY 行。
 * 文件每次现读（保持轮换后及时生效）；读失败 / 行缺失时回落上一次读到的旧值。
 */
export function readGatewayKey(config) {
    const envName = config.gateway.apiKeyEnv;
    if (process.env[envName]) {
        return process.env[envName].trim();
    }
    const keyFile = expandHome(config.gateway.apiKeyFile);
    try {
        const text = fs.readFileSync(keyFile, 'utf8');
        const pattern = new RegExp(`^\\s*${envName}\\s*:\\s*(.+?)\\s*$`);
        for (const line of text.split(/\r?\n/)) {
            const match = line.match(pattern);
            if (match) {
                lastGatewayKey = match[1].replace(/^["']|["']$/g, '').trim();
                return lastGatewayKey;
            }
        }
        throw new Error(`凭据文件里没有 ${envName}`);
    } catch (error) {
        if (lastGatewayKey) {
            return lastGatewayKey;
        }
        throw error;
    }
}