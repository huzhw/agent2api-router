/**
 * 接入连接参数的对外视图：管理台「接入参数」页的唯一数据源。
 *
 * 每家接入在这里声明两样东西：
 * - upstream：上游是谁（进程 / 端口 / 入口路径），页面直接用人话展示；
 * - fields：允许展示的参数键白名单（顺序即页面顺序）。
 *
 * 口径：
 * - 白名单外的键一律不下发，密钥类只回 `configured`（配没配），路径与明文不出后端；
 * - 只认已登记的接入 id；没登记的接入仍只回 enabled + kind，不猜它的参数结构；
 * - 行是数组不是对象：顺序稳定，前端不用再猜键名，加字段只改这一处。
 *
 * 注意：这里只做「展示」，运行期读参数仍由各适配器自己从 routing.access 取。
 */

/** 各家接入的上游说明（页面「上游」一栏） */
const ACCESS_UPSTREAM = Object.freeze({
    agent2api: {
        name: 'Agent2API 网关',
        detail: '本机 18795 · 账号聚合 / 令牌刷新 / 插件 / 签到'
    },
    zcode2api: {
        name: 'Zcode2API',
        detail: '单渠道反代 · 推理 / 控制台地址见下方参数 · 账号与额度在它自己的 SQLite'
    },
    workbuddy: {
        name: '日报管家面板 · WorkBuddy 池入口',
        detail: '面板的 /wbhub-router（不兜底入口，与 DSH 共用同一号池与 4 路闸；默认 18787，以下方地址为准）'
    },
    workbuddy2api: {
        name: 'WorkBuddy2API Hub',
        detail: '按 X-Realm 分为 WorkBuddy 账号池 / CodeArts（华为云）/ 小浣熊（商汤）三条渠道（地址见下方参数）'
    },
    magpie: {
        name: 'Magpie 网关',
        detail: '本机 Magpie（默认 18794）· 插件账号按 provider 分渠道 · 只读账号 / 额度 / 上限 / 代理后按真实账号选路'
    },
    deveco: {
        name: 'OpenCode2API 桥 → 华为 DevEco',
        detail: '桥 → DevEco 官方无头服务 · 单账号渠道（桥地址与额度口见下方参数）'
    },
    phanthy: {
        name: 'OpenCode2API 桥 → Phanthy Code',
        detail: '桥 → phanthy-codeo 官方无头服务 · 单账号渠道（桥地址见下方参数）'
    }
});

/**
 * 各家接入的渠道显示名（渠道 id → 全称）。
 *
 * 用途：渠道关掉时它不在接入层合并视图里，页面按这张表补全称，
 * 免得在「渠道开关」这类地方露出裸渠道 id（wb / codearts / raccoon）。
 * 只写显示文案，不改渠道 id、不改启停语义。
 */
const ACCESS_CHANNEL_LABELS = Object.freeze({
    workbuddy2api: {
        wb: 'WorkBuddy 账号池（WorkBuddy2API Hub 直连）',
        codearts: 'CodeArts（华为云）',
        raccoon: '小浣熊（商汤）'
    }
});

/**
 * 参数白名单：source 决定从配置的哪一层取值。
 * - top：zcode2api 的连接参数直接放在 routing.access.zcode2api 下；
 * - params：其它接入统一放在 routing.access.<id>.params 下。
 *
 * kind：text / number / bool / list / map / secret（secret 只回配没配）。
 */
