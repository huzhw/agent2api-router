/**
 * 渠道级知识库：每个渠道的定性 + 转发形态 + 问题清单。
 * 转发形态（relay）决定模型目录「精度判定」列的主行：
 *   - 'official'：官方转发渠道（官方网关 / 官方客户端 / 官方套餐 / 额度转发）
 *   - 'unknown'：消费端转API / 黑箱 / 自接上游，权重无证据，主行「无法确认」
 * upstream 细分为 official 渠道的上游形态（决定主行是点名厂牌还是标具体形态）：
 *   - 'direct'：有公开依据证明厂牌官方直发，主行点名厂牌（GLM官方（智谱）…）
 *   - 'selfhost'：官方自有算力部署开源权重，非厂牌 API 直转，主行写「XX（自部署）」
 *   - 'resale'：官方渠道转售第三方额度 / 权重，主行写「XX（转售）」
 *   - 'platform'：渠道官方，但上游形态查不到依据，主行写「XX（上游未证）」
 *   - 不写：无依据，保守按「无法确认」处理
 * suspectModels：官方渠道上未见托管记录的第三方模型 ID 前缀，命中即强制「无法确认」；确认官方合作后手动移除。
 * 只描述渠道，不描述模型；模型本身的版本映射与官方口径在 modelMeta.js，两者不混写。
 * 渠道 × 模型的具体问题（如某渠道在售已下线型号）归入该渠道的 issues，挂在悬停明细里。
 * 数据截至 2026-11-30，来自当轮公开资料调研（官网 / 官方文档 / GitHub 逆向项目实录）。
 */
import { explicitFamilyHostOf } from './channelFamily.js';

// 渠道情报核实时间：这批调研数据的核实完成日期（整批统一，之后重新调研时同步更新）
export const VERIFIED_AT = '2026-11-30';

