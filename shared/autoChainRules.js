/**
 * Agent2API 自动链路规则目录（前后端同一份）。
 *
 * 「自动链路」= Router 会自己写 Agent2API 网关的那几个后台任务。这里只描述规则本身
 * （触发时机 / 判定条件 / 处置动作 / 写的哪个网关接口 / 当前生效参数），不执行任何动作。
 *
 * 口径：
 * - 判定与阈值以实现为准，本文件是它们的「说明副本」+ 当前参数透传：改 registry.js 的
 *   syncModelPrune / syncModelReasoning / autoMaintainPools / syncRoutingGroups，
 *   或 checkinMakeup / gatewayCheckinSwitch / gatewayReserve 的判定逻辑时，必须同步改这里；
 * - 周期与开关一律由调用方传入实时配置（sync / routing），页面显示的就是此刻真在用的值，
 *   不在这里写死（只有固定间隔的网关签到守卫传常量）；
 * - 只收 Agent2API 专属的自动写任务；只读同步任务（账号 / 模型目录 / 插件目录 / 渠道排序 /
 *   图标 / 余额 / 连接数）不写网关，不在本目录。
 */

/** 秒 → 人话（30 分钟 / 5 分钟 / 30 秒）：页面徽标与触发说明共用 */
function fmtInterval(sec) {
    const value = Number(sec);
    if (!Number.isFinite(value) || value <= 0) {
        return '—';
    }
    if (value % 3600 === 0) {
        return `${value / 3600} 小时`;
    }
    if (value % 60 === 0) {
        return `${value / 60} 分钟`;
    }
    return `${value} 秒`;
}

/** 数字配置值：非数字给原始值（空串 / null 显示为空），不把未知冒充成 0 */
function numOf(value, fallback = 0) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return fallback;
    }
    return num;
}

/** 名单类配置：数组 → 逗号分隔；空数组显示「（空）」 */
function listOf(value) {
    const list = Array.isArray(value) ? value.map(item => String(item ?? '').trim()).filter(Boolean) : [];
    if (list.length === 0) {
        return '（空）';
    }
    return list.join('、');
}

/** 按任务名找台账行：只看 Agent2API 归属的行，别家同名任务不串 */
function taskOf(tasks, label) {
    for (const row of Array.isArray(tasks) ? tasks : []) {
        if (row?.label !== label) {
            continue;
        }
        if (row.accessId !== 'agent2api' && row.accessId !== null && row.accessId !== undefined) {
            continue;
        }
        return row;
    }
    return null;
}

/** 台账行 → 卡片右下角的「最近一次」读数 */
function lastOf(tasks, label) {
    const row = taskOf(tasks, label);
    if (!row) {
        return null;
    }
    return {
        at: Number(row.lastAt) || 0,
        ok: row.lastOk === true ? true : (row.lastOk === false ? false : null),
        detail: String(row.lastDetail ?? ''),
        running: row.running === true,
        nextAt: Number(row.nextAt) || 0
    };
}

/**
 * 生成自动链路规则目录。
 *
 * @param {object} input
 * @param {object} [input.sync]     config.sync 现行值（周期 / 开关 / 阈值）
 * @param {object} [input.routing]  config.routing 现行值（签到 / 保留积分 / 死成员阈值）
 * @param {Array}  [input.tasks]    /api/router/state 的任务台账行（取最近一次运行）
 * @param {number} [input.guardIntervalSec] 网关签到守卫的固定间隔（秒）
 * @returns {{ at: number, note: string, cards: Array }}
 */
