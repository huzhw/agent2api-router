/**
 * 配置项注册表（唯一真源）：所有「文件组」配置 + 之前页面改不到的 routing 键，都在这里登记一次。
 *
 * 为什么要有这个文件：
 *   config.js 的 DEFAULTS 只是「默认值」，没有类型、范围、生效方式这些元数据；
 *   结果就是 sync 组 21 个键只能改 config.json 重启，9 个连页面都看不到，
 *   6 个 routing 键标着「立即生效」其实启动时就被闭包捕获了。
 *   这里把每个键的元数据写全，页面据此渲染表单 / 徽标 / 跳转，后端据此校验。
 *
 * 字段：
 *   key       点路径（如 sync.accountsIntervalSec），与 config.js 的 DEFAULTS 结构对齐
 *   group     页面分组标题
 *   label     人话名
 *   type      int / float / bool / string / time / select / list / json
 *   default   出厂默认值（必须与 DEFAULTS 同值；不一致时以 DEFAULTS 为准并在启动自检里报出来）
 *   min/max   数字边界
 *   options   select 的候选项 [[value, label], ...]
 *   applyMode 'hot'=保存即生效 / 'next-run'=下一轮任务生效 / 'restart'=要重启服务
 *   risk      'high' 危险项（页面上红标）
 *   desc      说清「是什么、改了影响什么」
 *   sensitive true = 值要掩码展示（密码 / 密钥）
 *   scope     'file'=存 router_app_setting 表（本次新增能力）/ 'routing'=仍存 router_setting（原机制）
 */

/** 生成一个「分钟」单位的键：存储是秒，页面按分钟填（与页面既有口径一致） */
const minToSec = (minutes) => minutes * 60;