// 渠道条目：label 徽标文案 / desc 渠道定性 / relay 转发形态 / issues 问题清单 / suspectModels 存疑模型前缀（可选）
const CHANNELS = {
    officeace: {
        label: '官方网关',
        desc: '华为云果办，模型走华为云 MaaS 官方网关转发，非自部署',
        relay: 'official',
        upstream: 'direct',
        issues: [
            '目录中的 deepseek-v4.1-flash-1017 注册表挂着但实测 404，属未上线测试项'
        ]
    },
    autoclaw: {
        label: '官方客户端',
        desc: '智谱 AutoGLM 官方客户端（国内版走 zhipuai 线路），非自部署',
        relay: 'official',
        upstream: 'direct',
        issues: [
            'GLM-5.4 是显示名，真实模型 id 为 glm-x-preview（预览通道），非正式 5.4',
            'GLM-5.3-Flash 白天高峰限流（应用内公告称 23:00-09:00 畅通）',
            'GLM-5.3-FlashX 的真实 id 带 -legal 后缀（法律向变体）'
        ]
    },
    zcode: {
        label: '官方客户端',
        desc: '智谱 ZCode 官方编程客户端（GLM 官方直转），架构师确认归属官方',
        relay: 'official',
        upstream: 'direct',
        issues: []
    },
    'minimax-code': {
        label: '官方套餐',
        desc: 'MiniMax 官方编程套餐（MiniMax Code 官方入口），架构师确认归属官方',
        relay: 'official',
        upstream: 'direct',
        // 套餐里转售的第三方 Kimi 不是 MiniMax 自家权重，命中即降「无法确认」
        suspectModels: ['kimi-'],
        issues: [
            'kimi-k2.5 官方已下线，该渠道仍在售',
            'kimi-k2.6 官方已停新用户，2026-12 底全面下线'
        ]
    },
    lobsterai: {
        label: '官方客户端',
        desc: '网易有道开源桌面 Agent（LobsterAI），内置有道官方模型目录，也支持自带 key',
        relay: 'official',
        // 有道自己的模型目录，但目录里的模型怎么接入没有公开依据
        upstream: 'platform',
        issues: []
    },
    trae: {
        label: '额度转发',
        desc: '字节 AI IDE；官方文档写明额度来自各服务商 Coding Plan / Agent Plan 套餐或按量计费',
        relay: 'official',
        // 额度来自服务商套餐 = 转售；不等于模型权重是第三方原版
        upstream: 'resale',
        issues: []
    },
    modelscope: {
        label: '官方平台',
        desc: '阿里魔搭 ModelScope 模型托管与 API-Inference 服务；托管推理精度官方未披露',
        relay: 'unknown',
        issues: []
    },
    qwenwork: {
        label: '消费端转API',
        desc: '千问办公，官方口径「基于千问系列大模型」，未点名具体版本',
        relay: 'unknown',
        issues: []
    },
    doubaowork: {
        label: '消费端转API',
        desc: '豆包工作台，产品页未公开模型清单与版本',
        relay: 'unknown',
        issues: []
    },
    dumate: {
        label: '消费端转API',
        desc: '百度搭子（DuMate）通用智能体，底层模型清单未公开',
        relay: 'unknown',
        issues: []
    },
    loomy: {
        label: '消费端转API',
        desc: '讯飞 Loomy，官方页宣称支持星火/DeepSeek/千问/豆包/Kimi/MiniMax，未给版本号',
        relay: 'unknown',
        issues: []
    },
    quwork: {
        label: '消费端转API',
        desc: '趣工作，官网无模型清单，百科口径仅称「AI 智能体底座 DeepSeek」',
        relay: 'unknown',
        issues: []
    },
    raccoon: {
        label: '消费端转API',
        desc: '商汤小浣熊工作台，按「标准/升级模型」档位售卖，未公布具体型号',
        relay: 'unknown',
        issues: [
            '模型 id 为哈希后缀（raccoon-260817-A/B 双后端），官方无对应公告'
        ]
    },
    catpaw: {
        label: '消费端转API',
        desc: '美团 CatPaw；官方 2026-07 发布稿只公布 LongCat 2.0',
        relay: 'unknown',
        issues: [
            '目录含 GLM/Kimi/DeepSeek/MiniMax 等非美团模型，官方稿未提及，来源存疑'
        ]
    },
    'custom-4d3e7712d39c': {
        label: '额度转发',
        desc: '腾讯 WorkBuddy 的第三方多账号网关（本机 workbuddy2api-hub）；上游是 WorkBuddy 官方接口，目录是它转售的第三方额度',
        relay: 'official',
        // 目录全是 DeepSeek / GLM / MiniMax 等第三方模型：WorkBuddy 自己不产这些权重，按转售算
        upstream: 'resale',
        issues: [
            '上游自 2026-10-23 起收紧对非官方客户端的识别与拦截，账号可能被限流或封禁',
            '并发受上游「账号 + 分钟」计 token 与风控约束，面板侧限 4 路，超出回 503 panel_inflight_limit'
        ]
    },
    // WorkBuddy 换成独立接入（workbuddy）后的裸渠道 id：定性与历史网关 id 一致，按官方渠道转售第三方额度。
    // 老 id custom-4d3e7712d39c 的条目保留：历史账本 / 别名归并读数仍会按它查。
    wbhub: {
        label: '额度转发',
        desc: '腾讯 WorkBuddy 的第三方多账号网关（本机 workbuddy2api-hub）；上游是 WorkBuddy 官方接口，目录是它转售的第三方额度',
        relay: 'official',
        // 目录全是 DeepSeek / GLM / MiniMax 等第三方模型：WorkBuddy 自己不产这些权重，按转售算
        upstream: 'resale',
        issues: [
            '上游自 2026-10-23 起收紧对非官方客户端的识别与拦截，账号可能被限流或封禁',
            '并发受上游「账号 + 分钟」计 token 与风控约束，面板侧限 4 路，超出回 503 panel_inflight_limit'
        ]
    },
    // WorkBuddy 改由 Router 直连 hub 后的裸渠道 id（hub 的 wb 出口，X-Realm: cn）：
    // 与 wbhub 同一条上游、同一批号，定性沿用「官方渠道转售第三方额度」。
    wb: {
        label: '额度转发',
        desc: '腾讯 WorkBuddy 的第三方多账号网关（本机 workbuddy2api-hub）；上游是 WorkBuddy 官方接口，目录是它转售的第三方额度',
        relay: 'official',
        // 目录全是 DeepSeek / GLM / MiniMax 等第三方模型：WorkBuddy 自己不产这些权重，按转售算
        upstream: 'resale',
        issues: [
            '上游自 2026-10-23 起收紧对非官方客户端的识别与拦截，账号可能被限流或封禁',
            '并发受上游「账号 + 分钟」计 token 与风控约束；Router 按单活跃号 + 每渠道 2 路收口'
        ]
    },
    // DevEco Code：华为官方编程客户端，模型经华为官方服务（本机 14096 无头服务）分发，
    // Router 通过本机 opencode2api 桥转 OpenAI 兼容口接入（单账号，不建组不建 key）。
    deveco: {
        label: '官方客户端',
        desc: '华为 DevEco Code 官方编程客户端；内置 DeepSeek / GLM 免费模型额度，模型经华为官方服务直转，非自部署',
        relay: 'official',
        upstream: 'direct',
        issues: []
    },
    // Phanthy Code：Phanthy 官方编程客户端（phanthy-codeo CLI），模型经官方网关分发；
    // Router 通过本机 opencode2api 桥转 OpenAI 兼容口接入（单账号，不建组不建 key）。
    phanthy: {
        label: '官方客户端',
        desc: 'Phanthy Code 官方编程客户端（phanthy-codeo CLI，套餐积分计费）；模型目录含 DeepSeek / GLM / Kimi 及 Phana / Phano 系列',
        relay: 'official',
        // 渠道官方，但内置第三方模型的上游形态查不到公开依据
        upstream: 'platform',
        issues: []
    },
    'custom-0495a81e3d68': {
        label: '官方平台',
        desc: '商汤日日新；官网当前在列 SenseNova 6.8 Flash / U1.6 Lite / U1 Pro',
        relay: 'official',
        upstream: 'direct',
        // 商汤自家（sensenova-*）按原版权重判；Kimi/GLM/DeepSeek/书生是第三方且官网未见托管记录，命中即降「无法确认」
        suspectModels: ['kimi-', 'glm-', 'deepseek-', 'intern-'],
        issues: [
            'Intern-S1/S2 商汤官网未见托管记录'
        ]
    },
    // Kimi Code 订阅（网关自定义提供商「Kimi-Plus订阅」）：Moonshot 官方订阅，
    // 模型经 Kimi Code 官方托管接口 api.kimi.com/coding/v1 直转，权重是 Kimi 自家模型。
    // 裸渠道 id 是网关自定义提供商的 id（custom- 前缀 + 随机后缀）：
    // 在网关重建这个自定义提供商会换 id，届时需同步改这里（认渠道名「Kimi-Plus订阅」）。
    'custom-f3c964411f2b': {
        label: '官方平台',
        desc: 'Moonshot Kimi Code 订阅（Plus 档）；模型经 Kimi Code 官方托管接口 api.kimi.com/coding/v1 直转',
        relay: 'official',
        upstream: 'direct',
        issues: []
    },
    // Kimi Code（网关内置插件渠道 agent2api-wasm-kimi，裸渠道 id = kimi）：Moonshot 官方
    // Kimi Code 订阅，模型经 Kimi Code 官方接口直转，权重是 Kimi 自家模型；
    // 与旧自定义提供商「Kimi-Plus订阅」同一条上游，定性沿用官方直转。
    kimi: {
        label: '官方平台',
        desc: 'Moonshot Kimi Code（官方编程订阅）；模型经 Kimi Code 官方接口直转',
        relay: 'official',
        upstream: 'direct',
        issues: []
    },
    monkeycode: {
        label: '平台自接',
        desc: '长亭科技开源企业级 AI 开发平台，上游模型由部署方自行接入',
        relay: 'unknown',
        issues: []
    },
    codearts: {
        label: '黑箱',
        desc: '与华为云 CodeArts 同名，但华为云官方产品是 DevOps 平台，从未公告转售 GLM/Kimi 等模型',
        relay: 'unknown',
        issues: [
            '疑似蹭名聚合站，建议以 base URL / 收款方核实'
        ]
    },
    codar: {
        label: '黑箱',
        desc: 'speedai.com 旗下，自称「自研科研版 Codex」',
        relay: 'unknown',
        issues: [
            '66 个模型清单不公开，Codar-C1 无公开模型卡'
        ]
    },
    tabbit: {
        label: '黑箱',
        desc: '公开检索无官网 / 公告 / 模型信息',
        relay: 'unknown',
        issues: []
    },
    kuku: {
        label: '黑箱',
        desc: '公开检索无官网 / 公告 / 模型信息',
        relay: 'unknown',
        issues: []
    },
    atomcode: {
        label: '黑箱',
        desc: '公开检索仅命中同名编程 Agent 项目，无渠道公告',
        relay: 'unknown',
        issues: []
    },
    'cline-free': {
        label: '黑箱',
        desc: 'Cline 免费池；cline.bot 官方模型页未列 Nemotron',
        relay: 'unknown',
        issues: []
    }
};