export function buildAutoChainRules({ sync = {}, routing = {}, tasks = [], guardIntervalSec = 300 } = {}) {
    const intervalPrune = numOf(sync.modelPruneIntervalSec, 1800);
    const intervalReasoning = numOf(sync.modelReasoningIntervalSec, 1800);
    const intervalPool = numOf(sync.poolAutoIntervalSec, 1800);
    const intervalGroups = numOf(sync.groupsIntervalSec, 30);
    const maxPrice = numOf(sync.modelMaxPricePerM, 10);
    const makeup = routing?.checkinMakeup ?? {};
    const reserve = routing?.gatewayReserve ?? {};
    const deadThreshold = numOf(routing?.poolDeadMemberThreshold, 2);

    const cards = [
        {
            key: 'modelPrune',
            label: '模型启停清理',
            taskLabel: '模型启停清理',
            icon: 'policy',
            summary: '网关里「用不了」或「太贵」的已启用模型自动禁用',
            enabled: sync.modelPruneAuto !== false,
            enabledLabel: '自动禁用杂模型',
            intervalSec: intervalPrune,
            trigger: `Router 启动后首轮立即跑，之后每 ${fmtInterval(intervalPrune)}一轮`,
            rules: [
                {
                    name: '缺规格',
                    cond: '输入上限或输出上限缺失 / 为 0',
                    action: '在池的先移出池（连带清单号组）再禁用；保留名单挡不住这一条'
                },
                {
                    name: '无思考能力',
                    cond: 'capabilities.supportsReasoning 不是 true',
                    action: '同上：先移出池再禁用；保留名单挡不住这一条'
                },
                {
                    name: '价格超上限',
                    cond: `输入或输出单价任一超过 ${maxPrice} 元 / 百万 token`,
                    action: '只禁池外的；池内模型不动，保留名单可豁免'
                }
            ],
            writes: [
                { api: 'POST /api/models/state', note: '内置渠道逐条把 enabled 置 false' },
                {
                    api: 'POST /api/custom-providers/models',
                    note: `自定义渠道（custom-*）整表保存，每轮最多 ${numOf(sync.modelPruneCustomMaxPerRun, 50)} 条，写后回读核对`
                }
            ],
            params: [
                { label: '开关', value: sync.modelPruneAuto !== false ? '开' : '关' },
                { label: '周期', value: fmtInterval(intervalPrune) },
                { label: '价格上限', value: `${maxPrice} 元 / 百万 token` },
                { label: '保留名单', value: listOf(sync.modelPruneKeep) },
                { label: '自定义渠道每轮上限', value: String(numOf(sync.modelPruneCustomMaxPerRun, 50)) }
            ],
            last: lastOf(tasks, '模型启停清理')
        },
        {
            key: 'modelReasoning',
            label: '模型映射等级',
            taskLabel: '模型映射等级',
            icon: 'sliders',
            summary: '把启用中的模型映射统一设成该模型登记的最高推理档',
            enabled: sync.modelReasoningAuto !== false,
            enabledLabel: '自动设置推理等级',
            intervalSec: intervalReasoning,
            trigger: `Router 启动后首轮立即跑，之后每 ${fmtInterval(intervalReasoning)}一轮`,
            rules: [
                {
                    name: '只看启用中的映射',
                    cond: 'mapping.enabled === true，且目标模型在该渠道目录里',
                    action: '不满足的不在候选里，不写'
                },
                {
                    name: '取最高档',
                    cond: '渠道指定档优先（如 trae → extra_high），否则按网关全局等级表名次最高的声明档',
                    action: '当前等级已是最高档 → 跳过不写'
                },
                {
                    name: '登记不出档位',
                    cond: '模型没登记 reasoningLevels，或登记的档位都不在名次表',
                    action: '不设置，不写自定义值'
                }
            ],
            writes: [
                { api: 'POST /api/models/mappings', note: '内置渠道逐条改 reasoning，不动映射开关' },
                {
                    api: 'POST /api/custom-providers/models',
                    note: '自定义渠道整表保存，等级写在 models[].reasoning，写后回读核对'
                }
            ],
            params: [
                { label: '开关', value: sync.modelReasoningAuto !== false ? '开' : '关' },
                { label: '周期', value: fmtInterval(intervalReasoning) }
            ],
            last: lastOf(tasks, '模型映射等级')
        },
        {
            key: 'poolAuto',
            label: '池自动维护',
            taskLabel: '池自动维护',
            icon: 'stack',
            summary: '目录里新出现、够便宜且能用的模型自动加进第一个池；同时清掉指向已消失模型的归类映射',
            enabled: sync.poolAutoAdd !== false,
            enabledLabel: '自动把新模型加进池',
            intervalSec: intervalPool,
            trigger: `Router 启动后首轮立即跑，之后每 ${fmtInterval(intervalPool)}一轮`,
            rules: [
                {
                    name: '加池条件',
                    cond: '渠道在目录里且有持久可用账号；模型已启用、非图片；规格齐全（输入 / 输出都大于 0）；supportsReasoning === true；价格不超上限；不在排除名单、不在任何池',
                    action: '加进第一个池，并补建对应单号组'
                },
                {
                    name: '每轮上限',
                    cond: `每轮最多加 ${numOf(sync.poolAutoMaxPerRun, 5)} 个`,
                    action: '按目录顺序先到先得，其余下一轮继续'
                },
                {
                    name: '清失效归类',
                    cond: 'modelAliases 指向已消失的模型；渠道不在目录里的一律保留（归类按裸渠道 id 跨接入共享）',
                    action: '删掉失效条目，只改 Router 本地配置，不写网关'
                },
                {
                    name: '目录不完整',
                    cond: '自定义渠道目录没读到且没有旧清单可复用',
                    action: '整轮跳过，不加模型也不清归类'
                }
            ],
            writes: [
                { api: 'PUT /api/routing/groups', note: '池组成员加认 + 补建单号组' }
            ],
            params: [
                { label: '开关', value: sync.poolAutoAdd !== false ? '开' : '关' },
                { label: '周期', value: fmtInterval(intervalPool) },
                { label: '每轮最多', value: `${numOf(sync.poolAutoMaxPerRun, 5)} 个` },
                { label: '价格上限', value: `${maxPrice} 元 / 百万 token` },
                { label: '排除名单', value: listOf(sync.poolAutoExclude) }
            ],
            last: lastOf(tasks, '池自动维护')
        },
        {
            key: 'groupReconcile',
            label: '路由组对账',
            taskLabel: '路由组',
            icon: 'groups',
            summary: '对账单号组与池组：死成员到阈值自动摘除、账号挂少了自动补挂',
            enabled: true,
            enabledLabel: '始终运行',
            intervalSec: intervalGroups,
            trigger: `Router 启动后首轮立即跑，之后每 ${fmtInterval(intervalGroups)}一轮`,
            rules: [
                {
                    name: '死成员摘除',
                    cond: `池成员在目录里查无或已停用，连续 ≥ ${deadThreshold} 轮`,
                    action: '移出池并清理它的 a2a-acct-* 单号组'
                },
                {
                    name: '账号补挂',
                    cond: '渠道持久合格账号数 > 成员挂号数，连续 2 轮相同',
                    action: '按该渠道全部合格账号替换成员的账号清单'
                },
                {
                    name: '目录不完整',
                    cond: '模型目录这一轮没同步完',
                    action: '不计数，本轮不摘除'
                }
            ],
            writes: [
                { api: 'PUT /api/routing/groups', note: '改池组成员名单 / 成员账号清单' }
            ],
            params: [
                { label: '周期', value: fmtInterval(intervalGroups) },
                { label: '死成员阈值', value: `${deadThreshold} 轮` }
            ],
            last: lastOf(tasks, '路由组')
        },
        {
            key: 'checkinGuard',
            label: '网关签到守卫',
            taskLabel: '网关签到守卫',
            icon: 'calendar',
            summary: '把网关自己的两类自动签到停掉，签到全部由 Router 错峰执行',
            enabled: true,
            enabledLabel: '始终运行',
            intervalSec: numOf(guardIntervalSec, 300),
            trigger: `Router 启动后立即跑一次，之后每 ${fmtInterval(guardIntervalSec)}一轮`,
            rules: [
                {
                    name: '网关主轮',
                    cond: '签到条目 enabled === true',
                    action: '整条回读后只把 enabled 置 false，再写回并回读核对'
                },
                {
                    name: '网关补签轮',
                    cond: '签到条目 retryTime 非空',
                    action: '整条回读后只把 retryTime 置空，再写回并回读核对'
                },
                {
                    name: '条目缺字段',
                    cond: '条目缺 time / providers',
                    action: '拒绝回写，不冒险破坏业务字段'
                },
                {
                    name: '网关界面改回来',
                    cond: '有人在网关里重新打开签到条目',
                    action: '5 分钟内会被再次停掉'
                }
            ],
            writes: [
                { api: 'POST /api/checkin-schedules', note: '整条回写，只翻 enabled / retryTime 两个字段' }
            ],
            params: [
                { label: '周期', value: `${fmtInterval(guardIntervalSec)}（固定）` }
            ],
            last: lastOf(tasks, '网关签到守卫')
        },
        {
            key: 'checkinMakeup',
            label: '每日签到',
            taskLabel: '每日签到',
            icon: 'calendar',
            summary: 'Router 全天错峰签到：主轮 / 复检轮 / 晚场轮',
            enabled: makeup.enabled === true,
            enabledLabel: 'Router 接管每日签到',
            intervalSec: 60,
            trigger: '每 60 秒滴答一次，到了对应的轮次窗口才开跑',
            rules: [
                {
                    name: '主轮',
                    cond: `主轮开关打开，时间在 boot.startTime（${String(makeup?.boot?.startTime ?? '08:00')}）到 23:30 之间`,
                    action: '按网关今天未签名单逐号签到，排不下留次日'
                },
                {
                    name: '复检轮',
                    cond: '时间过了网关原窗口最晚 timeEnd + 30 分钟',
                    action: '只捡当天还没签上的号，补一轮'
                },
                {
                    name: '晚场轮',
                    cond: '19:00–22:00 之间',
                    action: '只补 Trae（含 trae-cn），每号最多 2 次'
                },
                {
                    name: '错峰间隔',
                    cond: '同一渠道按各自记的上次时刻排',
                    action: `同渠道 ${Math.round(numOf(makeup.sameChannelGapMinSec, 1800) / 60)}–${Math.round(numOf(makeup.sameChannelGapMaxSec, 3600) / 60)} 分钟，跨渠道 0–10 秒，一次一个号`
                },
                {
                    name: '失败分级',
                    cond: '账号资格 / 未授权、上游要求稍后手动重试、未见积分入账',
                    action: `当天不再自动打；其余按次数重试（按账号当天累计，换轮次不清零，上限 ${numOf(makeup.maxAttempts, 2)} 次）`
                },
                {
                    name: '跳过渠道',
                    cond: '渠道在签到范围排除名单里',
                    action: '不进名单、不占进度分母'
                }
            ],
            writes: [
                { api: 'POST /api/accounts/checkin {id}', note: '单号签到，一次一个、串行' }
            ],
            params: [
                { label: '开关', value: makeup.enabled === true ? '开' : '关（默认关，手动「立即补签」不受影响）' },
                { label: '主轮起点', value: String(makeup?.boot?.startTime ?? '08:00') },
                {
                    label: '同渠道间隔',
                    value: `${Math.round(numOf(makeup.sameChannelGapMinSec, 1800) / 60)}–${Math.round(numOf(makeup.sameChannelGapMaxSec, 3600) / 60)} 分钟`
                },
                { label: '重试次数', value: `${numOf(makeup.maxAttempts, 2)} 次` },
                { label: '跳过渠道', value: listOf(makeup.skipProviders) }
            ],
            last: lastOf(tasks, '每日签到')
        },
        {
            key: 'reserve',
            label: '保留积分轮换',
            taskLabel: '保留积分轮换',
            icon: 'sliders',
            summary: '按渠道每天给每个号轮换一个余额跳过阈值（功能默认停用）',
            enabled: reserve.enabled === true,
            enabledLabel: '每日阈值轮换',
            intervalSec: 60,
            trigger: `每 60 秒滴答一次，到了 ${String(reserve.dailyAt ?? '04:10')} 之后当天还没跑就开跑`,
            rules: [
                {
                    name: '取值',
                    cond: '每个号每天从渠道区间里取一个整数（按日期 + 渠道 + 账号播种）',
                    action: '同一天重启不重算、跨天换值'
                },
                {
                    name: '打散',
                    cond: '同渠道内多个号',
                    action: '区间洗牌打散，并与上一次（跨天）相同的值错开一格'
                },
                {
                    name: '跳过',
                    cond: '账号用「余额不足自动禁用」；或当前阈值已经一致',
                    action: '不动它 / 不重复写'
                }
            ],
            writes: [
                {
                    api: 'PATCH /api/accounts/{id}',
                    note: '只改「账号级 / 余额 / 小于 / 跳过 / 单条件」那一组的阈值，其余条件组原样带回，写后回读核对'
                }
            ],
            params: [
                { label: '开关', value: reserve.enabled === true ? '开' : '关（默认停用）' },
                { label: '每天时刻', value: String(reserve.dailyAt ?? '04:10') },
                {
                    label: '渠道区间',
                    value: Object.keys(reserve.providers ?? {}).length > 0
                        ? `${Object.keys(reserve.providers ?? {}).length} 个渠道已配区间`
                        : '（空）'
                }
            ],
            last: lastOf(tasks, '保留积分轮换')
        }
    ];

    return {
        at: Date.now(),
        note: '只列 Router 会自动写 Agent2API 网关的任务；只读同步任务（账号 / 模型目录 / 插件目录 / 渠道排序 / 图标 / 余额 / 连接数）不写网关，在「定时任务」页看。',
        cards
    };
}
