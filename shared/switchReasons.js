/**
 * 换号原因码字典（服务端与面板共用一份，避免两边文案对不上）。
 *
 * 三类码：
 * - 门卫类（BLOCK_REASONS）：账号过不去的那道门，来自 channelState.accountBlockReason；
 * - 选路类（REJECT_REASONS）：渠道 / 模型条目被淘汰的原因，来自 scheduler 选路过程；
 * - 事件类（EVENT_CAUSES）：换号事件自身的触发来源。
 */

/** 门卫类：账号为什么不能用。 */
export const BLOCK_REASONS = {
    missing: '账号不存在',
    disabled: '账号已停用',
    noCredentials: '缺凭证',
    needsRelogin: '要重登',
    expired: '已过期',
    gatewayCooling: '网关侧冷却中',
    localCooldown: '本侧冷却中（429 / 鉴权失败 / 超时）',
    // 网关限制器 503 后本单记住的「渠道|账号」：只对这一单跳过，不锁号、不退避渠道，
    // 换号流水 / 决策快照会带这个码，页面要能翻成人话（原来落到原始英文码）
    excludedThisRequest: '本单已在此号上被网关限制器拦下（本单换号，不锁号）',
    notRoutable: '账号受限（网关标记不可取用）',
    zeroBalance: '账号余额 / 积分归零（Router 零额度硬闸）',
    limiterBlocked: '该号被网关限制器拦下（账号级额度 / Token 周期）',
    dailyCallLimit: '达今日调用次数上限（Router 单号日预算，次日 0 点恢复）',
    noGroup: '单号组未就绪',
    featureBlocked: '账号不支持工具调用（上游限制）',
    accountModelExcluded: '该号没这个模型的权限（上游限制，同号其他模型照常）',
    limiterModelBlocked: '该号这个模型被网关限制器拦下（额度 / Token 周期，同号其他模型照常）',
    gatewayModelRateLimit: '该号这个模型被网关限流（同号其他模型照常）',
    notInEntry: '旧号不在本轮服务范围内（不是这个模型的号）'
};

/** 选路类：渠道或条目为什么被淘汰。 */
export const REJECT_REASONS = {
    inFlightFull: '渠道并发已满',
    candidateHeld: '候选渠道（正常渠道能接时不参与）',
    backupHeld: '备选渠道（正常与候选渠道能接时不参与）',
    switching: '换号进行中',
    channelCooling: '渠道退避中',
    activeBusy: '旧号不可用，但渠道还有请求没处理完',
    switchLocked: '旧号不可用，但换号锁未释放',
    tierTooLow: '条目档位不够',
    modelDisabled: '模型已停用',
    modelExcluded: '条目被临时排除（组内无可用成员 / 能力不匹配）',
    noUsableAccount: '条目下没有过门卫的账号',
    noCapability: '成员缺能力信息',
    noEntry: '没有可服务条目',
    priceTooHigh: '预估价超过每百万上限',
    visionDisabled: '渠道在人工无视觉名单里',
    noImageSupport: '目录标记该模型不支持图片',
    visionBlocked: '图片能力被临时屏蔽（上传失败 / 不支持图片输入）',
    toolDisabled: '渠道在人工不支持工具名单里',
    noToolSupport: '目录标记该模型不支持工具调用',
    contextCap: '本轮上下文超过该条目实测上限',
    externalInflightFull: '上游入口并发已满（外部并发闸，只跳过本次）',
    // Router 自动停用（2026-12-11 新增）：条目级熔断升级到第 2 级后写进停用名单，
    // 人工恢复前不再选它（不是号坏了，也不是整条渠道坏了）。
    routerDisabled: 'Router 已自动停用该条目（上游反复拒绝，需人工恢复）'
};

/** 事件类：这次换号是被什么触发的。 */
export const EVENT_CAUSES = {
    switch: '调度器主动换号',
    failure: '上一轮失败触发',
    activate: '渠道首次激活',
    firstActivate: '渠道首次激活',
    channelSwitch: '上游失败，渠道被退避',
    failureSwitch: '上游失败，旧号被冷却',
    unknown: '原因不明'
};

/**
 * 换号锁需要加长到至少 1 小时的换号原因码（`02-16`）：
 * 旧活跃号因零额度硬闸、网关限制器账号级 / 模型级命中而不可用时，
 * 换到新号后换号锁至少保持 `FIXED_FAILURE_SEC.blockedSwitchLockSec`。
 */
export const LONG_SWITCH_LOCK_REASONS = ['zeroBalance', 'limiterBlocked', 'limiterModelBlocked'];

/**
 * 原因码 → 人话说明。查不到就原样返回码本身（不吞信息）。
 */
export function describeReason(code) {
    if (!code) {
        return '—';
    }
    return BLOCK_REASONS[code] ?? REJECT_REASONS[code] ?? EVENT_CAUSES[code] ?? code;
}