/**
 * 按渠道 id 查知识库：未知 id 返回 null（标题不显示徽标）。
 *
 * 渠道族继承（2026-12-06 起，与 shared/channelFamily.js 同一对后缀）：
 * `<base>-plugin` / `<base>-cn` 知识库里没有独立条目时回落主渠道条目 —— 同一家上游的
 * 定性（官方 / 黑箱）、转发形态、存疑模型清单与主渠道完全一致，插件条目不用逐个维护；
 * 主渠道不在知识库里（如 foo-plugin 没有 foo 条目）照旧返回 null，不误挂。
 * 显式同上游继承（2026-12-20 起）：channelFamily.js 显式登记表里的成员（autoclaw-intl → autoclaw）
 * 命名后缀对不上，同样在直接查不到时回落主渠道条目；主渠道没条目照旧返回 null。
 */
export function lookupChannelMeta(providerId) {
    const key = String(providerId ?? '').trim();
    if (!key) {
        return null;
    }
    // hasOwn 判存在：CHANNELS 是普通对象，key 取 'constructor' 这类原型键会命中原型上的
    // 函数（truthy），被当成渠道条目返回，下游 channel.upstream / relay 全是 undefined。
    const direct = Object.prototype.hasOwnProperty.call(CHANNELS, key) ? CHANNELS[key] : null;
    if (direct) {
        return direct;
    }
    const lower = key.toLowerCase();
    for (const suffix of ['-plugin', '-cn']) {
        if (!lower.endsWith(suffix)) {
            continue;
        }
        const baseKey = lower.slice(0, -suffix.length);
        const base = Object.prototype.hasOwnProperty.call(CHANNELS, baseKey) ? CHANNELS[baseKey] : null;
        if (base) {
            return base;
        }
    }
    // 显式同上游登记：命名后缀对不上的成员（autoclaw-intl）回落主渠道条目，主渠道没条目不猜
    const host = explicitFamilyHostOf(key);
    if (host) {
        return Object.prototype.hasOwnProperty.call(CHANNELS, host) ? CHANNELS[host] : null;
    }
    return null;
}