const ACCESS_FIELDS = Object.freeze({
    agent2api: {
        source: 'top',
        fields: []
    },
    zcode2api: {
        source: 'top',
        fields: [
            { key: 'baseUrl', label: '推理网关地址', kind: 'text' },
            { key: 'adminUrl', label: '控制台地址', kind: 'text' },
            { key: 'dbFile', label: '账号库文件', kind: 'text' },
            { key: 'manageAccounts', label: '接管单号分组', kind: 'bool' },
            { key: 'accountFamilies', label: '接管范围（账号族）', kind: 'list', hint: '空 = 全部账号' },
            { key: 'syncIntervalSec', label: '同步周期（秒）', kind: 'number' },
            { key: 'adminPasswordFile', label: '管理密码文件', kind: 'secret' }
        ]
    },
    workbuddy: {
        source: 'params',
        fields: [
            { key: 'baseUrl', label: '池入口地址', kind: 'text' },
            { key: 'models', label: '模型启用名单', kind: 'list', hint: '空 = 全部启用' },
            { key: 'usageUrl', label: '余额读数地址', kind: 'text' },
            { key: 'poolQuotaUrl', label: '逐号额度地址', kind: 'text' },
            { key: 'poolCreditsUrl', label: '逐号积分地址', kind: 'text' },
            { key: 'usageStatsUrl', label: '用量统计地址', kind: 'text' },
            { key: 'apiKeyFile', label: '面板网关密钥文件', kind: 'secret' },
            { key: 'apiKeyEnv', label: '密钥环境变量名', kind: 'text' }
        ]
    },
    workbuddy2api: {
        source: 'params',
        fields: [
            { key: 'baseUrl', label: 'Hub 地址', kind: 'text' },
            { key: 'channels', label: '渠道开关', kind: 'map', hint: 'true = 启用该渠道' },
            { key: 'models', label: '模型启用名单兜底', kind: 'list', hint: 'WorkBuddy 账号池渠道跟随 Hub 模型目录勾选；读不到时用这份名单，空 = 全部启用' },
            { key: 'hubSettingsFile', label: 'Hub 设置文件', kind: 'text', hint: '读 Hub 设置里的 agent_models 勾选，作为 WorkBuddy 账号池渠道的启用名单真源' },
            { key: 'panelPasswordFile', label: 'Hub 面板密码文件', kind: 'secret', hint: '读积分包到期（Hub 面板口 /accounts）；不配取设置文件同目录的 credentials-local.txt' },
            { key: 'apiKeyFile', label: 'Hub 密钥文件', kind: 'secret' },
            { key: 'apiKeyEnv', label: '密钥环境变量名', kind: 'text' }
        ]
    },
    magpie: {
        source: 'params',
        fields: [
            { key: 'baseUrl', label: 'Magpie 网关地址', kind: 'text' },
            { key: 'providers', label: '启用渠道（Magpie provider）', kind: 'list', hint: '空 = accounts / models 里出现的全部 provider' },
            { key: 'models', label: '模型启用名单', kind: 'list', hint: '空 = 跟随 Magpie 的模型勾选；填了只收窄' },
            { key: 'providersFile', label: 'Magpie providers.json', kind: 'text', hint: '只读：账号用量上限、代理、模型勾选' },
            { key: 'pluginProvidersFile', label: 'Magpie plugin-providers.json', kind: 'text', hint: '只读：全量模型目录；空取 providers.json 同目录' },
            { key: 'apiKeyFile', label: 'Magpie 密钥文件', kind: 'secret' },
            { key: 'apiKeyEnv', label: '密钥环境变量名', kind: 'text' }
        ]
    },
    deveco: {
        source: 'params',
        fields: [
            { key: 'baseUrl', label: '桥地址', kind: 'text' },
            { key: 'models', label: '模型启用名单', kind: 'list', hint: '空 = 全部启用' },
            { key: 'contextTokens', label: '上下文上限（token）', kind: 'number' },
            { key: 'outputTokens', label: '输出上限（token）', kind: 'number' },
            { key: 'balanceUrl', label: '额度口地址', kind: 'text' },
            { key: 'balanceUnit', label: '额度单位', kind: 'text' },
            { key: 'balanceTtlSec', label: '额度缓存（秒）', kind: 'number' },
            { key: 'balanceTimeoutMs', label: '额度超时（毫秒）', kind: 'number' },
            { key: 'apiKey', label: '桥密钥', kind: 'secret' },
            { key: 'apiKeyFile', label: '桥密钥文件', kind: 'secret' },
            { key: 'apiKeyEnv', label: '密钥环境变量名', kind: 'text' }
        ]
    },
    phanthy: {
        source: 'params',
        fields: [
            { key: 'baseUrl', label: '桥地址', kind: 'text' },
            { key: 'models', label: '模型启用名单', kind: 'list', hint: '空 = 全部启用' },
            { key: 'contextTokens', label: '上下文上限（token）', kind: 'number' },
            { key: 'outputTokens', label: '输出上限（token）', kind: 'number' },
            { key: 'providerUrl', label: '能力位口（/provider）', kind: 'text', hint: '读每模型视觉 / 思考 / 上下文 / 输出' },
            { key: 'credentialFile', label: 'CLI 凭证文件（积分单价）', kind: 'secret' },
            { key: 'creditPricingUrl', label: '积分单价口', kind: 'text' },
            { key: 'balanceUrl', label: '额度口地址', kind: 'text' },
            { key: 'balanceUnit', label: '额度单位', kind: 'text' },
            { key: 'balanceTtlSec', label: '额度缓存（秒）', kind: 'number' },
            { key: 'balanceTimeoutMs', label: '额度超时（毫秒）', kind: 'number' },
            { key: 'apiKey', label: '桥密钥', kind: 'secret' },
            { key: 'apiKeyFile', label: '桥密钥文件', kind: 'secret' },
            { key: 'apiKeyEnv', label: '密钥环境变量名', kind: 'text' }
        ]
    }
});