export const CONFIG_SCHEMA = [
    // ══════════════════ 同步周期（sync 组，21 项）══════════════════
    // 这一组原来只能改 config.json 重启；现在进库 + 定时任务每轮现读，保存即生效。
    {
        key: 'sync.accountsIntervalSec', group: '同步周期', label: '账号清单刷新', type: 'int',
        default: 15, min: 5, max: 3600, applyMode: 'hot',
        desc: '多久回网关重拉一次账号与状态。调小更跟手但更压网关；默认 15 秒'
    },
    {
        key: 'sync.usageIntervalSec', group: '同步周期', label: '余额快照刷新', type: 'int',
        default: 60, min: 10, max: 7200, applyMode: 'hot',
        desc: '多久重拉一次各账号余额读数；默认 60 秒'
    },
    {
        key: 'sync.connectionsIntervalSec', group: '同步周期', label: '连接数刷新', type: 'int',
        default: 15, min: 5, max: 3600, applyMode: 'hot',
        desc: '多久重拉一次渠道连接数；默认 15 秒'
    },
    {
        key: 'sync.groupsIntervalSec', group: '同步周期', label: '模型池与账号通道刷新', type: 'int',
        default: 30, min: 10, max: 3600, applyMode: 'hot',
        desc: '多久重拉一次池组成员与单号通道对账计划；默认 30 秒'
    },
    {
        key: 'sync.modelsIntervalSec', group: '同步周期', label: '模型目录刷新', type: 'int',
        default: 10800, min: 300, max: 86400, applyMode: 'hot',
        desc: '多久重拉一次模型目录；默认 3 小时。调小会让池自动维护更早发现新模型'
    },
    {
        key: 'sync.pluginsIntervalSec', group: '同步周期', label: '插件目录刷新', type: 'int',
        default: 300, min: 60, max: 86400, applyMode: 'hot',
        desc: '多久重拉一次网关插件清单；默认 5 分钟'
    },
    {
        key: 'sync.publicModelsIntervalSec', group: '同步周期', label: '对外模型列表刷新', type: 'int',
        default: 300, min: 60, max: 86400, applyMode: 'hot',
        desc: '多久刷新一次 /v1/models 对外下发的模型列表；默认 5 分钟'
    },
    {
        key: 'sync.iconsIntervalSec', group: '同步周期', label: '渠道图标缓存', type: 'int',
        default: 1800, min: 300, max: 86400, applyMode: 'hot',
        desc: '多久重拉一次渠道图标；默认 30 分钟'
    },
    {
        key: 'sync.callCountsIntervalSec', group: '同步周期', label: '渠道排序刷新', type: 'int',
        default: 1800, min: 300, max: 86400, applyMode: 'hot',
        desc: '多久按消耗账本累计重算一次渠道排序；默认 30 分钟'
    },
    {
        key: 'sync.requestTimeoutMs', group: '同步周期', label: '访问网关超时(毫秒)', type: 'int',
        default: 15000, min: 1000, max: 300000, applyMode: 'hot',
        desc: '本服务请求 Agent2API 网关的超时；默认 15000。网关慢或网络抖动时调大'
    },

    // ══════════════════ 池自动维护（sync 组，5 项）══════════════════
    {
        key: 'sync.poolAutoIntervalSec', group: '池自动维护', label: '自动维护周期', type: 'int',
        default: 1800, min: 300, max: 86400, applyMode: 'hot',
        desc: '多久跑一轮「自动加新模型 + 清失效归类」；默认 30 分钟'
    },
    {
        key: 'sync.poolAutoAdd', group: '池自动维护', label: '自动把新模型加进池', type: 'bool',
        default: true, applyMode: 'hot',
        desc: '开 = 目录里新出现且够便宜的模型自动进池；关 = 只清失效归类，不自动加。加进来的模型会补建单号通道'
    },
    {
        key: 'sync.poolAutoMaxPerRun', group: '池自动维护', label: '每轮最多加几个模型', type: 'int',
        default: 5, min: 0, max: 100, applyMode: 'hot',
        desc: '防止上游目录误标一次灌爆池；0 = 这一轮不加（等于临时关掉自动加）'
    },
    {
        key: 'sync.modelMaxPricePerM', group: '池自动维护', label: '自动加池的价格上限(元/百万token)', type: 'float',
        default: 10, min: 0, max: 1000, applyMode: 'hot',
        desc: '输入或输出单价任一超过这个值的模型，自动维护时不加、也不留在池里；人工保留名单里的不受这条限制'
    },
    {
        key: 'sync.poolAutoExclude', group: '池自动维护', label: '自动加池的排除名单', type: 'list',
        default: ['hy4', 'hy4-flash'], applyMode: 'hot',
        desc: '命中的模型不自动进池。写模型 id（任一渠道都算），或 provider|model 限定某个渠道。逗号分隔'
    },

    // ══════════════════ 模型清理（sync 组，5 项）══════════════════
    {
        key: 'sync.modelReasoningIntervalSec', group: '模型清理', label: '推理等级设置周期', type: 'int',
        default: 1800, min: 300, max: 86400, applyMode: 'hot',
        desc: '多久把启用中的模型映射设成该模型登记的最高推理档；默认 30 分钟'
    },
    {
        key: 'sync.modelReasoningAuto', group: '模型清理', label: '自动设置推理等级', type: 'bool',
        default: true, applyMode: 'hot',
        desc: '关 = 不自动写推理档，模型用引擎内置能力'
    },
    {
        key: 'sync.modelPruneIntervalSec', group: '模型清理', label: '启停清理周期', type: 'int',
        default: 1800, min: 300, max: 86400, applyMode: 'hot',
        desc: '多久扫一轮「知识库认不出的已启用杂模型」并禁用；默认 30 分钟'
    },
    {
        key: 'sync.modelPruneAuto', group: '模型清理', label: '自动禁用杂模型', type: 'bool',
        default: true, applyMode: 'hot',
        desc: '关 = 只报不删。开着时「保留名单」里的模型不会被禁'
    },
    {
        key: 'sync.modelPruneKeep', group: '模型清理', label: '启停清理的保留名单', type: 'list',
        default: ['qwen4-max'], applyMode: 'hot',
        desc: '只挡「价格超上限」这条误杀；缺规格 / 无思考能力的挡不住。写模型 id 或 provider|model，逗号分隔'
    },
    {
        key: 'sync.modelPruneCustomMaxPerRun', group: '模型清理', label: '自定义渠道每轮最多禁几条', type: 'int',
        default: 50, min: 0, max: 500, applyMode: 'hot',
        desc: '自定义渠道没有逐条启停接口，禁用要整表保存；这个值控制单次写入量。0 = 不清自定义渠道'
    },

    // ══════════════════ 账本与归档（ledger / archive 组，4 项）══════════════════
    {
        key: 'ledger.syncMinute', group: '账本与归档', label: '账本每小时第几分同步', type: 'int',
        default: 8, min: 0, max: 59, applyMode: 'restart',
        desc: '消耗账本每小时的第几分钟同步；默认 8（错开网关整点的签到与维护）。改完要重启服务'
    },
    {
        key: 'archive.syncMin', group: '账本与归档', label: '明细归档搬运间隔(分钟)', type: 'int',
        default: 10, min: 0, max: 1440, applyMode: 'restart',
        desc: '多久把网关明细搬一轮进归档表；0 = 停用自动搬（页面仍可手动补搬）。改完要重启服务'
    },
    {
        key: 'archive.keepDays', group: '账本与归档', label: '明细保留天数', type: 'int',
        default: 3, min: 1, max: 365, applyMode: 'restart',
        desc: '明细在归档表留几天，更早的折进日汇总后删除；默认 3 天。改完要重启服务'
    },
    {
        key: 'archive.foldAt', group: '账本与归档', label: '每天折叠清理时刻', type: 'time',
        default: '04:10', applyMode: 'restart',
        desc: '每天几点把超期明细折进日汇总；默认 04:10。改完要重启服务'
    },

    // ══════════════════ 外部并发闸（externalInflight 组，5 项）══════════════════
    {
        key: 'externalInflight.enabled', group: '外部并发闸', label: '启用并发预检', type: 'bool',
        default: true, applyMode: 'hot',
        desc: '关 = 不预检上游入口并发数（被上游拒绝的规则仍然生效）。开着时满载只跳过本次、不写冷却'
    },
    {
        key: 'externalInflight.refreshMs', group: '外部并发闸', label: '并发读数刷新(毫秒)', type: 'int',
        default: 1000, min: 200, max: 60000, applyMode: 'restart',
        desc: '多久读一次上游入口的并发数；默认 1000。改完要重启服务'
    },
    {
        key: 'externalInflight.staleMs', group: '外部并发闸', label: '读数过期阈值(毫秒)', type: 'int',
        default: 5000, min: 1000, max: 300000, applyMode: 'restart',
        desc: '读数超过这么久没刷新成功就视为过期、放行；避免监控读不到把渠道全停掉。改完要重启服务'
    },
    {
        key: 'externalInflight.timeoutMs', group: '外部并发闸', label: '单次探测超时(毫秒)', type: 'int',
        default: 800, min: 100, max: 60000, applyMode: 'restart',
        desc: '读并发数那一下的超时；默认 800。改完要重启服务'
    },
    {
        key: 'externalInflight.url', group: '外部并发闸', label: '探测地址覆盖', type: 'string',
        default: '', applyMode: 'restart',
        desc: '留空 = 用 shared/externalInflight.js 里的默认地址（面板 18787）。改完要重启服务'
    },

    // ══════════════════ 日志保留（routing 组里原来改不到的 7 个）══════════════════
    {
        key: 'routing.switchLogKeep', group: '日志保留', label: '换号流水内存条数', type: 'int',
        default: 200, min: 20, max: 5000, applyMode: 'restart', scope: 'routing',
        desc: '换号流水在内存环形缓冲里留多少条（按天 JSONL 另有 7 天）。改完要重启服务才重建缓冲'
    },
    {
        key: 'routing.requestLogKeep', group: '日志保留', label: '请求流水内存条数', type: 'int',
        default: 200, min: 20, max: 5000, applyMode: 'restart', scope: 'routing',
        desc: '请求流水在内存环形缓冲里留多少条（按天 JSONL 另有 7 天）。改完要重启服务才重建缓冲'
    },
    {
        key: 'routing.switchTrace', group: '日志保留', label: '记录换号决策快照', type: 'bool',
        default: true, applyMode: 'hot', scope: 'routing',
        desc: '开 = 每次换号记下候选排序与淘汰原因（排查用，占一点内存）；关 = 只记「换自谁 → 换到谁 + 原因」'
    },
    {
        key: 'routing.switchTraceMaxCandidates', group: '日志保留', label: '快照最多记几个候选', type: 'int',
        default: 20, min: 1, max: 200, applyMode: 'hot', scope: 'routing',
        desc: '决策快照里候选渠道的条数上限，超出的只留计数'
    },
    {
        key: 'routing.switchTraceMaxRejected', group: '日志保留', label: '快照最多记几条渠道淘汰原因', type: 'int',
        default: 30, min: 1, max: 200, applyMode: 'hot', scope: 'routing',
        desc: '决策快照里渠道级淘汰原因的条数上限'
    },
    {
        key: 'routing.switchTraceMaxMembers', group: '日志保留', label: '快照最多记几条模型淘汰原因', type: 'int',
        default: 30, min: 1, max: 200, applyMode: 'hot', scope: 'routing',
        desc: '决策快照里模型条目级淘汰原因的条数上限'
    },
    {
        key: 'routing.taskFailKeepDays', group: '日志保留', label: '任务失败台账保留天数', type: 'int',
        default: 30, min: 0, max: 3650, applyMode: 'hot', scope: 'routing',
        desc: '定时任务失败记录（router_task_fail）留几天，0 = 永久保留。启动时与每天各清一次'
    }
];

/** key → 条目，供按点路径查元数据 */
export const SCHEMA_BY_KEY = new Map(CONFIG_SCHEMA.map((item) => [item.key, item]));

/** 按 scope 分组：file 走 router_app_setting（本次新增），routing 走原有 router_setting */
export const FILE_SCOPE_KEYS = CONFIG_SCHEMA.filter((item) => item.scope !== 'routing').map((item) => item.key);
export const ROUTING_SCOPE_KEYS = CONFIG_SCHEMA.filter((item) => item.scope === 'routing').map((item) => item.key);

/** 页面分组顺序（按出现顺序去重，避免页面自己再维护一份） */
export const CONFIG_GROUPS = [...new Set(CONFIG_SCHEMA.map((item) => item.group))];