/**
 * 该渠道是否把这个模型列为存疑（suspectModels 前缀命中即算）：
 * 官方渠道上挂的非自家 / 未见托管记录的模型，权重判定降级「无法确认」。
 */
export function isSuspectModel(channel, modelId) {
    const id = String(modelId ?? '').trim().toLowerCase();
    if (!channel || !id) {
        return false;
    }
    return (channel.suspectModels ?? []).some(prefix => id.startsWith(prefix));
}

/**
 * 渠道简称（请求日志 / 账本 / 报告展示用）：与日报管家侧同一份文案，
 * 保证两边页面显示的渠道名一致。上面 CHANNELS 的 label 是「定性标签」（官方网关 / 官方客户端），
 * 不是唯一简称，不能拿来当渠道显示名。
 */
const PROVIDER_SHORT_LABELS = {
    raccoon: 'Raccoon',
    autoclaw: 'AutoClaw',
    qoder: 'Qoder',
    'qoder-intl': 'Qoder 国际',
    trae: 'Trae',
    'cline-free': 'Cline 免费',
    officeace: '果办',
    doubaowork: '豆包工作',
    quwork: 'QuWork',
    qwenwork: 'QwenWork',
    astudio: 'AStudio',
    // 直连 hub 的 WorkBuddy 渠道（hub 的 wb 出口）
    wb: 'WorkBuddy',
    // 路由组：网关对外条目 owned_by 固定是 routing-group，不是真供应商
    'routing-group': '路由组'
};

/**
 * 按渠道 id 取简称：认得出的用简称，认不出的原样返回；空值写「未知」。
 *
 * @param {string} providerId 渠道 id
 */
export function shortLabelOf(providerId) {
    const key = String(providerId ?? '').trim();
    if (!key) {
        return '未知';
    }
    // hasOwn 判存在：普通对象查表不能吃原型键（constructor 会返回原型函数，不是字符串）
    return Object.prototype.hasOwnProperty.call(PROVIDER_SHORT_LABELS, key)
        ? PROVIDER_SHORT_LABELS[key]
        : key;
}

/** 地区版本后缀：多成员族名去掉主渠道显示名尾部的地区词，只留品牌名（AutoClaw 国内版 → AutoClaw）。 */
const FAMILY_REGION_SUFFIX = /\s+(?:国内版|中国版|国际版|国内|国际)$/u;

/**
 * 渠道族显示名：去掉渠道显示名尾部的地区版本词（要求前面有空格），
 * 不符合格式或去完为空时原样返回；单成员族不调用本函数（保留渠道全名）。
 *
 * @param {string} label 主渠道显示名（如「AutoClaw 国内版」）
 * @returns {string} 族显示名（如「AutoClaw」）
 */
export function familyBrandLabelOf(label) {
    const text = String(label ?? '').trim();
    if (!text) {
        return '';
    }
    const stripped = text.replace(FAMILY_REGION_SUFFIX, '').trim();
    if (!stripped) {
        return text;
    }
    return stripped;
}