/**
 * 值归一：只输出可 JSON 序列化的安全形状，避免把函数 / 类实例带到接口。
 *
 * @param {string} kind 字段类型
 * @param {*} raw 配置原值
 * @returns {*} 展示用值
 */
function valueOf(kind, raw) {
    if (kind === 'bool') {
        return raw === true;
    }
    if (kind === 'number') {
        const number = Number(raw);
        if (Number.isFinite(number)) {
            return number;
        }
        return null;
    }
    if (kind === 'list') {
        if (!Array.isArray(raw)) {
            return [];
        }
        return raw.map(item => String(item));
    }
    if (kind === 'map') {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return {};
        }
        const result = {};
        for (const [key, value] of Object.entries(raw)) {
            result[key] = value === true;
        }
        return result;
    }
    if (raw === null || raw === undefined) {
        return '';
    }
    return String(raw);
}

/**
 * 某家接入的对外视图。
 *
 * @param {string} id 接入 id
 * @param {object} access 归一后的接入配置
 * @returns {{enabled: boolean, kind: string, upstream?: object, params?: object[]}} 对外视图
 */
export function publicAccessView(id, access) {
    const enabled = access?.enabled === true;
    const kind = typeof access?.kind === 'string' && access.kind.trim() ? access.kind.trim() : id;
    const upstream = ACCESS_UPSTREAM[id];
    const definition = ACCESS_FIELDS[id];
    if (!upstream || !definition) {
        // 没登记的接入：只回开关与类型，参数结构不猜、不摊
        return { enabled, kind };
    }
    const source = definition.source === 'params' ? access?.params : access;
    const params = [];
    for (const field of definition.fields) {
        const raw = source?.[field.key];
        if (field.kind === 'secret') {
            // 密钥只看「配没配」，路径 / 明文一律不出后端
            params.push({
                key: field.key,
                label: field.label,
                kind: 'secret',
                configured: Boolean(raw)
            });
            continue;
        }
        if (raw === undefined) {
            // 没配的键不占行，页面按行数就能看出配置完整度
            continue;
        }
        const row = {
            key: field.key,
            label: field.label,
            kind: field.kind,
            value: valueOf(field.kind, raw)
        };
        if (field.hint) {
            row.hint = field.hint;
        }
        params.push(row);
    }
    return { enabled, kind, upstream, params, channelLabels: ACCESS_CHANNEL_LABELS[id] ?? null };
}

/**
 * 这家接入有没有登记对外视图（页面据此判断「能不能展示上游与参数」）。
 *
 * @param {string} id 接入 id
 * @returns {boolean} true = 有声明
 */
export function hasPublicAccessView(id) {
    return Boolean(ACCESS_UPSTREAM[id] && ACCESS_FIELDS[id]);
}
