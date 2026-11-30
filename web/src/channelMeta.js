/**
 * 渠道级知识库：每个渠道的定性 + 转发形态 + 问题清单。
 * 转发形态（relay）决定模型目录「精度 / 时间」列的判定口径：
 *   - 'official'：官方转发渠道（官方网关 / 官方客户端 / 官方额度），实际精度 = 官方口径
 *   - 'unknown'：消费端转API / 黑箱 / 自接上游，实际精度未验证，verifiedAt 为 null
 * 只描述渠道，不描述模型；模型本身的版本映射与官方口径在 modelMeta.js，两者不混写。
 * 渠道 × 模型的具体问题（如某渠道在售已下线型号）归入该渠道的 issues，挂在悬停明细里。
 * 数据截至 2026-11-30，来自当轮公开资料调研（官网 / 官方文档 / GitHub 逆向项目实录）。
 */

// 真实数据验证时间：这批调研数据的核实完成日期（整批统一，之后重新调研时同步更新）
export const VERIFIED_AT = '2026-11-30';

// 路由标记时间：本轮知识库标注写入日期（之后重标时同步更新）
export const MARKED_AT = '2026-11-30';

// 渠道条目：label 徽标文案 / desc 渠道定性 / relay 转发形态 / issues 问题清单
const CHANNELS = {
    officeace: {
        label: '官方网关',
        desc: '华为云果办，模型走华为云 MaaS 官方网关转发，非自部署',
        relay: 'official',
        issues: [
            '目录中的 deepseek-v4.1-flash-1017 注册表挂着但实测 404，属未上线测试项'
        ]
    },
    autoclaw: {
        label: '官方客户端',
        desc: '智谱 AutoGLM 官方客户端（国内版走 zhipuai 线路），非自部署',
        relay: 'official',
        issues: [
            'GLM-5.4 是显示名，真实模型 id 为 glm-x-preview（预览通道），非正式 5.4',
            'GLM-5.3-Flash 白天高峰限流（应用内公告称 23:00-09:00 畅通）',
            'GLM-5.3-FlashX 的真实 id 带 -legal 后缀（法律向变体）'
        ]
    },
    'minimax-code': {
        label: '套餐/聚合',
        desc: 'MiniMax 编程套餐形态，但混卖 GLM/Kimi/Qwen/DeepSeek 多厂商模型，更像聚合转售',
        relay: 'unknown',
        issues: [
            'kimi-k2.5 官方已下线，该渠道仍在售',
            'kimi-k2.6 官方已停新用户，2026-12 底全面下线'
        ]
    },
    lobsterai: {
        label: '官方客户端',
        desc: '网易有道开源桌面 Agent（LobsterAI），内置有道官方模型目录，也支持自带 key',
        relay: 'official',
        issues: []
    },
    trae: {
        label: '额度转发',
        desc: '字节 AI IDE；官方文档写明额度来自各服务商 Coding Plan / Agent Plan 套餐或按量计费',
        relay: 'official',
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
    'custom-0495a81e3d68': {
        label: '官方平台',
        desc: '商汤日日新；官网当前在列 SenseNova 6.8 Flash / U1.6 Lite / U1 Pro',
        relay: 'official',
        issues: [
            'Intern-S1/S2 商汤官网未见托管记录'
        ]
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
 * 按渠道 id 查知识库：自定义渠道等未知 id 返回 null（标题不显示徽标）。
 */
export function lookupChannelMeta(providerId) {
    const key = String(providerId ?? '').trim();
    if (!key) {
        return null;
    }
    return CHANNELS[key] ?? null;
}
