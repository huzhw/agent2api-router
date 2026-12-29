/**
 * 锁与冷却的类型目录（前后端共用的唯一一份）。
 *
 * 后端 `GET /api/router/locks` 出的每条锁都带 `type`，页面靠这张表把码翻成人话、
 * 给配色档。原来只在「锁与冷却」页写死一份，运行监控页也要用同一套文案，
 * 抽到这里避免两页各抄一份、改一处漏一处。
 *
 * 字段：
 * - key：与后端 `type` 一一对应；
 * - label：页面徽章 / 筛选胶囊上的短名；
 * - tone：配色档（danger / warn / muted / info）；
 * - hint：悬停解释「这类锁挡什么、不挡什么」。
 */
export const LOCK_TYPES = [
    { key: 'accountCooldown', label: '账号冷却', tone: 'danger', hint: '失败策略歇号：429 / 401 / 403 / 风控 / 额度 / 慢超时' },
    { key: 'channelBackoff', label: '渠道退避', tone: 'warn', hint: '整条渠道歇：5xx / 连不上 / 超时 / 40302 冻结' },
    { key: 'switchLock', label: '换号锁', tone: 'muted', hint: '换号后的稳定锁，只挡换号不挡请求；零额度 / 限制器拦下导致换号时至少 1 小时' },
    { key: 'featureBlock', label: '特性限制', tone: 'info', hint: '该号不带工具照常用，带工具的请求跳过它；撞上的那单换渠道重试' },
    { key: 'modelExclusion', label: '条目排除', tone: 'info', hint: '「渠道 × 模型」临时排除，同渠道其它模型照常' },
    { key: 'accountModelExclusion', label: '号×模型排除', tone: 'info', hint: '这个号没这个模型的权限：只跳过该组合，同号其它模型照常' },
    { key: 'visionBlock', label: '图片屏蔽', tone: 'info', hint: '只挡带图请求：图片上传失败 / 不支持图片输入，纯文本照常' },
    { key: 'contextCap', label: '上下文上限', tone: 'info', hint: '该条目实测装不下更大的请求：超过上限的请求跳过它，小请求照常' },
    { key: 'rateLimitStrikes', label: '429 计数', tone: 'warn', hint: '窗口内反复撞限流，满阈值升级成锁号' },
    { key: 'gatewayLimited', label: '网关受限', tone: 'danger', hint: '网关判的：要重登 / 余额低 / 网关冷却' }
];

/**
 * 按类型码取展示定义；后端以后新增的类型原样显示码本身，不吞信息。
 *
 * @param {string} type 后端 `type` 字段
 * @returns {{key: string, label: string, tone: string, hint: string}} 展示定义
 */
export function lockTypeOf(type) {
    return LOCK_TYPES.find(item => item.key === type) ?? { key: type, label: type, tone: 'muted', hint: '' };
}
